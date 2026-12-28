const express = require('express');
const bcrypt = require('bcryptjs');
const router = express.Router();
const { authenticateToken, passwordError, publicUser, signToken, hasAdminPrivileges, hasOwnerPrivileges } = require('../middleware/auth');
const { logAuditEvent } = require('../middleware/audit');
const Database = require('../database');

const db = new Database();

// Get all users (any authenticated user)
router.get('/', authenticateToken, (req, res) => {
  // Get all users with role field and names. Only admins see who uses MFA
  const mfaColumn = hasAdminPrivileges(req.user) ? ', mfa_enabled' : '';
  db.db.all(`SELECT id, username, email, first_name, last_name, is_admin, role, created_at${mfaColumn} FROM users`, [], (err, users) => {
    if (err) {
      return res.status(500).json({ error: 'Error fetching users' });
    }
    
    res.json(users);
  });
});

// Create new user (admin only)
router.post('/', authenticateToken, (req, res) => {
  const { username, email, password, role } = req.body;
  const userId = req.user.userId;
  
  // Check if user is admin
  db.getUserById(userId, (err, user) => {
    if (err) {
      return res.status(500).json({ error: 'Error checking user permissions' });
    }
    
    if (!user || !hasAdminPrivileges(user)) {
      return res.status(403).json({ error: 'Access denied' });
    }
    
    // Validate input
    if (!username || !email || !password) {
      return res.status(400).json({ error: 'Username, email, and password are required' });
    }

    if (passwordError(password)) {
      return res.status(400).json({ error: passwordError(password) });
    }

    if (role === 'owner' && !hasOwnerPrivileges(user)) {
      return res.status(403).json({ error: 'Only owners can grant the owner role' });
    }
    
    // Check if user already exists
    db.db.get('SELECT id FROM users WHERE username = ? OR email = ?', [username, email], (err, existingUser) => {
      if (err) {
        return res.status(500).json({ error: 'Error checking existing user' });
      }
      
      if (existingUser) {
        return res.status(400).json({ error: 'Username or email already exists' });
      }
      
      // Hash password before creating user
      bcrypt.hash(password, 10, (err, hash) => {
        if (err) {
          return res.status(500).json({ error: 'Error hashing password' });
        }
        
        // Create user with hashed password
        const firstName = req.body.firstName || null;
        const lastName = req.body.lastName || null;
        db.createUser(username, email, hash, firstName, lastName, (err, newUserId) => {
          if (err) {
            return res.status(500).json({ error: 'Error creating user' });
          }
          
          // Set role for the new user
          const userRole = (role === 'owner' || role === 'admin' || role === 'user') ? role : 'user';
          const isAdmin = (userRole === 'admin' || userRole === 'owner') ? 1 : 0;
          
          db.db.run('UPDATE users SET role = ?, is_admin = ? WHERE id = ?', [userRole, isAdmin, newUserId], (err) => {
            if (err) {
              console.error('Error setting user role:', err);
            }
            res.status(201).json({
              message: 'User created successfully',
              userId: newUserId,
              role: userRole
            });
            logAuditEvent(db, 'user.created', req, { targetUserId: newUserId, username, role: userRole });
          });
        });
      });
    });
  });
});

// Update user (admin only)
router.put('/:id', authenticateToken, (req, res) => {
  const { id } = req.params;
  const { username, email, password, role, firstName, lastName } = req.body;
  const adminUserId = req.user.userId;
  
  // Check if user has admin privileges
  db.getUserById(adminUserId, (err, adminUser) => {
    if (err) {
      return res.status(500).json({ error: 'Error checking user permissions' });
    }
    
    if (!adminUser || !hasAdminPrivileges(adminUser)) {
      return res.status(403).json({ error: 'Access denied' });
    }
    
    // Don't allow editing admin account unless current user is owner
    if (parseInt(id) === 1 && !hasOwnerPrivileges(adminUser)) {
      return res.status(403).json({ error: 'Only owners can edit admin account' });
    }
    
    // Don't allow admins to edit owners (only owners can edit owners)
    db.getUserById(parseInt(id), (err, targetUser) => {
      if (err) {
        return res.status(500).json({ error: 'Error checking target user' });
      }
      
      if (!targetUser) {
        return res.status(404).json({ error: 'User not found' });
      }
      
      // Check if target user is owner and current user is not owner
      if (targetUser.role === 'owner' && !hasOwnerPrivileges(adminUser)) {
        return res.status(403).json({ error: 'Only owners can edit owner accounts' });
      }

      if (role === 'owner' && !hasOwnerPrivileges(adminUser)) {
        return res.status(403).json({ error: 'Only owners can grant the owner role' });
      }
      
      // Validate input
      if (!username || !email) {
        return res.status(400).json({ error: 'Username and email are required' });
      }

      if (password && passwordError(password)) {
        return res.status(400).json({ error: passwordError(password) });
      }
      
      // Check if username/email already exists for another user
      db.db.get('SELECT id FROM users WHERE (username = ? OR email = ?) AND id != ?', [username, email, id], (err, existingUser) => {
        if (err) {
          return res.status(500).json({ error: 'Error checking existing user' });
        }
        
        if (existingUser) {
          return res.status(400).json({ error: 'Username or email already exists' });
        }
        
        // Update user, keeping the current role if none was given
        const userRole = (role === 'owner' || role === 'admin' || role === 'user') ? role : targetUser.role;

        const saveUser = (passwordHash) => {
          db.updateUserAccount(targetUser.id, {
            username, email, firstName: firstName || null, lastName: lastName || null, role: userRole, passwordHash
          }, (err, changes) => {
            if (err) {
              return res.status(500).json({ error: 'Error updating user' });
            }

            if (changes === 0) {
              return res.status(400).json({ error: 'Cannot remove the last owner' });
            }

            logAuditEvent(db, 'user.updated', req, {
              targetUserId: targetUser.id, targetUsername: username, role: userRole, ...(passwordHash && { passwordChanged: true })
            });

            if (targetUser.id !== adminUserId) {
              return res.json({ message: 'User updated successfully' });
            }

            // Changing your own password or role invalidates your tokens, so give this device a new one
            db.getUserById(adminUserId, (err, updatedUser) => {
              if (err || !updatedUser) {
                return res.status(500).json({ error: 'Error fetching updated user' });
              }
              res.json({
                message: 'User updated successfully',
                token: signToken(updatedUser),
                user: { id: updatedUser.id, ...publicUser(updatedUser) }
              });
            });
          });
        };

        if (password) {
          // Hash new password
          bcrypt.hash(password, 10, (err, hash) => {
            if (err) {
              return res.status(500).json({ error: 'Error hashing password' });
            }
            saveUser(hash);
          });
        } else {
          saveUser(null);
        }
      });
    });
  });
});

// Delete user (admin only)
router.delete('/:id', authenticateToken, (req, res) => {
  const { id } = req.params;
  const adminUserId = req.user.userId;
  
  // Check if user is admin
  db.getUserById(adminUserId, (err, adminUser) => {
    if (err) {
      return res.status(500).json({ error: 'Error checking user permissions' });
    }

    if (!adminUser || !hasAdminPrivileges(adminUser)) {
      return res.status(403).json({ error: 'Access denied' });
    }

    // Don't allow deleting your own account
    if (parseInt(id) === adminUserId) {
      return res.status(403).json({ error: 'Cannot delete your own account' });
    }

    // Don't allow deleting the primary admin account (id=1) unless you're an owner
    if (parseInt(id) === 1 && !hasOwnerPrivileges(adminUser)) {
      return res.status(403).json({ error: 'Only owners can delete the admin account' });
    }

    // Don't allow admins to delete owners
    db.getUserById(parseInt(id), (err, targetUser) => {
      if (err) return res.status(500).json({ error: 'Error checking target user' });
      if (!targetUser) return res.status(404).json({ error: 'User not found' });

      if (targetUser.role === 'owner' && !hasOwnerPrivileges(adminUser)) {
        return res.status(403).json({ error: 'Only owners can delete owner accounts' });
      }

      // Delete user
      db.deleteUser(targetUser.id, (err, changes) => {
        if (err) {
          return res.status(500).json({ error: 'Error deleting user' });
        }

        if (changes === 0) {
          return res.status(400).json({ error: 'Cannot remove the last owner' });
        }

        res.json({ message: 'User deleted successfully' });
        logAuditEvent(db, 'user.deleted', req, { targetUserId: parseInt(id), targetUsername: targetUser.username });
      });
    });
  });
});

// Turn off a user's MFA when they have lost their device and recovery codes (admin only)
router.delete('/:id/mfa', authenticateToken, (req, res) => {
  const targetId = parseInt(req.params.id);

  if (!hasAdminPrivileges(req.user)) {
    return res.status(403).json({ error: 'Access denied' });
  }

  // Turning off your own needs a code
  if (targetId === req.user.userId) {
    return res.status(403).json({ error: 'Turn off your own two-factor authentication in your profile' });
  }

  db.getUserById(targetId, (err, targetUser) => {
    if (err) return res.status(500).json({ error: 'Error checking target user' });
    if (!targetUser) return res.status(404).json({ error: 'User not found' });

    if ((targetUser.role === 'owner' || targetId === 1) && !hasOwnerPrivileges(req.user)) {
      return res.status(403).json({ error: 'Only owners can edit owner accounts' });
    }

    db.disableMfa(targetId, true, (err) => {
      if (err) {
        return res.status(500).json({ error: 'Error resetting two-factor authentication' });
      }

      res.json({ message: 'Two-factor authentication reset successfully' });
      logAuditEvent(db, 'user.mfa_reset', req, { targetUserId: targetId, targetUsername: targetUser.username });
    });
  });
});

// Update user's hide_goals preference
router.patch('/hide-goals', authenticateToken, (req, res) => {
  const { hide_goals } = req.body;
  const userId = req.user.userId;
  
  // Validate input
  if (typeof hide_goals !== 'boolean') {
    return res.status(400).json({ error: 'hide_goals must be a boolean value' });
  }
  
  db.updateUserHideGoals(userId, hide_goals, (err, changes) => {
    if (err) {
      return res.status(500).json({ error: 'Error updating hide_goals preference' });
    }
    
    if (changes === 0) {
      return res.status(404).json({ error: 'User not found' });
    }
    
    res.json({
      message: 'Hide goals preference updated successfully',
      hide_goals: hide_goals
    });
  });
});

// Update user's hide_completed_tasks preference
router.patch('/hide-completed-tasks', authenticateToken, (req, res) => {
  const { hide_completed_tasks } = req.body;
  const userId = req.user.userId;
  
  // Validate input
  if (typeof hide_completed_tasks !== 'boolean') {
    return res.status(400).json({ error: 'hide_completed_tasks must be a boolean value' });
  }
  
  db.updateUserHideCompletedTasks(userId, hide_completed_tasks, (err, changes) => {
    if (err) {
      return res.status(500).json({ error: 'Error updating hide_completed_tasks preference' });
    }
    
    if (changes === 0) {
      return res.status(404).json({ error: 'User not found' });
    }
    
    res.json({
      message: 'Hide completed tasks preference updated successfully',
      hide_completed_tasks: hide_completed_tasks
    });
  });
});

// Update user profile information (first name, last name, username, email)
router.patch('/profile', authenticateToken, (req, res) => {
  const { firstName, lastName, username, email } = req.body;
  const userId = req.user.userId;
  
  // Validate input
  if (!firstName || !username || !email) {
    return res.status(400).json({ error: 'First name, username, and email are required' });
  }
  
  // Check if username or email already exists (but not for the current user)
  db.db.get('SELECT id FROM users WHERE (username = ? OR email = ?) AND id != ?', [username, email, userId], (err, existingUser) => {
    if (err) {
      return res.status(500).json({ error: 'Error checking existing user' });
    }
    
    if (existingUser) {
      return res.status(400).json({ error: 'Username or email already in use' });
    }
    
    // Update the user
    db.updateUser(userId, username, email, firstName, lastName, (err, changes) => {
      if (err) {
        return res.status(500).json({ error: 'Error updating profile' });
      }
      
      if (changes === 0) {
        return res.status(404).json({ error: 'User not found' });
      }
      
      // Get updated user data
      db.getUserById(userId, (err, user) => {
        if (err) {
          return res.status(500).json({ error: 'Error fetching updated user' });
        }
        
        res.json({
          message: 'Profile updated successfully',
          user: {
            id: user.id,
            username: user.username,
            email: user.email,
            first_name: user.first_name,
            last_name: user.last_name,
            is_admin: user.is_admin
          }
        });
        logAuditEvent(db, 'user.profile_updated', req, { username, email });
      });
    });
  });
});

module.exports = router;
