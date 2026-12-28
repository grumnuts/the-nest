const { PASSWORD, get, loadApp } = require('./helpers');
const request = require('supertest');

let app, db, addUser;
beforeAll(async () => {
  ({ app, db, addUser } = await loadApp());
  await addUser('pat');
  await addUser('sam');
});

const login = (ip, username, password = PASSWORD) => request(app).post('/api/auth/login')
  .set('X-Forwarded-For', ip).send({ username, password });
const fail = async (times, ip, username) => {
  const statuses = [];
  for (let i = 0; i < times; i++) {
    statuses.push((await login(typeof ip === 'function' ? ip(i) : ip, username, 'wrong')).status);
  }
  return statuses;
};

test('the 11th failed login is blocked, without locking out the rest of the household', async () => {
  expect(await fail(11, '198.51.100.1', 'pat')).toEqual([...Array(10).fill(401), 429]);
  expect((await login('198.51.100.1', 'PAT')).status).toBe(429);
  expect((await login('198.51.100.1', 'sam')).status).toBe(200);
  expect((await login('198.51.100.2', 'pat')).status).toBe(200);
});

test('successful logins are not counted', async () => {
  for (let i = 0; i < 12; i++) {
    expect((await login('198.51.100.3', 'sam')).status).toBe(200);
  }
});

test('a client cannot get a new limit by adding addresses to X-Forwarded-For', async () => {
  // The proxy appends the real address, so only the last public one counts
  const spoofed = (i) => `192.0.2.${i}, 10.0.0.${i}, 198.51.100.4`;
  expect((await fail(11, spoofed, 'pat')).pop()).toBe(429);

  const { ip_address } = await get(db, "SELECT ip_address FROM audit_logs WHERE event_type = 'user.login_failed' ORDER BY id DESC LIMIT 1");
  expect(ip_address).toBe('198.51.100.4');
});

test('addresses in one IPv6 network share a limit', async () => {
  expect((await fail(11, (i) => `2001:db8:1:1::${i + 1}`, 'pat')).pop()).toBe(429);
});

test('one address trying many usernames is blocked', async () => {
  const statuses = [];
  for (let i = 0; i < 51; i++) {
    statuses.push((await login('198.51.100.5', `guess${i}`, 'wrong')).status);
  }
  expect(statuses.slice(0, 50).every(status => status === 401)).toBe(true);
  expect(statuses[50]).toBe(429);
});
