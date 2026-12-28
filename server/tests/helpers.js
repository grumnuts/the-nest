const fs = require('fs');
const os = require('os');
const path = require('path');
const bcrypt = require('bcryptjs');

// Must run before anything loads the database: every test file gets its own empty data directory
process.env.NEST_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'the-nest-test-'));
process.env.JWT_SECRET = 'test-secret-only-used-by-the-test-suite';
delete process.env.DOCKER_ENV;
delete process.env.EMERGENCY_RESET_PASSWORD;
delete process.env.EMERGENCY_RESET_USER;

// The server logs its setup and every request
jest.spyOn(console, 'log').mockImplementation(() => {});
jest.spyOn(process.stdout, 'write').mockImplementation(() => true);

const PASSWORD = 'correct-horse';
const dbFile = path.join(process.env.NEST_DATA_DIR, 'the_nest.db');

const run = (db, sql, params = []) => new Promise((resolve, reject) => {
  db.db.run(sql, params, function(err) {
    if (err) reject(err);
    else resolve(this);
  });
});

const get = (db, sql, params = []) => new Promise((resolve, reject) => {
  db.db.get(sql, params, (err, row) => (err ? reject(err) : resolve(row)));
});

// Wait until a query returns a row
const waitFor = async (db, sql) => {
  for (let i = 0; i < 100; i++) {
    const row = await get(db, sql).catch(() => null);
    if (row) return row;
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  throw new Error(`Timed out waiting for: ${sql}`);
};

// Load the app and give the first-run admin (id 1, an owner) a known password
const loadApp = async () => {
  const app = require('../index');
  const Database = require('../database');
  const db = new Database();
  await waitFor(db, "SELECT id FROM users WHERE username = 'admin'");
  const hash = await bcrypt.hash(PASSWORD, 4);
  await run(db, 'UPDATE users SET password_hash = ? WHERE id = 1', [hash]);

  const addUser = async (username, role = 'user') => {
    const { lastID } = await run(db,
      'INSERT INTO users (username, email, password_hash, role, is_admin) VALUES (?, ?, ?, ?, ?)',
      [username, `${username}@example.com`, hash, role, role === 'user' ? 0 : 1]);
    return lastID;
  };

  return { app, db, addUser };
};

module.exports = { PASSWORD, dbFile, run, get, waitFor, loadApp };
