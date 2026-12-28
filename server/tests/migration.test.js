const { dbFile, run, get, waitFor } = require('./helpers');
const sqlite3 = require('sqlite3');

const createDatabase = (sql) => new Promise((resolve, reject) => {
  const old = new sqlite3.Database(dbFile);
  old.exec(sql, (err) => old.close(() => (err ? reject(err) : resolve())));
});

const migrate = async () => {
  jest.resetModules(); // the schema is set up once per process
  const Database = require('../database');
  const db = new Database();
  // Statements run in order, so last_name (added last) means the rest is done
  await waitFor(db, 'SELECT last_name, token_version FROM users');
  await new Promise(resolve => setTimeout(resolve, 200));
  return db;
};

afterEach(() => require('fs').rmSync(dbFile));

test('a v1.3.4 database keeps its data and roles', async () => {
  await createDatabase(`
    CREATE TABLE users (
      id INTEGER PRIMARY KEY AUTOINCREMENT, username TEXT UNIQUE NOT NULL, email TEXT UNIQUE NOT NULL,
      password_hash TEXT NOT NULL, is_admin BOOLEAN DEFAULT 0, hide_goals BOOLEAN DEFAULT 0,
      hide_completed_tasks BOOLEAN DEFAULT 0, created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME DEFAULT CURRENT_TIMESTAMP, role TEXT DEFAULT 'user', first_name TEXT, last_name TEXT
    );
    INSERT INTO users (username, email, password_hash, is_admin, role) VALUES
      ('one', '1@x', 'h1', 1, 'owner'), ('two', '2@x', 'h2', 1, 'owner'), ('three', '3@x', 'h3', 0, 'user');
  `);

  // Opening it twice must not change anything the second time
  (await migrate()).close();
  const db = await migrate();
  const users = await new Promise(resolve => db.db.all('SELECT username, password_hash, role, token_version FROM users ORDER BY id', (err, rows) => resolve(rows)));
  expect(users).toEqual([
    { username: 'one', password_hash: 'h1', role: 'owner', token_version: 0 },
    { username: 'two', password_hash: 'h2', role: 'owner', token_version: 0 },
    { username: 'three', password_hash: 'h3', role: 'user', token_version: 0 }
  ]);

  // The previous version's inserts still work after the migration
  await run(db, "INSERT INTO users (username, email, password_hash, first_name, last_name) VALUES ('four', '4@x', 'h4', NULL, NULL)");
  expect((await get(db, "SELECT token_version FROM users WHERE username = 'four'")).token_version).toBe(0);
  db.close();
});

test('a database from before roles gets them from is_admin', async () => {
  await createDatabase(`
    CREATE TABLE users (
      id INTEGER PRIMARY KEY AUTOINCREMENT, username TEXT UNIQUE NOT NULL, email TEXT UNIQUE NOT NULL,
      password_hash TEXT NOT NULL, is_admin BOOLEAN DEFAULT 0,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP, updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );
    INSERT INTO users (username, email, password_hash, is_admin) VALUES
      ('one', '1@x', 'h1', 1), ('two', '2@x', 'h2', 1), ('three', '3@x', 'h3', 0);
  `);

  const db = await migrate();
  const users = await new Promise(resolve => db.db.all('SELECT role FROM users ORDER BY id', (err, rows) => resolve(rows)));
  expect(users.map(user => user.role)).toEqual(['owner', 'admin', 'user']);
  db.close();
});

test('a database without an owner promotes its first admin', async () => {
  await createDatabase(`
    CREATE TABLE users (
      id INTEGER PRIMARY KEY AUTOINCREMENT, username TEXT UNIQUE NOT NULL, email TEXT UNIQUE NOT NULL,
      password_hash TEXT NOT NULL, is_admin BOOLEAN DEFAULT 0, role TEXT DEFAULT 'user',
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP, updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );
    INSERT INTO users (id, username, email, password_hash, is_admin, role) VALUES
      (2, 'two', '2@x', 'h2', 0, 'user'), (3, 'three', '3@x', 'h3', 1, 'admin'), (4, 'four', '4@x', 'h4', 1, 'admin');
  `);

  const db = await migrate();
  const users = await new Promise(resolve => db.db.all('SELECT role FROM users ORDER BY id', (err, rows) => resolve(rows)));
  expect(users.map(user => user.role)).toEqual(['user', 'owner', 'admin']);
  db.close();
});
