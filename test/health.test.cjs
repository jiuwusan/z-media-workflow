const assert = require('node:assert/strict');
const { after, before, test } = require('node:test');

async function health(path) {
  const response = await fetch(baseUrl + path);
  return { status: response.status, body: await response.json() };
}

let app;
let baseUrl;
let mysqlAvailable = true;
let mysqlStall;
let mysqlProbeCount = 0;
let redisAvailable = true;

before(async () => {
  Object.assign(process.env, {
    HOST: '127.0.0.1',
    PORT: '3000',
    MYSQL_HOST: '127.0.0.1',
    MYSQL_PORT: '3306',
    MYSQL_USER: 'offline-test',
    MYSQL_PASSWORD: 'offline-test',
    MYSQL_TLS: 'false',
    MYSQL_ALLOW_PUBLIC_KEY_RETRIEVAL: 'false',
    MYSQL_DATABASE: 'offline_test',
    REDIS_URL: 'redis://127.0.0.1:6379',
  });
  const { AppModule } = require('../dist/app.module');
  const { Test } = require('@nestjs/testing');
  const { DataSource } = require('typeorm');
  const { RedisConnection } = require('../dist/persistence/redis.connection');

  const module = await Test.createTestingModule({ imports: [AppModule] })
    .overrideProvider(DataSource)
    .useValue({
      isInitialized: true,
      async query(sql) {
        assert.equal(sql, 'SELECT 1');
        mysqlProbeCount++;
        await mysqlStall;
        if (!mysqlAvailable) throw new Error('private mysql details');
        return [{ 1: 1 }];
      },
      async destroy() {},
    })
    .overrideProvider(RedisConnection)
    .useValue({
      async ping() {
        if (!redisAvailable) throw new Error('private redis details');
      },
    })
    .compile();

  app = module.createNestApplication({ logger: false });
  await app.listen(0, '127.0.0.1');
  baseUrl = await app.getUrl();
});

after(() => app?.close());

test('readiness returns 200 when MySQL and Redis respond', async () => {
  assert.deepEqual(await health('/health'), {
    status: 200,
    body: { status: 'ok', mysql: 'up', redis: 'up' },
  });
});

test('readiness reports MySQL failure without exposing connection details', async () => {
  mysqlAvailable = false;
  try {
    assert.deepEqual(await health('/health'), {
      status: 503,
      body: { status: 'unavailable', mysql: 'down', redis: 'up' },
    });
  } finally {
    mysqlAvailable = true;
  }
});

test('readiness reports Redis failure without affecting liveness', async () => {
  redisAvailable = false;
  try {
    assert.deepEqual(await health('/health'), {
      status: 503,
      body: { status: 'unavailable', mysql: 'up', redis: 'down' },
    });
    assert.deepEqual(await health('/health/live'), { status: 200, body: { status: 'ok' } });
  } finally {
    redisAvailable = true;
  }
});

test('concurrent readiness requests time out without multiplying a stalled MySQL probe', async () => {
  let resumeMysql;
  mysqlStall = new Promise((resolve) => { resumeMysql = resolve; });
  const probesBefore = mysqlProbeCount;

  try {
    const responses = await Promise.all([health('/health'), health('/health')]);
    for (const response of responses) {
      assert.deepEqual(response, {
        status: 503,
        body: { status: 'unavailable', mysql: 'down', redis: 'up' },
      });
    }
    assert.equal(mysqlProbeCount - probesBefore, 1);
  } finally {
    resumeMysql();
    mysqlStall = undefined;
  }

  assert.equal((await health('/health')).status, 200);
});
