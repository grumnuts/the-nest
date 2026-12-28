const { PASSWORD, get, loadApp } = require('./helpers');
const request = require('supertest');
const jwt = require('jsonwebtoken');

let app, db, addUser;
beforeAll(async () => {
  ({ app, db, addUser } = await loadApp());
});

// Each login comes from its own address so the rate limits don't interfere
let nextIp = 1;
const login = async (username, password = PASSWORD) => {
  const res = await request(app).post('/api/auth/login')
    .set('X-Forwarded-For', `203.0.113.${nextIp++}`).send({ username, password });
  return res.body.token;
};
const as = (token) => {
  const call = (method) => (url, body) => request(app)[method](url).set('Authorization', `Bearer ${token}`).send(body);
  return { get: call('get'), post: call('post'), put: call('put'), delete: call('delete') };
};
const works = async (token) => (await as(token).get('/api/auth/verify')).status === 200;
const edit = (username, extra) => ({ username, email: `${username}@example.com`, ...extra });

describe('tokens', () => {
  test('changing your own password signs out other devices but not this one', async () => {
    await addUser('pat');
    const phone = await login('pat');
    const laptop = await login('pat');

    const res = await as(laptop).post('/api/auth/change-password', { currentPassword: PASSWORD, newPassword: 'new-password' });
    expect(res.status).toBe(200);
    expect(await works(phone)).toBe(false);
    expect(await works(laptop)).toBe(false);
    expect(await works(res.body.token)).toBe(true);
    expect(await login('pat')).toBeUndefined();
    expect(await works(await login('pat', 'new-password'))).toBe(true);
  });

  test('an owner changing their own password in user settings stays signed in', async () => {
    const id = await addUser('olive', 'owner');
    const old = await login('olive');
    const res = await as(old).put(`/api/users/${id}`, edit('olive', { password: 'new-password', role: 'owner' }));
    expect(res.status).toBe(200);
    expect(await works(old)).toBe(false);
    expect(await works(res.body.token)).toBe(true);
  });

  test('a password reset, role change or deletion by an admin ends existing sessions', async () => {
    const admin = await login('admin');
    const id = await addUser('sam');

    let token = await login('sam');
    let res = await as(admin).put(`/api/users/${id}`, edit('sam', { password: 'reset-password', role: 'user' }));
    expect(res.status).toBe(200);
    expect(res.body.token).toBeUndefined();
    expect(await works(token)).toBe(false);

    token = await login('sam', 'reset-password');
    await as(admin).put(`/api/users/${id}`, edit('sam', { role: 'admin' }));
    expect(await works(token)).toBe(false);

    token = await login('sam', 'reset-password');
    await as(admin).put(`/api/users/${id}`, edit('sam', { firstName: 'Sam', role: 'admin' }));
    expect(await works(token)).toBe(true);

    res = await as(admin).delete(`/api/users/${id}`);
    expect(res.status).toBe(200);
    expect(await works(token)).toBe(false);
  });

  test('tokens from before token versions are rejected with 401', async () => {
    const old = jwt.sign({ userId: 1, username: 'admin', role: 'owner', is_admin: 1 }, process.env.JWT_SECRET);
    expect((await as(old).get('/api/auth/verify')).status).toBe(401);
    expect((await as('nonsense').get('/api/auth/verify')).status).toBe(401);
  });
});

describe('roles', () => {
  test('only owners can grant the owner role or change an owner', async () => {
    const adminId = await addUser('adam', 'admin');
    const userId = await addUser('uma');
    const ownerId = await addUser('otto', 'owner');
    const adam = as(await login('adam'));

    const denied = [
      await adam.put(`/api/users/${adminId}`, edit('adam', { role: 'owner' })),
      await adam.put(`/api/users/${userId}`, edit('uma', { role: 'owner' })),
      await adam.put(`/api/users/${ownerId}`, edit('otto', { role: 'user' })),
      await adam.post('/api/users', edit('newowner', { password: PASSWORD, role: 'owner' })),
      await adam.delete(`/api/users/${ownerId}`)
    ];
    expect(denied.map(res => res.status)).toEqual([403, 403, 403, 403, 403]);
    expect((await get(db, 'SELECT role FROM users WHERE id = ?', [ownerId])).role).toBe('owner');

    // Admins can still manage everyone else, and owners can grant ownership
    expect((await adam.put(`/api/users/${userId}`, edit('uma', { role: 'admin' }))).status).toBe(200);
    const admin = as(await login('admin'));
    expect((await admin.put(`/api/users/${userId}`, edit('uma', { role: 'owner' }))).status).toBe(200);
  });

  test('leaving out the role keeps it', async () => {
    const id = await addUser('rory', 'admin');
    await as(await login('admin')).put(`/api/users/${id}`, edit('rory'));
    expect((await get(db, 'SELECT role FROM users WHERE id = ?', [id])).role).toBe('admin');
  });

  test('the last owner cannot be demoted', async () => {
    const token = await login('admin');
    const others = await new Promise(resolve => db.db.all("SELECT id FROM users WHERE role = 'owner' AND id != 1", (err, rows) => resolve(rows)));
    for (const { id } of others) {
      expect((await as(token).delete(`/api/users/${id}`)).status).toBe(200);
    }

    const res = await as(token).put('/api/users/1', edit('admin', { role: 'admin' }));
    expect(res.status).toBe(400);
    expect(await works(token)).toBe(true);
    expect((await get(db, 'SELECT role FROM users WHERE id = 1')).role).toBe('owner');
  });
});

describe('passwords', () => {
  test('are at least 8 characters wherever they are set', async () => {
    const id = await addUser('nina');
    const nina = as(await login('nina'));
    const admin = as(await login('admin'));

    for (const password of ['1234567', 'x'.repeat(129), { length: 20 }]) {
      const responses = [
        await nina.post('/api/auth/change-password', { currentPassword: PASSWORD, newPassword: password }),
        await admin.post('/api/users', edit('shorty', { password })),
        await admin.put(`/api/users/${id}`, edit('nina', { password }))
      ];
      expect(responses.map(res => res.status)).toEqual([400, 400, 400]);
      expect(responses[0].body.error).toMatch(/^Password must be at (least 8|most 128) characters$/);
    }
    expect((await admin.post('/api/users', edit('eight', { password: '12345678' }))).status).toBe(201);
  });

  test('a missing current password is an error, not a crash', async () => {
    const admin = as(await login('admin'));
    expect((await admin.post('/api/auth/change-password', { newPassword: 'long-enough' })).status).toBe(400);
    expect((await admin.post('/api/auth/change-email', { newEmail: 'a@b.co', password: {} })).status).toBe(400);
    expect((await admin.post('/api/auth/change-username', { newUsername: 'abc', password: {} })).status).toBe(400);
  });
});

describe('lists', () => {
  test('list admins cannot delete completions in lists they have no access to', async () => {
    await addUser('lee');
    await addUser('mia');
    const setup = async (name) => {
      const user = as(await login(name));
      const { listId } = (await user.post('/api/lists', { name: 'Chores', reset_period: 'daily' })).body;
      const { taskId } = (await user.post('/api/tasks', { title: 'Dishes', list_id: listId })).body;
      const { id } = await get(db, 'SELECT id FROM users WHERE username = ?', [name]);
      await user.post(`/api/tasks/${taskId}/completions`, { user_id: id });
      const completion = await get(db, 'SELECT id FROM task_completions WHERE task_id = ?', [taskId]);
      return { user, taskId, completionId: completion.id };
    };
    const lee = await setup('lee');
    const mia = await setup('mia');

    expect((await mia.user.delete(`/api/tasks/${mia.taskId}/completions/${lee.completionId}`)).status).toBe(404);
    expect((await mia.user.delete(`/api/tasks/${mia.taskId}/completions/${mia.completionId}`)).status).toBe(200);
  });
});
