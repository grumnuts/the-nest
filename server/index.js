require('dotenv').config({ override: false });

// Log timezone information
const timezone = process.env.TZ || 'system default';
const now = new Date();
console.log(`🌍 Server timezone: ${timezone}`);
console.log(`🕐 Current time: ${now.toLocaleString('en-AU', { timeZone: process.env.TZ || undefined })}`);
console.log(`📅 Current date: ${now.toLocaleDateString('en-AU', { timeZone: process.env.TZ || undefined, weekday: 'long', year: 'numeric', month: 'long', day: 'numeric' })}`);

const express = require('express');
const cors = require('cors');
const helmet = require('helmet');
const { rateLimit } = require('express-rate-limit');
const morgan = require('morgan');
const path = require('path');
const bcrypt = require('bcryptjs');

const authRoutes = require('./routes/auth');
const listRoutes = require('./routes/lists');
const taskRoutes = require('./routes/tasks');
const goalRoutes = require('./routes/goals');
const userRoutes = require('./routes/users');
const auditRoutes = require('./routes/audit');
const { passwordError } = require('./middleware/auth');
const Database = require('./database');

const app = express();
const PORT = process.env.PORT || 5000;
const db = new Database();

// Trust X-Forwarded-For only from proxies on private addresses (cloudflared, Docker), so
// req.ip is the nearest public address and anything a client put in the header is ignored.
// TRUST_PROXY can narrow this to specific addresses/subnets, a hop count, or "false".
const trustProxy = process.env.TRUST_PROXY || 'loopback, linklocal, uniquelocal';
if (trustProxy === 'false') {
  app.set('trust proxy', false);
} else {
  app.set('trust proxy', /^\d+$/.test(trustProxy) ? Number(trustProxy) : trustProxy);
}

// Security headers
app.use(helmet({
  // The built app only loads its own files; small images are inlined as data: URIs
  contentSecurityPolicy: {
    useDefaults: false,
    directives: {
      defaultSrc: ["'self'"],
      imgSrc: ["'self'", 'data:'],
      objectSrc: ["'none'"],
      baseUri: ["'self'"],
      formAction: ["'self'"],
      frameAncestors: ["'self'"],
    },
  },
}));

// CORS configuration — never fall back to origin: true
const corsOptions = {
  credentials: true
};

const clientUrl = process.env.CLIENT_URL;
if (process.env.NODE_ENV === 'production') {
  // In production, only allow the explicitly configured CLIENT_URL
  // If CLIENT_URL is not set, cross-origin requests are blocked (same-origin still works)
  corsOptions.origin = clientUrl ? [clientUrl] : false;
} else {
  // In development, allow the configured CLIENT_URL or common local origins
  corsOptions.origin = clientUrl ? [clientUrl] : ['http://localhost:3000', 'http://localhost:5001'];
}

app.use(cors(corsOptions));

// General API rate limit: 600 requests per 15 minutes per IP
const generalLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 600,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many requests, please try again later.' }
});

app.use('/api/', generalLimiter);

// Logging
app.use(morgan('combined'));

// Body parsing middleware — 1mb is plenty for this app
app.use(express.json({ limit: '1mb' }));
app.use(express.urlencoded({ extended: true, limit: '1mb' }));

// Routes
app.use('/api/auth', authRoutes);
app.use('/api/lists', listRoutes);
app.use('/api/tasks', taskRoutes);
app.use('/api/goals', goalRoutes);
app.use('/api/users', userRoutes);
app.use('/api/audit', auditRoutes);

// Health check endpoint
app.get('/api/health', (req, res) => {
  try {
    db.db.get('SELECT 1 as test', [], (err, row) => {
      if (err) {
        console.error('❌ Database health check failed:', err);
        res.status(500).json({
          status: 'ERROR',
          database: 'DISCONNECTED',
          error: err.message,
          timestamp: new Date().toISOString(),
          version: '1.3.0'
        });
      } else {
        res.json({
          status: 'OK',
          database: 'CONNECTED',
          timestamp: new Date().toISOString(),
          version: '1.3.0'
        });
      }
    });
  } catch (error) {
    console.error('❌ Health check error:', error);
    res.status(500).json({
      status: 'ERROR',
      database: 'ERROR',
      error: error.message,
      timestamp: new Date().toISOString(),
      version: '1.3.0'
    });
  }
});

// Serve static files in production
if (process.env.NODE_ENV === 'production') {
  console.log(`🌐 Serving static files (NODE_ENV: ${process.env.NODE_ENV})`);
  app.use(express.static(path.join(__dirname, '..', 'public')));

  // Every static file is served by express.static above, which refuses paths
  // outside public/ — never build a file path from a request parameter here

  // Serve React app for any non-API routes
  app.get('*', (req, res) => {
    res.sendFile(path.join(__dirname, '..', 'public', 'index.html'));
  });
} else {
  app.use('*', (req, res) => {
    res.status(404).json({ error: 'Route not found' });
  });
}

// Global error handler
app.use((err, req, res, next) => {
  console.error(err.stack);
  res.status(500).json({
    error: 'Something went wrong!',
    message: process.env.NODE_ENV === 'development' ? err.message : 'Internal server error'
  });
});

// Emergency password reset — server-side only, never exposed via API
const checkEmergencyReset = async () => {
  if (process.env.EMERGENCY_RESET_PASSWORD && process.env.EMERGENCY_RESET_USER) {
    try {
      const newPassword = process.env.EMERGENCY_RESET_PASSWORD;
      const targetUser = process.env.EMERGENCY_RESET_USER;

      if (passwordError(newPassword)) {
        console.error(`❌ EMERGENCY_RESET_PASSWORD: ${passwordError(newPassword)}`);
        return;
      }

      console.log('\n🚨 🚨 🚨 EMERGENCY PASSWORD RESET 🚨 🚨 🚨');
      console.log(`🔐 User: ${targetUser}`);

      await new Promise(resolve => setTimeout(resolve, 2000));

      const user = await new Promise((resolve, reject) => {
        db.db.get('SELECT id, username FROM users WHERE username = ?', [targetUser], (err, row) => {
          if (err) reject(err);
          else resolve(row);
        });
      });

      if (!user) {
        console.log(`❌ User '${targetUser}' not found in database`);
        return;
      }

      const hashedPassword = await bcrypt.hash(newPassword, 12);

      await new Promise((resolve, reject) => {
        db.updateUserPassword(user.id, hashedPassword, (err) => {
          if (err) reject(err);
          else resolve();
        });
      });

      // Whoever can set environment variables controls the server, and may have lost their MFA device too
      await new Promise((resolve, reject) => {
        db.disableMfa(user.id, true, (err) => {
          if (err) reject(err);
          else resolve();
        });
      });

      console.log(`✅ Password reset successful for: ${targetUser}`);
      console.log('🔓 Two-factor authentication is off for this user');
      console.log('🔑 New password is now active');
      console.log('⚠️  IMPORTANT: Remove EMERGENCY_RESET_* environment variables immediately');
      console.log('⚠️  Then restart the server');
      console.log('🚨 🚨 🚨 EMERGENCY PASSWORD RESET 🚨 🚨 🚨\n');

    } catch (error) {
      console.error('❌ Emergency password reset failed:', error.message);
    }
  }
};

// Start server (not when loaded by the tests)
if (require.main === module) {
  app.listen(PORT, async () => {
    console.log(`Server listening on port ${PORT}`);

    await new Promise(resolve => setTimeout(resolve, 1000));
    await checkEmergencyReset();

    console.log(`Server ready at http://localhost:${PORT}`);
  });
}

module.exports = app;
