const { rateLimit, ipKeyGenerator } = require('express-rate-limit');

// Counts only failed logins (401)
const failedLoginLimiter = (options) => rateLimit({
  windowMs: 15 * 60 * 1000,
  standardHeaders: true,
  legacyHeaders: false,
  skipSuccessfulRequests: true,
  requestWasSuccessful: (req, res) => res.statusCode !== 401,
  message: { error: 'Too many login attempts, please try again later.' },
  ...options
});

// Looser limit per IP to stop one client trying many usernames
const ipLimiter = failedLoginLimiter({ max: 50 });

const loginLimiters = [
  // Everyone at home shares one public IP, so the strict limit is per IP and username:
  // one person's mistakes don't stop the rest of the household signing in
  failedLoginLimiter({
    max: 10,
    keyGenerator: (req) => `${ipKeyGenerator(req.ip)}|${req.body.username.toLowerCase()}`
  }),
  ipLimiter
];

// Per user from any address, for everything that checks an MFA code. Getting this far takes
// the user's password or session, so a stranger can't use it to lock someone out
const mfaLimiter = failedLoginLimiter({
  max: 10,
  keyGenerator: (req) => String(req.mfaUserId || req.user.userId),
  requestWasSuccessful: (req, res) => res.statusCode < 400,
  message: { error: 'Too many attempts, please try again later.' }
});

module.exports = { loginLimiters, ipLimiter, mfaLimiter };
