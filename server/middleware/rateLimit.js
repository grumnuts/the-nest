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

const loginLimiters = [
  // Everyone at home shares one public IP, so the strict limit is per IP and username:
  // one person's mistakes don't stop the rest of the household signing in
  failedLoginLimiter({
    max: 10,
    keyGenerator: (req) => `${ipKeyGenerator(req.ip)}|${req.body.username.toLowerCase()}`
  }),
  // Looser limit per IP to stop one client trying many usernames
  failedLoginLimiter({ max: 50 })
];

module.exports = { loginLimiters };
