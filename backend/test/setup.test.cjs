const assert = require('node:assert/strict');
const { scryptSync } = require('node:crypto');
const { after, before, beforeEach, test } = require('node:test');

let app;
let baseUrl;
let administrator;

const account = { username: 'media-admin', password: 'test-password-only' };

before(async () => {
  Object.assign(process.env, {
    MYSQL_HOST: '127.0.0.1',
    MYSQL_PORT: '3306',
    MYSQL_USER: 'offline-test',
    MYSQL_PASSWORD: 'offline-test',
    MYSQL_DATABASE: 'offline_test',
    MYSQL_TLS: 'false',
    MYSQL_ALLOW_PUBLIC_KEY_RETRIEVAL: 'false',
    REDIS_URL: 'redis://127.0.0.1:6379',
  });

  const { AppModule } = require('../dist/app.module');
  const { Test } = require('@nestjs/testing');
  const { DataSource, QueryFailedError } = require('typeorm');
  const { RedisConnection } = require('../dist/persistence/redis.connection');

  const module = await Test.createTestingModule({ imports: [AppModule] })
    .overrideProvider(DataSource)
    .useValue({
      isInitialized: true,
      getRepository() {
        return {
          async existsBy(criteria) {
            return administrator?.id === criteria.id;
          },
          async insert(row) {
            if (administrator) {
              throw new QueryFailedError('INSERT', [], Object.assign(new Error(), { code: 'ER_DUP_ENTRY' }));
            }
            administrator = row;
          },
        };
      },
      async destroy() {},
    })
    .overrideProvider(RedisConnection)
    .useValue({})
    .compile();

  app = module.createNestApplication({ logger: false });
  await app.listen(0, '127.0.0.1');
  baseUrl = await app.getUrl();
});

beforeEach(() => { administrator = undefined; });
after(() => app?.close());

function submitSetup(body = account) {
  return fetch(baseUrl + '/setup', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
}

test('setup creates the first administrator without a token and exposes only its completion state', async () => {
  let status = await fetch(baseUrl + '/setup/status');
  assert.equal(status.status, 200);
  assert.equal(status.headers.get('cache-control'), 'no-store');
  assert.deepEqual(await status.json(), { initialized: false });

  const response = await submitSetup();
  assert.equal(response.status, 201);
  assert.deepEqual(await response.json(), { initialized: true });
  assert.equal(administrator.username, account.username);

  const [algorithm, salt, hash] = administrator.passwordHash.split(':');
  assert.equal(algorithm, 'scrypt-v1');
  assert.equal(Buffer.from(salt, 'hex').length, 16);
  assert.equal(hash, scryptSync(account.password, Buffer.from(salt, 'hex'), 64, {
    N: 32768, r: 8, p: 3, maxmem: 64 * 1024 * 1024,
  }).toString('hex'));

  status = await fetch(baseUrl + '/setup/status');
  assert.deepEqual(await status.json(), { initialized: true });
  assert.equal((await submitSetup({ ...account, username: 'another-admin' })).status, 409);
  assert.equal(administrator.username, account.username);
});

test('invalid credentials leave setup open', async () => {
  const invalid = await submitSetup({ username: 'admin!', password: 'short' });
  assert.equal(invalid.status, 400);
  assert.deepEqual(await (await fetch(baseUrl + '/setup/status')).json(), { initialized: false });
  assert.equal(administrator, undefined);
});

test('parallel setup submissions can create at most one administrator', async () => {
  const responses = await Promise.all([
    submitSetup(),
    submitSetup({ ...account, username: 'racing-admin' }),
  ]);
  const statuses = responses.map((response) => response.status);
  assert.equal(statuses.filter((status) => status === 201).length, 1);
  assert.ok(statuses.some((status) => status === 409 || status === 429));
});

test('an HTML form encoded request cannot create the first administrator', async () => {
  const response = await fetch(baseUrl + '/setup', {
    method: 'POST',
    body: new URLSearchParams(account),
  });
  assert.equal(response.status, 415);
  assert.equal(administrator, undefined);
});
