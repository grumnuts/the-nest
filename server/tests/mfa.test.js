const { PASSWORD, get, run, loadApp } = require('./helpers');
const request = require('supertest');
const jwt = require('jsonwebtoken');
const mfa = require('../mfa');

// Stop the clock so a test never crosses into the next 30 second step
const now = Date.now();
jest.spyOn(Date, 'now').mockImplementation(() => now);

let app, db, addUser;
beforeAll(async () => {
  ({ app, db, addUser } = await loadApp());
});

let nextIp = 1;
const post = (url, body, token) => {
  const req = request(app).post(url).set('X-Forwarded-For', `203.0.113.${nextIp++}`);
  return (token ? req.set('Authorization', `Bearer ${token}`) : req).send(body);
};
const passwordStep = async (username) => (await post('/api/auth/login', { username, password: PASSWORD })).body;
const codeStep = (mfaToken, code) => post('/api/auth/login/mfa', { mfaToken, code });
const verify = (token) => request(app).get('/api/auth/verify').set('Authorization', `Bearer ${token}`);
const account = (username) => get(db, 'SELECT * FROM users WHERE username = ?', [username]);

// Create a user with MFA on. Setup uses the previous time step, so the current one is still free
const enrol = async (username, role) => {
  const id = await addUser(username, role);
  const before = (await passwordStep(username)).token;
  const setup = (await post('/api/auth/mfa/setup', { password: PASSWORD }, before)).body;
  const secret = mfa.decryptSecret((await account(username)).mfa_secret, id);
  const enabled = await post('/api/auth/mfa/enable', { code: mfa.totp(secret, mfa.currentStep() - 1) }, before);
  expect(enabled.status).toBe(200);
  return { id, before, setup, secret, ...enabled.body, code: (offset = 0) => mfa.totp(secret, mfa.currentStep() + offset) };
};

test('codes match the RFC 6238 test vectors', () => {
  const secret = Buffer.from('12345678901234567890');
  expect(mfa.totp(secret, Math.floor(59 / 30))).toBe('287082');
  expect(mfa.totp(secret, Math.floor(1111111109 / 30))).toBe('081804');
  expect(mfa.totp(secret, Math.floor(20000000000 / 30))).toBe('353130');
  expect(mfa.base32(secret)).toBe('GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ');
});

test('setup needs the password and a working code before anything changes', async () => {
  await addUser('ann');
  const { token } = await passwordStep('ann');
  expect((await post('/api/auth/mfa/setup', { password: 'wrong-password' }, token)).status).toBe(400);
  expect((await post('/api/auth/mfa/enable', { code: '123456' }, token)).status).toBe(400);
  expect((await post('/api/auth/mfa/setup', { password: PASSWORD }, token)).status).toBe(200);
  expect((await post('/api/auth/mfa/enable', { code: 'abcdef' }, token)).status).toBe(400);
  expect((await passwordStep('ann')).token).toBeDefined();
});

test('turning it on signs out other devices and stores no readable secret or recovery code', async () => {
  const bob = await enrol('bob');
  expect((await verify(bob.before)).status).toBe(401);
  expect((await verify(bob.token)).body.user.mfa_enabled).toBe(1);

  const row = JSON.stringify(await account('bob'));
  expect(bob.recoveryCodes).toHaveLength(10);
  for (const secret of [bob.setup.secret, bob.secret.toString('hex'), bob.secret.toString('base64'), ...bob.recoveryCodes]) {
    expect(row).not.toContain(secret);
  }
  // The secret can't be fetched again
  expect((await post('/api/auth/mfa/setup', { password: PASSWORD }, bob.token)).status).toBe(400);
});

test('the password step gives no session, and its token cannot be used as one', async () => {
  const cat = await enrol('cat');
  const step1 = await passwordStep('cat');
  expect(step1.mfaRequired).toBe(true);
  expect(step1.token).toBeUndefined();
  expect(step1.user).toBeUndefined();
  expect((await verify(step1.mfaToken)).status).toBe(401);
  const { exp, iat } = jwt.decode(step1.mfaToken);
  expect(exp - iat).toBe(300);

  // Nor can a session stand in for it
  expect((await codeStep(cat.token, cat.code())).status).toBe(401);
  expect((await codeStep(undefined, cat.code())).status).toBe(401);

  const step2 = await codeStep(step1.mfaToken, cat.code());
  expect(step2.status).toBe(200);
  expect((await verify(step2.body.token)).status).toBe(200);
});

test('a code cannot be used twice, nor an older one after it', async () => {
  const dan = await enrol('dan');
  const { mfaToken } = await passwordStep('dan');
  const older = dan.code();
  const code = dan.code(1);
  expect((await codeStep(mfaToken, dan.code(3))).status).toBe(401);

  const results = await Promise.all([codeStep(mfaToken, code), codeStep(mfaToken, code)]);
  expect(results.map(res => res.status).sort()).toEqual([200, 401]);
  expect((await codeStep(mfaToken, older)).status).toBe(401);
  expect((await codeStep(mfaToken, code)).body).toEqual({ error: 'Invalid code' });
});

test('each recovery code works once', async () => {
  const eve = await enrol('eve');
  const { mfaToken } = await passwordStep('eve');
  const [first, second] = eve.recoveryCodes;
  expect((await codeStep(mfaToken, first)).status).toBe(200);
  expect((await codeStep(mfaToken, first)).status).toBe(401);
  expect((await codeStep(mfaToken, ` ${second.toLowerCase().replace(/-/g, ' ')}`)).status).toBe(200);
  expect((await codeStep(mfaToken, '')).status).toBe(401);
});

test('code attempts are limited per user across addresses', async () => {
  const fay = await enrol('fay');
  const { mfaToken } = await passwordStep('fay');
  const statuses = [];
  for (let i = 0; i < 11; i++) {
    statuses.push((await codeStep(mfaToken, 'not-a-code')).status);
  }
  expect(statuses).toEqual([...Array(10).fill(401), 429]);
  expect((await codeStep(mfaToken, fay.code())).status).toBe(429);
});

test('turning it off needs the password and a code', async () => {
  const gus = await enrol('gus');
  const disable = (password, code) => post('/api/auth/mfa/disable', { password, code }, gus.token);
  expect((await disable('wrong-password', gus.code())).status).toBe(400);
  expect((await disable(PASSWORD, 'nope')).status).toBe(400);
  expect((await disable(PASSWORD, gus.recoveryCodes[0])).status).toBe(200);
  expect((await passwordStep('gus')).token).toBeDefined();
  expect((await account('gus')).mfa_secret).toBeNull();
});

test('an admin can reset it for others but not for owners or themselves', async () => {
  const admin = await enrol('hal', 'admin');
  const owner = await enrol('ivy', 'owner');
  const user = await enrol('jen');
  const reset = (id, token) => request(app).delete(`/api/users/${id}/mfa`).set('Authorization', `Bearer ${token}`);

  expect((await reset(admin.id, user.token)).status).toBe(403);
  expect((await reset(owner.id, admin.token)).status).toBe(403);
  expect((await reset(1, admin.token)).status).toBe(403);
  expect((await reset(admin.id, admin.token)).status).toBe(403);
  expect((await verify(user.token)).status).toBe(200);

  expect((await reset(user.id, admin.token)).status).toBe(200);
  expect((await verify(user.token)).status).toBe(401);
  expect((await passwordStep('jen')).token).toBeDefined();
  const log = await get(db, "SELECT * FROM audit_logs WHERE event_type = 'user.mfa_reset'");
  expect(log.user_id).toBe(admin.id);
  expect(JSON.parse(log.details).targetUserId).toBe(user.id);
});

test('if the server secret changes, codes stop working but recovery codes still do', async () => {
  const kim = await enrol('kim');
  const lou = await enrol('lou');
  // A secret that can't be decrypted, here because it belongs to someone else
  await run(db, 'UPDATE users SET mfa_secret = (SELECT mfa_secret FROM users WHERE id = ?) WHERE id = ?', [lou.id, kim.id]);
  jest.spyOn(console, 'error').mockImplementationOnce(() => {});
  const { mfaToken } = await passwordStep('kim');
  expect((await codeStep(mfaToken, lou.code())).status).toBe(401);
  expect((await codeStep(mfaToken, kim.recoveryCodes[0])).status).toBe(200);
});

test('only admins see who uses it, and nobody sees the secrets', async () => {
  await addUser('max');
  const list = async (username) => (await request(app).get('/api/users').set('Authorization', `Bearer ${(await passwordStep(username)).token}`)).body[0];
  expect(await list('max')).not.toHaveProperty('mfa_enabled');
  expect(Object.keys(await list('admin')).filter(key => key.startsWith('mfa'))).toEqual(['mfa_enabled']);
});
