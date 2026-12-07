const assert = require('node:assert/strict');
const { after, before, test } = require('node:test');

let app;
let baseUrl;
const settings = new Map();
const sessions = new Map();
const attempts = new Map();
const account = { username: 'media-admin', password: 'offline-password' };

before(async () => {
  Object.assign(process.env, {
    MYSQL_USER: 'offline-test',
    MYSQL_PASSWORD: 'offline-test',
    MYSQL_DATABASE: 'offline_test',
    REDIS_URL: 'redis://127.0.0.1:6379',
    SESSION_COOKIE_SECURE: 'true',
    LOGIN_TRUST_PROXY: 'true',
  });
  const { AppModule } = require('../dist/app.module');
  const { Test } = require('@nestjs/testing');
  const { DataSource } = require('typeorm');
  const { RedisConnection } = require('../dist/persistence/redis.connection');
  const { hashPassword } = require('../dist/util/password');
  const passwordHash = await hashPassword(account.password);
  const module = await Test.createTestingModule({ imports: [AppModule] })
    .overrideProvider(DataSource)
    .useValue({
      isInitialized: true,
      async destroy() {},
      getRepository(entity) {
        if (entity.name === 'Administrator') {
          return { findOne: async () => ({ username: account.username, passwordHash }) };
        }
        return {
          async findBy(criteria) {
            assert.equal(criteria.deleted, false);
            return Array.from(settings, ([name, row]) => ({ name, ...row })).filter((row) => !row.deleted);
          },
        };
      },
      async transaction(work) {
        return work({
          async query(sql, [name, json]) {
            assert.match(sql, /INSERT INTO system_configs \(`name`, `value`, deleted\)/);
            assert.match(sql, /IF\(deleted = 0, JSON_MERGE_PATCH/);
            const row = settings.get(name);
            settings.set(name, {
              deleted: false,
              value: { ...(row?.deleted ? {} : row?.value), ...JSON.parse(json) },
            });
          },
        });
      },
    })
    .overrideProvider(RedisConnection)
    .useValue({
      client: {
        withCommandOptions() { return this; },
        async eval(_script, { keys: [key] }) {
          const count = (attempts.get(key) ?? 0) + 1;
          attempts.set(key, count);
          return count;
        },
        async set(key, value, options) {
          assert.equal(options.EX, 28800);
          sessions.set(key, value);
        },
        async get(key) { return sessions.get(key) ?? null; },
        async del(key) { return Number(sessions.delete(key)); },
      },
    })
    .compile();
  app = module.createNestApplication({ logger: false });
  await app.listen(0, '127.0.0.1');
  baseUrl = await app.getUrl();
});

after(() => app?.close());

function request(path, { method = 'GET', body, cookie, forwardedFor } = {}) {
  return fetch(baseUrl + path, {
    method,
    headers: {
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      ...(cookie ? { cookie } : {}),
      ...(forwardedFor ? { 'x-forwarded-for': forwardedFor } : {}),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

test('admin login gates the shared configuration and the API masks saved keys', async () => {
  assert.equal((await request('/configuration')).status, 401);
  assert.equal((await request('/auth/login', { method: 'POST', body: { ...account, password: 'wrong-password' } })).status, 401);
  const login = await request('/auth/login', { method: 'POST', body: account });
  assert.equal(login.status, 200);
  const setCookie = login.headers.get('set-cookie');
  assert.match(setCookie, /HttpOnly; SameSite=Strict; Secure/);
  const cookie = setCookie.split(';', 1)[0];
  assert.ok([...sessions.keys()].every((key) => !key.includes(cookie.split('=')[1])));
  assert.equal((await request('/auth/session', { cookie })).status, 200);

  const write = (body) => request('/configuration', { method: 'PATCH', body, cookie });
  assert.equal((await write({ redis: { url: 'http://localhost' } })).status, 400);
  assert.equal((await write({ qbittorrent: { url: 'http://user:password@localhost' } })).status, 400);
  const updated = await write({
    qbittorrent: { url: 'http://localhost:8080', apiKey: 'qb-test-key' },
    jellyfin: { url: 'http://localhost:8096', apiKey: 'jf-test-key' },
    deepseek: { url: 'https://api.deepseek.com', model: 'example-model', apiKey: 'ds-test-key' },
  });
  assert.equal(updated.status, 200);
  assert.equal((await write({ jellyfin: { url: 'http://localhost:8097', apiKey: '' } })).status, 200);
  assert.equal(settings.get('jellyfin').value.apiKey, 'jf-test-key');

  const read = await request('/configuration', { cookie });
  assert.equal(read.headers.get('cache-control'), 'no-store');
  assert.deepEqual(await read.json(), {
    qbittorrent: { url: 'http://localhost:8080', apiKeyConfigured: true },
    jellyfin: { url: 'http://localhost:8097', apiKeyConfigured: true },
    deepseek: { url: 'https://api.deepseek.com', model: 'example-model', apiKeyConfigured: true },
  });

  settings.get('jellyfin').deleted = true;
  const hidden = await request('/configuration', { cookie });
  assert.deepEqual((await hidden.json()).jellyfin, { url: '', apiKeyConfigured: false });
  const recreated = await write({ jellyfin: { url: 'http://localhost:8098' } });
  assert.equal(recreated.status, 200);
  assert.deepEqual((await recreated.json()).jellyfin, { url: 'http://localhost:8098', apiKeyConfigured: false });

  const logout = await request('/auth/logout', { method: 'POST', body: {}, cookie });
  assert.equal(logout.status, 204);
  assert.match(logout.headers.get('set-cookie'), /Max-Age=0/);
  assert.equal((await request('/configuration', { cookie })).status, 401);

  const [attemptsKey] = attempts.keys();
  attempts.set(attemptsKey, 10);
  assert.equal((await request('/auth/login', { method: 'POST', body: account })).status, 429);
  assert.equal((await request('/auth/login', {
    method: 'POST', body: account, forwardedFor: '192.0.2.1, 198.51.100.1',
  })).status, 200);
});
