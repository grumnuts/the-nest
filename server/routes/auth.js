const crypto = require('crypto');
const express = require('express');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const { validateLogin, authenticateToken, passwordError, publicUser, signToken } = require('../middleware/auth');
const { logAuditEvent, getClientIp } = require('../middleware/audit');
const { loginLimiters, ipLimiter, mfaLimiter } = require('../middleware/rateLimit');
const mfa = require('../mfa');
const Database = require('../database');

const router = express.Router();
const db = new Database();

// Login user
router.post('/login', validateLogin, loginLimiters, (req, res) => {
  const { username, password } = req.body;

  const auditLogin = (eventType, userId, details) => {
    const ip = getClientIp(req);
    db.addAuditLog(eventType, userId, username, ip, JSON.stringify(details), (err) => {
      if (err) console.error('Audit log error:', err.message);
    });
  };

  db.getUserByUsername(username, (err, user) => {
    if (err) {
      return res.status(500).json({ error: 'Database error' });
    }

    if (!user) {
      auditLogin('user.login_failed', null, { reason: 'User not found' });
      return res.status(401).json({ error: 'Invalid credentials' });
    }

    // Compare password
    bcrypt.compare(password, user.password_hash, (err, isValid) => {
      if (err) {
        return res.status(500).json({ error: 'Error comparing passwords' });
      }

      if (!isValid) {
        auditLogin('user.login_failed', user.id, { reason: 'Invalid password' });
        return res.status(401).json({ error: 'Invalid credentials' });
      }

      // With MFA on, the password only gets a short-lived token for the code step
      if (user.mfa_enabled) {
        return res.json({
          message: 'Authentication code required',
          mfaRequired: true,
          mfaToken: jwt.sign({ userId: user.id, tokenVersion: user.token_version }, mfa.CHALLENGE_KEY, { expiresIn: '5m' })
        });
      }

      // Generate JWT token
      const token = signToken(user);

      res.json({
        message: 'Login successful',
        token,
        user: { id: user.id, ...publicUser(user) }
      });
      auditLogin('user.login', user.id, {});
    });
  });
});

// Second login step: check the token from the password step
const verifyChallenge = (req, res, next) => {
  jwt.verify(String(req.body.mfaToken), mfa.CHALLENGE_KEY, { algorithms: ['HS256'] }, (err, payload) => {
    if (err) {
      return res.status(401).json({ error: 'Sign-in expired, please enter your password again', restart: true });
    }
    req.mfaUserId = payload.userId;
    req.mfaTokenVersion = payload.tokenVersion;
    next();
  });
};

router.post('/login/mfa', ipLimiter, verifyChallenge, mfaLimiter, (req, res) => {
  db.getUserById(req.mfaUserId, (err, user) => {
    if (err) {
      return res.status(500).json({ error: 'Database error' });
    }

    if (!user || !user.mfa_enabled || user.token_version !== req.mfaTokenVersion) {
      return res.status(401).json({ error: 'Sign-in expired, please enter your password again', restart: true });
    }

    const auditLogin = (eventType, details) => {
      db.addAuditLog(eventType, user.id, user.username, getClientIp(req), JSON.stringify(details), (err) => {
        if (err) console.error('Audit log error:', err.message);
      });
    };

    mfa.useCode(db, user, req.body.code, (err, method) => {
      if (err) {
        return res.status(500).json({ error: 'Database error' });
      }

      if (!method) {
        auditLogin('user.login_failed', { reason: 'Invalid authentication code' });
        return res.status(401).json({ error: 'Invalid code' });
      }

      res.json({
        message: 'Login successful',
        token: signToken(user),
        user: { id: user.id, ...publicUser(user) }
      });
      auditLogin('user.login', { mfa: method });
    });
  });
});

// Load the full user and check the password in the request body
const requirePassword = (req, res, next) => {
  if (typeof req.body.password !== 'string') {
    return res.status(400).json({ error: 'Current password is required' });
  }

  db.getUserById(req.user.userId, (err, user) => {
    if (err || !user) {
      return res.status(500).json({ error: 'Error fetching user data' });
    }

    bcrypt.compare(req.body.password, user.password_hash, (err, isValid) => {
      if (err) {
        return res.status(500).json({ error: 'Error comparing passwords' });
      }
      if (!isValid) {
        return res.status(400).json({ error: 'Current password is incorrect' });
      }
      req.fullUser = user;
      next();
    });
  });
};

// Start MFA setup. This is the only time the secret is returned
router.post('/mfa/setup', authenticateToken, mfaLimiter, requirePassword, (req, res) => {
  const { id, username } = req.fullUser;
  const secret = crypto.randomBytes(20);

  db.setPendingMfaSecret(id, mfa.encryptSecret(secret, id), (err, changes) => {
    if (err) {
      return res.status(500).json({ error: 'Error setting up two-factor authentication' });
    }

    if (changes === 0) {
      return res.status(400).json({ error: 'Two-factor authentication is already on' });
    }

    const key = mfa.base32(secret);
    res.json({
      secret: key,
      otpauthUrl: `otpauth://totp/The%20Nest:${encodeURIComponent(username)}?secret=${key}&issuer=The%20Nest`
    });
  });
});

// Finish MFA setup with a code from the app. This is the only time the recovery codes are returned
router.post('/mfa/enable', authenticateToken, mfaLimiter, (req, res) => {
  db.getUserById(req.user.userId, (err, user) => {
    if (err || !user) {
      return res.status(500).json({ error: 'Error fetching user data' });
    }

    if (user.mfa_enabled || !user.mfa_secret) {
      return res.status(400).json({ error: 'Start two-factor authentication setup first' });
    }

    const code = String(req.body.code).replace(/\s/g, '');
    let step = null;
    try {
      step = /^\d{6}$/.test(code) ? mfa.matchingStep(mfa.decryptSecret(user.mfa_secret, user.id), code) : null;
    } catch {
      return res.status(400).json({ error: 'Start two-factor authentication setup first' });
    }
    if (step === null) {
      return res.status(400).json({ error: 'Invalid code' });
    }

    const recoveryCodes = mfa.generateRecoveryCodes();
    db.enableMfa(user.id, user.mfa_secret, step, recoveryCodes.map(mfa.hashRecoveryCode), (err, changes) => {
      if (err || changes === 0) {
        return res.status(500).json({ error: 'Error turning on two-factor authentication' });
      }

      // Existing tokens no longer work, so give this device a new one
      db.getUserById(user.id, (err, updatedUser) => {
        if (err || !updatedUser) {
          return res.status(500).json({ error: 'Error fetching updated user data' });
        }

        res.json({ message: 'Two-factor authentication is on', recoveryCodes, token: signToken(updatedUser) });
        logAuditEvent(db, 'user.mfa_enabled', req, {});
      });
    });
  });
});

// Turn MFA off with the password and a code or recovery code
router.post('/mfa/disable', authenticateToken, mfaLimiter, requirePassword, (req, res) => {
  mfa.useCode(db, req.fullUser, req.body.code, (err, method) => {
    if (err) {
      return res.status(500).json({ error: 'Database error' });
    }

    if (!method) {
      return res.status(400).json({ error: 'Invalid code' });
    }

    db.disableMfa(req.fullUser.id, false, (err) => {
      if (err) {
        return res.status(500).json({ error: 'Error turning off two-factor authentication' });
      }

      res.json({ message: 'Two-factor authentication is off' });
      logAuditEvent(db, 'user.mfa_disabled', req, {});
    });
  });
});

// Logout — client-side token removal is sufficient for this device,
// but this endpoint exists so clients have a clean place to call on logout
router.post('/logout', authenticateToken, (req, res) => {
  logAuditEvent(db, 'user.logout', req, {});
  res.json({ message: 'Logged out successfully' });
});

// Verify token
router.get('/verify', authenticateToken, (req, res) => {
  res.json({
    user: { id: req.user.userId, ...req.user }
  });
});

// Change username
router.post('/change-username', authenticateToken, async (req, res) => {
  try {
    const { newUsername, password } = req.body;
    const userId = req.user.userId;

    // Validate input
    if (!newUsername || typeof newUsername !== 'string' || !password || typeof password !== 'string') {
      return res.status(400).json({ error: 'New username and current password are required' });
    }

    if (newUsername.length < 3) {
      return res.status(400).json({ error: 'Username must be at least 3 characters long' });
    }

    // Get current user to verify password
    db.getUserById(userId, async (err, user) => {
      if (err) {
        return res.status(500).json({ error: 'Error fetching user data' });
      }

      if (!user) {
        return res.status(404).json({ error: 'User not found' });
      }

      // Verify current password
      const isValid = await bcrypt.compare(password, user.password_hash);

      if (!isValid) {
        return res.status(401).json({ error: 'Current password is incorrect' });
      }

      // Check if new username is already taken
      db.getUserByUsername(newUsername, (err, existingUser) => {
        if (err) {
          return res.status(500).json({ error: 'Error checking username availability' });
        }

        if (existingUser) {
          return res.status(400).json({ error: 'Username is already taken' });
        }

        // Update username
        db.updateUserUsername(userId, newUsername, (err, changes) => {
          if (err) {
            return res.status(500).json({ error: 'Error updating username' });
          }

          if (changes === 0) {
            return res.status(404).json({ error: 'User not found' });
          }

          // Get updated user data
          db.getUserById(userId, (err, updatedUser) => {
            if (err) {
              return res.status(500).json({ error: 'Error fetching updated user data' });
            }

            // Generate new JWT token with updated username
            const token = signToken(updatedUser);

            res.json({
              message: 'Username updated successfully',
              token,
              user: { id: updatedUser.id, ...publicUser(updatedUser) }
            });
            logAuditEvent(db, 'user.username_changed', req, { oldUsername: user.username, newUsername });
          });
        });
      });
    });
  } catch (error) {
    console.error('Error changing username:', error);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// Change password
router.post('/change-password', authenticateToken, async (req, res) => {
  try {
    const { currentPassword, newPassword } = req.body;
    const userId = req.user.userId;

    // Validate input
    if (typeof currentPassword !== 'string') {
      return res.status(400).json({ error: 'Current password is required' });
    }

    if (passwordError(newPassword)) {
      return res.status(400).json({ error: passwordError(newPassword) });
    }

    // Get current user data
    db.getUserById(userId, async (err, user) => {
      if (err) {
        return res.status(500).json({ error: 'Error fetching user data' });
      }

      if (!user) {
        return res.status(404).json({ error: 'User not found' });
      }

      // Verify current password
      const isValidPassword = await bcrypt.compare(currentPassword, user.password_hash);
      if (!isValidPassword) {
        return res.status(400).json({ error: 'Current password is incorrect' });
      }

      // Hash new password
      const saltRounds = 10;
      const newPasswordHash = await bcrypt.hash(newPassword, saltRounds);

      // Update password
      db.updateUserPassword(userId, newPasswordHash, (err, changes) => {
        if (err) {
          return res.status(500).json({ error: 'Error updating password' });
        }

        if (changes === 0) {
          return res.status(404).json({ error: 'User not found' });
        }

        // Existing tokens no longer work, so give this device a new one
        db.getUserById(userId, (err, updatedUser) => {
          if (err || !updatedUser) {
            return res.status(500).json({ error: 'Error fetching updated user data' });
          }

          res.json({ message: 'Password updated successfully', token: signToken(updatedUser) });
          logAuditEvent(db, 'user.password_changed', req, {});
        });
      });
    });
  } catch (error) {
    console.error('Change password error:', error);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// Change email
router.post('/change-email', authenticateToken, async (req, res) => {
  try {
    const { newEmail, password } = req.body;
    const userId = req.user.userId;

    // Validate input
    if (!newEmail || !password || typeof password !== 'string') {
      return res.status(400).json({ error: 'New email and current password are required' });
    }

    // Basic email validation
    const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
    if (!emailRegex.test(newEmail)) {
      return res.status(400).json({ error: 'Please enter a valid email address' });
    }

    // Get current user to verify password
    db.getUserById(userId, async (err, user) => {
      if (err) {
        return res.status(500).json({ error: 'Error fetching user data' });
      }

      if (!user) {
        return res.status(404).json({ error: 'User not found' });
      }

      // Verify current password
      const isValid = await bcrypt.compare(password, user.password_hash);

      if (!isValid) {
        return res.status(401).json({ error: 'Current password is incorrect' });
      }

      // Check if new email is already taken
      db.getUserByEmail(newEmail, (err, existingUser) => {
        if (err) {
          return res.status(500).json({ error: 'Error checking email availability' });
        }

        if (existingUser) {
          return res.status(400).json({ error: 'Email is already taken' });
        }

        // Update email
        db.updateUserEmail(userId, newEmail, (err, changes) => {
          if (err) {
            return res.status(500).json({ error: 'Error updating email' });
          }

          if (changes === 0) {
            return res.status(404).json({ error: 'User not found' });
          }

          // Get updated user data
          db.getUserById(userId, (err, updatedUser) => {
            if (err) {
              return res.status(500).json({ error: 'Error fetching updated user data' });
            }

            // Generate new JWT token with updated email
            const token = signToken(updatedUser);

            res.json({
              message: 'Email updated successfully',
              token,
              user: { id: updatedUser.id, ...publicUser(updatedUser) }
            });
            logAuditEvent(db, 'user.email_changed', req, { oldEmail: user.email, newEmail });
          });
        });
      });
    });
  } catch (error) {
    console.error('Error changing email:', error);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// Update profile (first name, last name, username, and email)
router.post('/update-profile', authenticateToken, async (req, res) => {
  try {
    const { firstName, lastName, username, email } = req.body;
    const userId = req.user.userId;
    
    let hasResponded = false;

    // Helper to safely send response only once
    const sendResponse = (statusCode, data) => {
      if (!hasResponded) {
        hasResponded = true;
        res.status(statusCode).json(data);
      }
    };

    // Get current user data
    db.getUserById(userId, (err, user) => {
      if (err) {
        return sendResponse(500, { error: 'Error fetching user data' });
      }

      if (!user) {
        return sendResponse(404, { error: 'User not found' });
      }

      // Use current values if not provided
      const newUsername = username || user.username;
      const newEmail = email || user.email;
      const newFirstName = firstName !== undefined ? firstName : user.first_name;
      const newLastName = lastName !== undefined ? lastName : user.last_name;

      // Validate first name and last name length
      if (newFirstName && newFirstName.length > 50) {
        return sendResponse(400, { error: 'First name is too long (maximum 50 characters)' });
      }
      if (newLastName && newLastName.length > 50) {
        return sendResponse(400, { error: 'Last name is too long (maximum 50 characters)' });
      }

      // Validate username if changed
      if (newUsername !== user.username) {
        if (newUsername.length < 3) {
          return sendResponse(400, { error: 'Username must be at least 3 characters long' });
        }

        // Check if new username is already taken
        db.getUserByUsername(newUsername, (err, existingUser) => {
          if (err) {
            return sendResponse(500, { error: 'Error checking username availability' });
          }

          if (existingUser && existingUser.id !== userId) {
            return sendResponse(400, { error: 'Username is already taken' });
          }

          // Continue with email check
          checkEmailAndUpdate();
        });
      } else {
        // Username not changed, check email
        checkEmailAndUpdate();
      }

      function checkEmailAndUpdate() {
        // Validate email if changed
        if (newEmail !== user.email) {
          const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
          if (!emailRegex.test(newEmail)) {
            return sendResponse(400, { error: 'Please enter a valid email address' });
          }

          // Check if new email is already taken
          db.getUserByEmail(newEmail, (err, existingUser) => {
            if (err) {
              return sendResponse(500, { error: 'Error checking email availability' });
            }

            if (existingUser && existingUser.id !== userId) {
              return sendResponse(400, { error: 'Email is already taken' });
            }

            // Both username and email are valid, proceed with update
            updateProfile();
          });
        } else {
          // Email not changed, proceed with update
          updateProfile();
        }
      }

      function updateProfile() {
        // Update all profile fields
        db.updateUser(userId, newUsername, newEmail, newFirstName, newLastName, (err, changes) => {
          if (err) {
            return sendResponse(500, { error: 'Error updating profile' });
          }

          if (changes === 0) {
            return sendResponse(404, { error: 'User not found' });
          }

          // Get updated user data
          db.getUserById(userId, (err, updatedUser) => {
            if (err) {
              return sendResponse(500, { error: 'Error fetching updated user data' });
            }

            if (!updatedUser) {
              return sendResponse(404, { error: 'User not found after update' });
            }

            try {
              // Generate new JWT token with updated profile
              const token = signToken(updatedUser);

              sendResponse(200, {
                message: 'Profile updated successfully',
                token,
                user: { id: updatedUser.id, ...publicUser(updatedUser) }
              });
              logAuditEvent(db, 'user.profile_updated', req, {
                username: newUsername,
                email: newEmail,
                firstName: newFirstName,
                lastName: newLastName
              });
            } catch (jwtError) {
              console.error('JWT signing error:', jwtError);
              sendResponse(500, { error: 'Error generating authentication token' });
            }
          });
        });
      }
    });
  } catch (error) {
    console.error('Error updating profile:', error);
    if (!res.headersSent) {
      res.status(500).json({ error: 'Internal server error' });
    }
  }
});

module.exports = router;
