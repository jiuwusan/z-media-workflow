const assert = require('node:assert/strict');
const { once } = require('node:events');
const { createServer } = require('node:http');
const { after, before, test } = require('node:test');

const apiKey = 'test-key';
const cookie = 'zmw_session=' + 'a'.repeat(64);
const path = '剧集\\测试源';
const upstreamRequests = [];
let app;
let baseUrl;
let upstream;
let configured;
let upstreamStatus = 200;

before(async () => {
  Object.assign(process.env, {
    MYSQL_USER: 'offline-test',
    MYSQL_PASSWORD: 'offline-test',
    MYSQL_DATABASE: 'offline_test',
    REDIS_URL: 'redis://127.0.0.1:6379',
  });
  upstream = createServer(async (request, response) => {
    const url = new URL(request.url, 'http://localhost');
    let body = '';
    for await (const chunk of request) body += chunk;
    upstreamRequests.push({
      route: url.pathname,
      method: request.method,
      authorization: request.headers.authorization,
      params: Object.fromEntries(new URLSearchParams(body || url.search)),
    });
    response.statusCode = upstreamStatus;
    response.setHeader('Content-Type', 'application/json');
    if (upstreamStatus !== 200) {
      response.end(JSON.stringify({ error: 'private upstream data' }));
    } else if (url.pathname.endsWith('/items')) {
      const withData = url.searchParams.get('withData') === 'true';
      response.end(JSON.stringify({
        剧集: {
          测试源: {
            uid: '{1a51f8d2-9181-4824-84e3-eb3f35bfc222}', url: 'https://example.test/feed?passkey=hidden',
            ...(withData ? { articles: [
              { id: 'https://example.test/guid?token=private', title: '第一集', date: 'Mon, 07 Dec 2026 01:02:03 +0000', link: 'https://example.test/one', torrentURL: 'private data' },
              { id: 'article2', title: '第二集', date: '', link: 'javascript:alert(1)' },
            ] } : {}),
          },
        },
        空目录: {},
        ...(withData ? {} : { 混合目录: { url: 'https://example.test/url', uid: 'https://example.test/uid' } }),
      }));
    } else {
      response.end();
    }
  });
  upstream.listen(0, '127.0.0.1');
  await once(upstream, 'listening');

  const { Test } = require('@nestjs/testing');
  const { DataSource } = require('typeorm');
  const { AppModule } = require('../dist/app.module');
  const { RedisConnection } = require('../dist/persistence/redis.connection');
  configured = { url: 'http://127.0.0.1:' + upstream.address().port + '/qb/', apiKey };
  const module = await Test.createTestingModule({ imports: [AppModule] })
    .overrideProvider(DataSource)
    .useValue({
      isInitialized: true,
      async destroy() {},
      getRepository() {
        return {
          findBy: async () => configured === undefined ? [] : [{ name: 'qbittorrent', value: configured }],
        };
      },
    })
    .overrideProvider(RedisConnection)
    .useValue({
      client: { withCommandOptions() { return this; }, async get() { return '1'; } },
    })
    .compile();

  app = module.createNestApplication({ logger: false });
  await app.listen(0, '127.0.0.1');
  baseUrl = await app.getUrl();
});

after(async () => {
  await app?.close();
  if (upstream) await new Promise(resolve => upstream.close(resolve));
});

function call(suffix = '', { method = 'GET', body, session = true } = {}) {
  return fetch(baseUrl + '/subscriptions' + suffix, {
    method,
    headers: {
      ...(session ? { cookie } : {}),
      ...(body ? { 'Content-Type': 'application/json' } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
}

test('lists nested feeds and normalizes articles without exposing upstream credentials', async () => {
  assert.equal((await call('', { session: false })).status, 401);
  assert.equal(upstreamRequests.length, 0);
  const response = await call();
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  assert.deepEqual(await response.json(), {
    feeds: [{
      name: '测试源', path, articles: [
        { id: 'article-0', title: '第一集', date: '2026-12-07T01:02:03.000Z', link: 'https://example.test/one' },
        { id: 'article-1', title: '第二集', date: null, link: null },
      ],
    }],
  });
  assert.deepEqual(upstreamRequests.pop(), {
    route: '/qb/api/v2/rss/items', method: 'GET', authorization: 'Bearer ' + apiKey, params: { withData: 'true' },
  });
});

test('adds, refreshes, and removes individual feeds using native qBittorrent parameters', async () => {
  assert.equal((await call('', { method: 'POST', body: { url: 'file:///tmp/private' } })).status, 400);
  assert.equal(upstreamRequests.length, 0);

  const newUrl = 'https://example.test/rss?token=example';
  assert.equal((await call('', { method: 'POST', body: { url: newUrl, path } })).status, 204);
  assert.deepEqual(upstreamRequests.pop().params, { url: newUrl, path });

  assert.equal((await call('/refresh', { method: 'POST', body: { path } })).status, 204);
  assert.equal((await call('', { method: 'DELETE', body: { path: '剧集' } })).status, 404);
  assert.equal((await call('', { method: 'DELETE', body: { path: '混合目录' } })).status, 404);
  assert.equal((await call('', { method: 'DELETE', body: { path } })).status, 204);
  assert.deepEqual(upstreamRequests.map(({ route, params }) => [route, params]), [
    ['/qb/api/v2/rss/items', { withData: 'false' }],
    ['/qb/api/v2/rss/refreshItem', { itemPath: path }],
    ['/qb/api/v2/rss/items', { withData: 'false' }],
    ['/qb/api/v2/rss/items', { withData: 'false' }],
    ['/qb/api/v2/rss/items', { withData: 'false' }],
    ['/qb/api/v2/rss/removeItem', { path }],
  ]);
});

test('reports configuration and qBittorrent errors without echoing upstream responses', async () => {
  const saved = configured;
  try {
    configured = undefined;
    const missing = await call();
    assert.equal(missing.status, 503);
    assert.match((await missing.json()).message, /配置/);
    configured = null;
    assert.equal((await call()).status, 503);
    configured = saved;
    upstreamStatus = 403;
    const denied = await call();
    assert.equal(denied.status, 502);
    assert.doesNotMatch(await denied.text(), /private upstream data/);
    upstreamStatus = 409;
    assert.equal((await call('', { method: 'POST', body: { url: 'https://example.test/feed' } })).status, 409);
  } finally {
    configured = saved;
    upstreamStatus = 200;
  }
});
