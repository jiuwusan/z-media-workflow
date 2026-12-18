const assert = require('node:assert/strict');
const { createServer } = require('node:http');
const { after, before, test } = require('node:test');
const { Module } = require('@nestjs/common');
const { APP_FILTER, APP_GUARD, APP_INTERCEPTOR, NestFactory } = require('@nestjs/core');
const { RssMediaController } = require('../src/controller/rss-media.controller.ts');
const { RssDownloadController } = require('../src/controller/rss-download.controller.ts');
const { RssNotificationProbeController } = require('../src/controller/rss-notification-probe.controller.ts');
const { RssDownloadCallbackController } = require('../src/controller/rss-download-callback.controller.ts');
const { RssController } = require('../src/controller/rss.controller.ts');
const { AdminGuard } = require('../src/middleware/admin.guard.ts');
const { ApiExceptionFilter } = require('../src/middleware/api-exception.filter.ts');
const { ApiHttpAdapter } = require('../src/middleware/api-http.adapter.ts');
const { ApiResponseInterceptor } = require('../src/middleware/api-response.interceptor.ts');
const { AuthGuard } = require('../src/middleware/auth.guard.ts');
const { UserRole } = require('../src/model/user.entity.ts');
const { RssMediaCatalogService } = require('../src/service/rss-media-catalog.service.ts');
const { RssMediaRecognitionService } = require('../src/service/rss-media-recognition.service.ts');
const { RssDownloadMatchService } = require('../src/service/rss-download-match.service.ts');
const { RssDownloadPreferencesService } = require('../src/service/rss-download-preferences.service.ts');
const { RssDownloadQueueService } = require('../src/service/rss-download-queue.service.ts');
const { RssDownloadSyncService } = require('../src/service/rss-download-sync.service.ts');
const { RssMediaRetentionService } = require('../src/service/rss-media-retention.service.ts');
const { RssNotificationService } = require('../src/service/rss-notification.service.ts');
const { QBittorrentDownloadService } = require('../src/service/qbittorrent-download.service.ts');
const { RssService } = require('../src/service/rss.service.ts');
const { SessionService } = require('../src/service/session.service.ts');
const { SystemConfigService } = require('../src/service/system-config.service.ts');
const { DatabaseService } = require('../src/service/database.service.ts');
const { RedisService } = require('../src/service/redis.service.ts');
const { detectRssCallbackHost } = require('../src/util/rss-notification.ts');

const adminToken = 'a'.repeat(43);
const userToken = 'u'.repeat(43);
const feedUrl = 'https://example.org/feed.xml';
const preferences = '/qbt/api/v2/app/preferences';
const items = '/qbt/api/v2/rss/items?withData=true';
const requests = [];
const titlesInspected = [];
let reply;
let config;
let upstream;
let app;
let notificationSettings = null;
const notificationReceipts = new Map();
const notificationEvents = [];

before(async () => {
  upstream = createServer((req, res) => {
    requests.push([req.method, req.url, req.headers.authorization]);
    reply(req, res);
  });
  await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve));
  class TestModule {}
  Module({
    controllers: [RssController, RssMediaController, RssDownloadController, RssNotificationProbeController, RssDownloadCallbackController],
    providers: [
      RssService,
      RssNotificationService,
      QBittorrentDownloadService,
      { provide: DatabaseService, useValue: { withAdvisoryLock: async (_name, work) => work() } },
      { provide: RedisService, useValue: {
        getMany: async keys => keys.map(key => notificationReceipts.get(key) ?? null),
        evaluate: async (_script, [key], [time]) => { notificationReceipts.set(key, time); },
      } },
      { provide: RssDownloadSyncService, useValue: {
        recheck: async id => ({ id, replacement: null }),
        receive: async event => { notificationEvents.push(event); return { accepted: true }; },
      } },
      { provide: RssMediaRetentionService, useValue: {
        reschedule: async () => undefined,
        blockMedia: async id => ({ id, status: 'blocked', deletedRecords: 2, deletedTorrents: 1, remainingRecords: 0 }),
      } },
      AdminGuard,
      { provide: RssDownloadPreferencesService, useValue: {
        read: async () => ({ enabled: false }), sources: async () => ({ feeds: [], categories: [] }),
        save: async body => body,
      } },
      { provide: RssDownloadMatchService, useValue: { preview: async preferences => ({ preferences }) } },
      { provide: RssDownloadQueueService, useValue: { list: async () => ({ items: [] }), listFiles: async () => ({ items: [] }),
        listMedia: async () => ({ items: [{ id: 'media-fixture' }] }), listMediaRecords: async mediaId => ({ items: [{ mediaId }] }),
        updateMediaRetention: async (id, body) => ({ id, status: body.keepForever ? 'keep_forever' : 'active' }),
        unblockMedia: async id => ({ id, status: 'active' }),
        retry: async id => ({ id, queueStatus: 'pending' }), deleteSeasonRecord: async id => ({id}) } },
      { provide: RssMediaCatalogService, useValue: { listOptions: async () => [] } },
      { provide: RssMediaRecognitionService, useValue: { inspect: async title => {
        titlesInspected.push(title);
        return { name: 'God of Artillery', nameZh: '炮神', source: 'local' };
      } } },
      { provide: SystemConfigService, useValue: { get: async name => {
        if (name === 'rss.download.notifications') return notificationSettings;
        assert.equal(name, 'integration.qbittorrent');
        return config;
      }, update: async (name, change) => {
        assert.equal(name, 'rss.download.notifications');
        notificationSettings = await change(notificationSettings);
        return notificationSettings;
      } } },
      { provide: SessionService, useValue: { findUser: async token => {
        if (token === adminToken) return { role: UserRole.Admin };
        if (token === userToken) return { role: UserRole.User };
        return null;
      } } },
      { provide: APP_GUARD, useClass: AuthGuard },
      { provide: APP_FILTER, useClass: ApiExceptionFilter },
      { provide: APP_INTERCEPTOR, useClass: ApiResponseInterceptor },
    ],
  })(TestModule);
  app = await NestFactory.create(TestModule, new ApiHttpAdapter(), { logger: false });
  app.setGlobalPrefix('api');
  await app.listen(0, '127.0.0.1');
});

after(async () => {
  await app?.close();
  if (upstream) {
    upstream.closeAllConnections();
    await new Promise(resolve => upstream.close(resolve));
  }
});

function mockUpstream(handler) {
  config = { baseUrl: `http://127.0.0.1:${upstream.address().port}/qbt/`, apiKey: 'test-key' };
  requests.length = 0;
  reply = handler;
}

function json(res, value) {
  res.setHeader('Content-Type', 'application/json');
  res.end(JSON.stringify(value));
}

async function readRss(token) {
  const headers = token ? { Cookie: `z_media_workflow_session=${token}` } : {};
  const response = await fetch(`${await app.getUrl()}/api/rss`, { headers });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('Cache-Control'), 'no-store');
  return response.json();
}

async function writeRss(route, method, body, { token = adminToken, verified = true, contentType = 'application/json' } = {}) {
  const headers = { Cookie: `z_media_workflow_session=${token}`, 'Content-Type': contentType };
  if (verified) headers['X-Media-Workflow-Request'] = '1';
  const response = await fetch(`${await app.getUrl()}/api/rss/${route}`, {
    method, headers, body: JSON.stringify(body),
  });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('Cache-Control'), 'no-store');
  return response.json();
}

async function form(req) {
  assert.match(req.headers['content-type'], /^application\/x-www-form-urlencoded/);
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  return Object.fromEntries(new URLSearchParams(Buffer.concat(chunks).toString()));
}

test('RSS requires a valid administrator session before contacting qBittorrent', async () => {
  mockUpstream((_req, res) => res.writeHead(500).end());
  assert.equal((await readRss()).code, 1401);
  assert.equal((await readRss('x'.repeat(43))).code, 1401);
  assert.equal((await readRss(userToken)).code, 1403);
  assert.deepEqual(requests, []);
});

test('RSS download endpoints enforce administrator access and only forward the submitted title', async () => {
  const endpoint = (await app.getUrl()) + '/api/rss/download/options';
  assert.equal((await (await fetch(endpoint)).json()).code, 1401);
  const optionsResponse = await fetch(endpoint, { headers: { Cookie: 'z_media_workflow_session=' + adminToken } });
  assert.equal(optionsResponse.headers.get('Cache-Control'), 'no-store');
  assert.deepEqual((await optionsResponse.json()).data, []);

  const body = { title: '炮神 S01E17', torrentURL: 'https://example.invalid/private' };
  assert.equal((await writeRss('download/inspect', 'POST', body, { token: userToken })).code, 1403);
  assert.equal((await writeRss('download/inspect', 'POST', body, { verified: false })).code, 1403);
  assert.deepEqual(titlesInspected, []);
  const result = await writeRss('download/inspect', 'POST', body);
  assert.equal(result.code, 200);
  assert.deepEqual(result.data, { name: 'God of Artillery', nameZh: '炮神', source: 'local' });
  assert.deepEqual(titlesInspected, [body.title]);
});

test('RSS preferences and preview use administrator and JSON request validation', async () => {
  const endpoint = (await app.getUrl()) + '/api/rss/download/preferences';
  assert.equal((await (await fetch(endpoint)).json()).code, 1401);
  const response = await fetch(endpoint, { headers: { Cookie: 'z_media_workflow_session=' + adminToken } });
  assert.equal(response.headers.get('Cache-Control'), 'no-store');
  assert.deepEqual((await response.json()).data, { enabled: false });
  const input = { enabled: true };
  assert.equal((await writeRss('download/preferences', 'PUT', input, { token: userToken })).code, 1403);
  assert.deepEqual((await writeRss('download/preferences', 'PUT', input)).data, input);
  assert.equal((await writeRss('download/preview', 'POST', { preferences: input }, { verified: false })).code, 1403);
  assert.deepEqual((await writeRss('download/preview', 'POST', { preferences: input })).data, { preferences: input });
  const id = 'ae7b923a-1a22-4d47-aa76-cad645773f4a';
  const retryRoute = 'download/queue/' + id + '/retry';
  assert.equal((await writeRss(retryRoute, 'POST', {}, { token: userToken })).code, 1403);
  assert.equal((await writeRss('download/queue/1/retry', 'POST', {})).code, 1400);
  assert.deepEqual((await writeRss(retryRoute, 'POST', {})).data, { id, queueStatus: 'pending' });
  assert.equal((await writeRss('download/queue/' + id + '/recheck', 'POST', {}, { token: userToken })).code, 1403);
  assert.deepEqual((await writeRss('download/queue/' + id + '/recheck', 'POST', {})).data, { id, replacement: null });
  const deleteRoute = 'download/queue/' + id;
  assert.equal((await writeRss(deleteRoute, 'DELETE', {}, { token: userToken })).code, 1403);
  assert.equal((await writeRss(deleteRoute, 'DELETE', {}, { verified: false })).code, 1403);
  assert.deepEqual((await writeRss(deleteRoute, 'DELETE', {})).data, { id });
  const filesEndpoint = (await app.getUrl()) + '/api/rss/download/queue/' + id + '/files';
  const mediaEndpoint = (await app.getUrl()) + '/api/rss/download/media';
  const userHeaders = { Cookie: 'z_media_workflow_session=' + userToken };
  const adminHeaders = { Cookie: 'z_media_workflow_session=' + adminToken };
  assert.equal((await (await fetch(mediaEndpoint,{headers:userHeaders})).json()).code,1403);
  assert.deepEqual((await (await fetch(mediaEndpoint,{headers:adminHeaders})).json()).data,{items:[{id:'media-fixture'}]});
  assert.equal((await (await fetch(mediaEndpoint + '/' + id + '/records',{headers:userHeaders})).json()).code,1403);
  assert.equal((await (await fetch(mediaEndpoint + '/invalid/records',{headers:adminHeaders})).json()).code,1400);
  assert.deepEqual((await (await fetch(mediaEndpoint + '/' + id + '/records',{headers:adminHeaders})).json()).data,{items:[{mediaId:id}]});
  const retentionRoute = 'download/media/' + id + '/retention';
  assert.equal((await writeRss(retentionRoute, 'PATCH', { keepForever: true }, { token: userToken })).code, 1403);
  assert.equal((await writeRss(retentionRoute, 'PATCH', { keepForever: true }, { verified: false })).code, 1403);
  assert.equal((await writeRss('download/media/invalid/retention', 'PATCH', { keepForever: true })).code, 1400);
  assert.deepEqual((await writeRss(retentionRoute, 'PATCH', { keepForever: true })).data, { id, status: 'keep_forever' });
  const blockRoute = 'download/media/' + id + '/block';
  assert.equal((await writeRss(blockRoute, 'POST', {}, { token: userToken })).code, 1403);
  assert.equal((await writeRss(blockRoute, 'POST', {}, { verified: false })).code, 1403);
  assert.equal((await writeRss('download/media/invalid/block', 'POST', {})).code, 1400);
  assert.deepEqual((await writeRss(blockRoute, 'POST', {})).data, {
    id, status: 'blocked', deletedRecords: 2, deletedTorrents: 1, remainingRecords: 0,
  });
  const unblockRoute = 'download/media/' + id + '/block';
  assert.equal((await writeRss(unblockRoute, 'DELETE', {}, { token: userToken })).code, 1403);
  assert.equal((await writeRss(unblockRoute, 'DELETE', {}, { verified: false })).code, 1403);
  assert.equal((await writeRss('download/media/invalid/block', 'DELETE', {})).code, 1400);
  assert.deepEqual((await writeRss(unblockRoute, 'DELETE', {})).data, { id, status: 'active' });
  assert.equal((await (await fetch(filesEndpoint)).json()).code, 1401);
  assert.deepEqual((await (await fetch(filesEndpoint,{headers:{Cookie:'z_media_workflow_session=' + adminToken}})).json()).data,{items:[]});
});

test('notification readback returns exact saved commands and switches only to an administrator', async () => {
  const previousSettings = notificationSettings;
  const token = 'readback-fixture-token';
  notificationSettings = { callbackToken: token };
  const callbackUrl = 'http://192.168.1.20:3000/api/rss/download/callback';
  const addedCommand = `curl --max-time 10 -H "Authorization: Bearer ${token}" --json "{"event":"added","torrentHash":"%K"}" --url-query "category=%L" "${callbackUrl}"`;
  const completedCommand = ' external-notifier --secret hidden-argument  ';
  try {
    mockUpstream((_request, response) => json(response, {
      autorun_on_torrent_added_enabled: true,
      autorun_on_torrent_added_program: addedCommand,
      autorun_enabled: false,
      autorun_program: completedCommand,
    }));
    const url = (await app.getUrl()) + '/api/rss/download/notifications';
    const anonymous = await (await fetch(url)).json();
    const ordinaryUser = await (await fetch(url, { headers: { Cookie: 'z_media_workflow_session=' + userToken } })).json();
    assert.equal(anonymous.code, 1401);
    assert.equal(ordinaryUser.code, 1403);
    assert.doesNotMatch(JSON.stringify([anonymous, ordinaryUser]), /hidden-argument|readback-fixture-token/);
    assert.deepEqual(requests, []);

    const response = await fetch(url, { headers: { Cookie: 'z_media_workflow_session=' + adminToken } });
    assert.equal(response.headers.get('Cache-Control'), 'no-store');
    const result = await response.json();
    assert.equal(result.code, 200);
    assert.deepEqual(result.data.qbittorrent, {
      added: { enabled: true, owner: 'managed', callbackUrl, command: addedCommand },
      completed: { enabled: false, owner: 'external', callbackUrl: null, command: completedCommand },
    });
    assert.equal(result.data.host.ip, null);
    assert.ok(result.data.host.reason);
    assert.doesNotMatch(JSON.stringify(result), /test-key/);
    assert.deepEqual(requests, [['GET', preferences, 'Bearer test-key']]);
  } finally {
    notificationSettings = previousSettings;
  }
});

test('notification readback reports an upstream failure without losing host detection status', async () => {
  mockUpstream((_request, response) => response.writeHead(503).end());
  const url = (await app.getUrl()) + '/api/rss/download/notifications';
  const response = await fetch(url, { headers: { Cookie: 'z_media_workflow_session=' + adminToken } });
  const result = await response.json();
  assert.equal(result.code, 200);
  assert.equal(result.data.qbittorrent, null);
  assert.match(result.data.readError, /qBittorrent/);
  assert.equal(result.data.host.ip, null);
  assert.deepEqual(requests, [['GET', preferences, 'Bearer test-key']]);
});

test('notification host detection does not use a loopback or container address as the host IP', async () => {
  const loopback = await detectRssCallbackHost('http://127.0.0.1:8080', false);
  assert.equal(loopback.ip, null);
  assert.equal(loopback.callbackUrl, null);
  const docker = await detectRssCallbackHost('http://172.29.0.1:8080', true);
  assert.equal(docker.ip, null);
  assert.match(docker.reason, /Docker/);
});

test('notification saves require admin, preserve foreign hooks and only patch the two notification events', async () => {
  const originalOrigin = process.env.RSS_QBIT_CALLBACK_ORIGIN;
  process.env.RSS_QBIT_CALLBACK_ORIGIN = await app.getUrl();
  const state = {
    autorun_on_torrent_added_enabled: false,
    autorun_on_torrent_added_program: '',
    autorun_enabled: true,
    autorun_program: 'unrelated-hook --secret private-value',
    save_path: '/existing-downloads',
  };
  const updates = [];
  let ignoreWrite = false;
  try {
    mockUpstream(async (request, response) => {
      if (request.url === preferences) return json(response, state);
      if (request.url === '/qbt/api/v2/app/setPreferences') {
        const patch = JSON.parse((await form(request)).json);
        updates.push(patch);
        if (!ignoreWrite) Object.assign(state, patch);
        response.end();
        return;
      }
      response.writeHead(404).end();
    });
    const path = 'download/notifications';
    const auto = { autoConfigure: true };
    assert.equal((await writeRss(path, 'PUT', auto, { token: userToken })).code, 1403);
    const blocked = await writeRss(path, 'PUT', auto);
    assert.match(blocked.message, /外部/);
    assert.equal(updates.length, 0);
    const stale = await writeRss(path, 'PUT', { ...auto, replaceExternal: true, expectedRevision: '0'.repeat(64) });
    assert.equal(stale.code, 1409);
    assert.equal(updates.length, 0);
    const confirmed = await writeRss(path, 'PUT', { ...auto, replaceExternal: true, expectedRevision: blocked.data.revision });
    assert.equal(confirmed.code, 200);
    assert.equal(confirmed.data.autoConfigure, true);
    assert.equal(confirmed.data.qbittorrent.completed.owner, 'managed');
    assert.deepEqual(Object.keys(updates[0]).sort(), [
      'autorun_on_torrent_added_enabled', 'autorun_on_torrent_added_program', 'autorun_program',
    ]);
    assert.equal(state.save_path, '/existing-downloads');
    const token = /Bearer ([^"]+)/.exec(state.autorun_program)[1];
    assert.ok(token.length >= 32);
    assert.equal(confirmed.data.qbittorrent.added.command, state.autorun_on_torrent_added_program);
    assert.equal(confirmed.data.qbittorrent.completed.command, state.autorun_program);
    assert.ok(state.autorun_on_torrent_added_program.includes(' --json "{"event":"added","torrentHash":"%K"}" --url-query "category=%L" '));
    assert.ok(state.autorun_program.includes(' --json "{"event":"completed","torrentHash":"%K"}" '));
    const disabled = await writeRss(path, 'PUT', { autoConfigure: false });
    assert.equal(disabled.data.autoConfigure, false);
    assert.equal(state.autorun_enabled, true);
    assert.equal(updates.length, 1);
    const manual = { autoConfigure: false, manualOrigin: await app.getUrl(), addedEnabled: true, completedEnabled: false };
    const invalid = await writeRss(path, 'PUT', { ...manual, manualOrigin: 'http://example.org/path' });
    assert.equal(invalid.code, 1400);
    assert.equal(updates.length, 1);
    const unrelatedAddress = new URL(config.baseUrl).origin;
    const unverified = await writeRss(path, 'PUT', { ...manual, manualOrigin: unrelatedAddress, completedEnabled: true });
    assert.equal(unverified.code, 200);
    assert.match(unverified.data.addressWarning, /未能验证/);
    assert.equal(unverified.data.manualOrigin, unrelatedAddress);
    assert.equal(unverified.data.qbittorrent.added.callbackUrl, unrelatedAddress + '/api/rss/download/callback');
    assert.equal(unverified.data.qbittorrent.completed.callbackUrl, unrelatedAddress + '/api/rss/download/callback');
    ignoreWrite = true;
    const unconfirmed = await writeRss(path, 'PUT', manual);
    assert.equal(unconfirmed.code, 1503);
    assert.equal(state.autorun_enabled, true);
    ignoreWrite = false;
    const saved = await writeRss(path, 'PUT', manual);
    assert.equal(saved.code, 200);
    assert.equal(saved.data.addressWarning, null);
    assert.equal(saved.data.qbittorrent.completed.enabled, false);
    assert.deepEqual(Object.keys(updates.at(-1)).sort(), ['autorun_enabled', 'autorun_on_torrent_added_program']);

    const callbackUrl = (await app.getUrl()) + '/api/rss/download/callback';
    const notify = async (token, event, category) => (await fetch(callbackUrl + (category === undefined
      ? '' : '?' + new URLSearchParams({ category }).toString()), { method: 'POST',
      headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
      body: JSON.stringify({ event, torrentHash: 'a'.repeat(40) }),
    })).json();
    assert.equal((await notify('invalid-token', 'added')).code, 1403);
    assert.equal(notificationReceipts.size, 0);
    assert.equal((await notify(token, 'added', '剧集 "A" & B')).code, 200);
    assert.equal((await notify(token, 'completed')).code, 200);
    const legacy = await fetch(callbackUrl, { method: 'POST', headers: { Authorization: 'Bearer ' + token },
      body: new URLSearchParams({ event: 'added', torrentHash: 'b'.repeat(40), category: '旧版分类' }) });
    assert.equal((await legacy.json()).code, 1415);
    assert.deepEqual(notificationEvents.slice(-2).map(event => [event.event, event.category]), [
      ['added', '剧集 "A" & B'], ['completed', undefined],
    ]);
    const readback = await (await fetch((await app.getUrl()) + '/api/rss/' + path, {
      headers: { Cookie: 'z_media_workflow_session=' + adminToken },
    })).json();
    assert.ok(Number.isFinite(Date.parse(readback.data.lastReceivedAt.added)));
    assert.ok(Number.isFinite(Date.parse(readback.data.lastReceivedAt.completed)));
    assert.equal(readback.data.qbittorrent.completed.command, state.autorun_program);
  } finally {
    if (originalOrigin === undefined) delete process.env.RSS_QBIT_CALLBACK_ORIGIN;
    else process.env.RSS_QBIT_CALLBACK_ORIGIN = originalOrigin;
  }
});

test('RSS returns flat root subscriptions with raw fields and skips nested subscriptions', async () => {
  const articles = [
    {
      id: '1', title: 'First', date: 'Thu, 10 Dec 2026 09:30:00 +0800',
      link: 'https://example.org/first', torrentURL: 'https://example.org/first.torrent',
      author: 'Example Author', category: 'Updates',
    },
    {
      id: '2', title: 'Second', date: '', link: '/relative-link', isRead: true,
      description: '<p>Example description</p>', extra: { labels: ['release'], note: null },
    },
    { id: '3', title: 'Third' },
  ];
  const feed = {
    title: 'Metadata title', url: feedUrl, uid: 'feed-uid', refreshInterval: 120,
    lastBuildDate: '', isLoading: false, hasError: true, additional: { note: null }, articles,
  };
  mockUpstream((req, res) => {
    if (req.url === preferences) return json(res, { rss_processing_enabled: true, other: 'ignore' });
    if (req.url !== items) return res.writeHead(404).end();
    json(res, { Updates: feed, '技术资讯': { Nested: feed }, '空文件夹': {} });
  });
  assert.deepEqual(await readRss(adminToken), {
    code: 200, message: '成功',
    data: { items: [{ ...feed, name: 'Updates' }] },
  });
  assert.deepEqual(requests, [['GET', preferences, 'Bearer test-key'], ['GET', items, 'Bearer test-key']]);
});

test('RSS returns an empty list when no saved subscriptions exist', async () => {
  mockUpstream((req, res) => json(res, req.url === preferences ? { rss_processing_enabled: true } : {}));
  assert.deepEqual((await readRss(adminToken)).data, { items: [] });
});

test('RSS reports missing configuration or disabled processing without reading articles', async () => {
  mockUpstream((_req, res) => json(res, { rss_processing_enabled: false }));
  const configured = config;
  config = null;
  assert.deepEqual(await readRss(adminToken), { code: 1503, message: '请先配置 qBittorrent 服务地址与 API Key' });
  assert.deepEqual(requests, []);
  config = configured;
  assert.deepEqual(await readRss(adminToken), { code: 1503, message: 'qBittorrent 未启用 RSS 处理' });
  assert.deepEqual(requests.map(([, path]) => path), [preferences]);
});

test('RSS maps upstream authentication failures and refuses redirects', async () => {
  mockUpstream((_req, res) => res.writeHead(403).end('private diagnostics'));
  assert.deepEqual(await readRss(adminToken), { code: 1503, message: 'qBittorrent 鉴权失败，请检查 API Key' });
  mockUpstream((_req, res) => res.writeHead(302, { Location: '/unexpected' }).end());
  assert.deepEqual(await readRss(adminToken), { code: 1503, message: 'qBittorrent 返回重定向，请检查服务地址及路径前缀' });
  assert.equal(requests.length, 1);
});

test('RSS rejects invalid upstream data and reports network failure and timeout', async () => {
  mockUpstream((req, res) => json(res, req.url === preferences ? { rss_processing_enabled: true } : { Feed: { url: feedUrl } }));
  assert.deepEqual(await readRss(adminToken), { code: 1503, message: 'qBittorrent RSS 响应不符合预期' });
  mockUpstream((req) => req.socket.destroy());
  assert.deepEqual(await readRss(adminToken), { code: 1503, message: '无法连接 qBittorrent，请检查地址和网络' });
  mockUpstream(() => {});
  assert.deepEqual(await readRss(adminToken), { code: 1503, message: '连接 qBittorrent 超时' });
});

test('RSS write endpoints enforce permissions, JSON, and field validation', async () => {
  mockUpstream((_req, res) => res.writeHead(500).end());
  const body = { url: feedUrl };
  assert.equal((await writeRss('feeds', 'POST', body, { token: userToken })).code, 1403);
  assert.equal((await writeRss('feeds', 'POST', body, { verified: false })).code, 1403);
  assert.equal((await writeRss('feeds', 'POST', body, { contentType: 'text/plain' })).code, 1415);
  assert.equal((await writeRss('feeds', 'POST', { url: 'https:example.org' })).code, 1400);
  assert.equal((await writeRss('folders', 'POST', { path: '技术资讯' })).code, 1404);
  assert.equal((await writeRss('items/path', 'PATCH', { itemPath: 'Feed', destPath: 'Folder\\Feed' })).code, 1404);
  assert.equal((await writeRss('feeds', 'POST', { url: feedUrl, name: 'Folder\\Feed' })).code, 1400);
  assert.deepEqual(await writeRss('feeds', 'POST', { url: feedUrl, name: '自定义名称' }), {
    code: 1400, message: '新增订阅只接受订阅地址',
  });
  assert.equal((await writeRss('feeds', 'POST', { url: feedUrl, name: '' })).code, 1400);
  assert.equal((await writeRss('feeds/name', 'PATCH', { name: 'Feed', newName: 'Other' })).code, 1404);
  assert.equal((await writeRss('feeds/url', 'PATCH', { name: 'Folder\\Feed', url: feedUrl })).code, 1400);
  assert.equal((await writeRss('feeds', 'DELETE', { name: 'Folder\\Feed' })).code, 1400);
  assert.equal((await writeRss('articles/read', 'PATCH', { name: 'Feed', articleId: '' })).code, 1400);
  assert.deepEqual(requests, []);
});

test('RSS creates subscriptions using their addresses as names and updates URLs separately', async () => {
  const operations = [];
  mockUpstream(async (req, res) => {
    if (req.url === preferences) return json(res, { rss_processing_enabled: true });
    operations.push([req.method, req.url, await form(req)]);
    res.end();
  });
  const check = async (...args) => assert.deepEqual(await writeRss(...args), { code: 200, message: '成功' });
  const url = feedUrl + '?a=1&b=2';
  await check('feeds', 'POST', { url });
  await check('feeds/url', 'PATCH', { name: '项目更新', url: 'https://example.org/new.xml' });
  assert.deepEqual(operations, [
    ['POST', '/qbt/api/v2/rss/addFeed', { path: url, url }],
    ['POST', '/qbt/api/v2/rss/setFeedURL', { path: '项目更新', url: 'https://example.org/new.xml' }],
  ]);
  assert.ok(requests.every(([, , authorization]) => authorization === 'Bearer test-key'));
});

test('RSS reports upstream naming and subscription conflicts without exposing the upstream body', async () => {
  mockUpstream((req, res) => {
    if (req.url === preferences) return json(res, { rss_processing_enabled: true });
    res.writeHead(409).end('private subscription URL');
  });
  assert.deepEqual(await writeRss('feeds', 'POST', { url: feedUrl }), {
    code: 1409, message: '订阅地址或名称已存在',
  });
});

test('RSS deletes only existing root subscriptions and returns the updated list on subsequent reads', async () => {
  const feed = { url: feedUrl, articles: [] };
  const tree = { Feed: feed, Folder: { Nested: feed }, Empty: {} };
  const removed = [];
  mockUpstream(async (req, res) => {
    if (req.url === preferences) return json(res, { rss_processing_enabled: true });
    if (req.url === items) return json(res, tree);
    assert.equal(req.url, '/qbt/api/v2/rss/removeItem');
    const { path } = await form(req);
    removed.push(path);
    delete tree[path];
    res.end();
  });
  assert.equal((await writeRss('feeds', 'DELETE', { name: 'Folder' })).code, 1404);
  assert.equal((await writeRss('feeds', 'DELETE', { name: 'Empty' })).code, 1404);
  assert.equal((await writeRss('feeds', 'DELETE', { name: 'Missing' })).code, 1404);
  assert.deepEqual(removed, []);
  assert.equal((await writeRss('feeds', 'DELETE', { name: 'Feed' })).code, 200);
  assert.deepEqual(removed, ['Feed']);
  assert.deepEqual((await readRss(adminToken)).data.items, []);
});

test('RSS marks only the requested article or all articles in a single feed as read', async () => {
  const articles = [{ id: 'one+&', title: 'First' }, { id: 'two', title: 'Second' }];
  const tree = { Feed: { url: feedUrl, articles }, Folder: {} };
  const marked = [];
  mockUpstream(async (req, res) => {
    if (req.url === preferences) return json(res, { rss_processing_enabled: true });
    if (req.url === items) return json(res, tree);
    assert.equal(req.url, '/qbt/api/v2/rss/markAsRead');
    const fields = await form(req);
    marked.push(fields);
    for (const article of articles) {
      if (!Object.hasOwn(fields, 'articleId') || article.id === fields.articleId) article.isRead = true;
    }
    res.end();
  });
  assert.equal((await writeRss('articles/read', 'PATCH', { name: 'Folder' })).code, 1404);
  assert.equal((await writeRss('articles/read', 'PATCH', { name: 'Feed', articleId: 'missing' })).code, 1404);
  assert.equal((await writeRss('articles/read', 'PATCH', { name: 'Feed', articleId: 'one+&' })).code, 200);
  assert.deepEqual((await readRss(adminToken)).data.items[0].articles.map(a => a.isRead), [true, undefined]);
  assert.equal((await writeRss('articles/read', 'PATCH', { name: 'Feed' })).code, 200);
  assert.deepEqual((await readRss(adminToken)).data.items[0].articles.map(a => a.isRead), [true, true]);
  assert.deepEqual(marked, [{ itemPath: 'Feed', articleId: 'one+&' }, { itemPath: 'Feed' }]);
});
