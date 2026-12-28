process.env.NODE_ENV = 'production';
const { loadApp } = require('./helpers');
const request = require('supertest');

let app;
beforeAll(async () => {
  ({ app } = await loadApp());
});

test('encoded paths cannot read files outside public/', async () => {
  for (const url of ['/assets/..%2f..%2fserver%2fpackage.json', '/..%2fserver%2fpackage.json']) {
    const res = await request(app).get(url);
    expect(res.text).not.toContain('the-nest-server');
    expect(res.type).toBe('text/html');
  }
});

test('pages have a Content-Security-Policy without inline scripts or styles', async () => {
  const policy = (await request(app).get('/')).headers['content-security-policy'];
  expect(policy).toContain("default-src 'self'");
  expect(policy).not.toContain('unsafe-inline');
  expect(policy).not.toContain('upgrade-insecure-requests');
});
