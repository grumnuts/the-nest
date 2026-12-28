const jwt = require('jsonwebtoken');
const { body, validationResult } = require('express-validator');
const Database = require('../database');

// Fail fast if JWT_SECRET is missing or using the insecure default
if (!process.env.JWT_SECRET || process.env.JWT_SECRET === 'your-secret-key-change-in-production') {
  console.error('FATAL: JWT_SECRET environment variable is not set or is using the default placeholder value.');
  console.error('Set a strong, random secret (e.g. openssl rand -base64 32) before starting the server.');
  process.exit(1);
}

const JWT_SECRET = process.env.JWT_SECRET;

const db = new Database();

// The user fields shared by API responses and tokens
const publicUser = (user) => ({
  userId: user.id,
  username: user.username,
  email: user.email,
  first_name: user.first_name,
  last_name: user.last_name,
  role: user.role || (user.is_admin ? 'admin' : 'user'), // Use new role field or fallback to is_admin
  is_admin: user.is_admin, // Keep for backward compatibility
  hide_goals: user.hide_goals,
  hide_completed_tasks: user.hide_completed_tasks,
  mfa_enabled: user.mfa_enabled
});

const signToken = (user) => jwt.sign(
  { ...publicUser(user), tokenVersion: user.token_version },
  JWT_SECRET,
  { expiresIn: '30d' }
);

// Authentication middleware - reads token from Authorization header, then loads the
// user so deleted accounts, password changes and role changes take effect immediately
const authenticateToken = (req, res, next) => {
  const authHeader = req.headers['authorization'];
  const token = authHeader && authHeader.split(' ')[1];

  if (!token) {
    return res.status(401).json({ error: 'Access token required' });
  }

  jwt.verify(token, JWT_SECRET, { algorithms: ['HS256'] }, (err, payload) => {
    if (err) {
      return res.status(401).json({ error: 'Invalid or expired token' });
    }

    db.getUserById(payload.userId, (err, user) => {
      if (err) {
        return res.status(500).json({ error: 'Database error' });
      }
      if (!user || payload.tokenVersion !== user.token_version) {
        return res.status(401).json({ error: 'Invalid or expired token' });
      }
      req.user = publicUser(user);
      next();
    });
  });
};

// Validation middleware
const validateLogin = [
  body('username').isLength({ min: 3, max: 30 }).trim().escape(),
  body('password').isLength({ min: 1, max: 128 }),
  (req, res, next) => {
    const errors = validationResult(req);
    if (!errors.isEmpty()) {
      return res.status(400).json({ errors: errors.array() });
    }
    next();
  }
];

// Checks a new password; returns an error message, or null if it is acceptable.
// 128 is the longest password validateLogin accepts.
const passwordError = (password) => {
  if (typeof password !== 'string' || password.length < 8) {
    return 'Password must be at least 8 characters';
  }
  if (password.length > 128) {
    return 'Password must be at most 128 characters';
  }
  return null;
};

const validateList = [
  body('name').isLength({ min: 1, max: 100 }).trim().escape(),
  body('description').optional().isLength({ max: 500 }).trim().escape(),
  body('reset_period').isIn(['daily', 'weekly', 'fortnightly', 'monthly', 'quarterly', 'annually', 'static']),
  (req, res, next) => {
    const errors = validationResult(req);
    if (!errors.isEmpty()) {
      return res.status(400).json({ errors: errors.array() });
    }
    next();
  }
];

const validateTask = [
  body('title').isLength({ min: 1, max: 200 }).trim().escape(),
  body('description').optional().isLength({ max: 1000 }).trim().escape(),
  body('list_id').isInt(),
  body('assigned_to').optional().isInt(),
  (req, res, next) => {
    const errors = validationResult(req);
    if (!errors.isEmpty()) {
      return res.status(400).json({ errors: errors.array() });
    }
    next();
  }
];

const validateGoal = [
  body('list_id').isInt(),
  body('tasks_per_period').isInt({ min: 0 }),
  (req, res, next) => {
    const errors = validationResult(req);
    if (!errors.isEmpty()) {
      return res.status(400).json({ errors: errors.array() });
    }
    next();
  }
];

// Helper function to check if user has admin privileges (admin or owner)
const hasAdminPrivileges = (user) => {
  return user.role === 'admin' || user.role === 'owner' || user.is_admin === 1;
};

// Helper function to check if user has owner privileges
const hasOwnerPrivileges = (user) => {
  return user.role === 'owner';
};

module.exports = {
  authenticateToken,
  publicUser,
  signToken,
  validateLogin,
  passwordError,
  validateList,
  validateTask,
  validateGoal,
  hasAdminPrivileges,
  hasOwnerPrivileges
};
