const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { readFileSync } = require('node:fs');
const { createServer } = require('node:http');
const path = require('node:path');
const { after, before, beforeEach, test } = require('node:test');
const { Module } = require('@nestjs/common');
const { APP_FILTER, APP_GUARD, APP_INTERCEPTOR, NestFactory } = require('@nestjs/core');
const { RssMediaController } = require('../src/controller/rss-media.controller.ts');
const { RssDownloadController } = require('../src/controller/rss-download.controller.ts');
const { RssNotificationProbeController } = require('../src/controller/rss-notification-probe.controller.ts');
const { RssDownloadCallbackController } = require('../src/controller/rss-download-callback.controller.ts');
const { RssController } = require('../src/controller/rss.controller.ts');
const { ApiExceptionFilter } = require('../src/middleware/api-exception.filter.ts');
const { ApiHttpAdapter } = require('../src/middleware/api-http.adapter.ts');
const { ApiResponseInterceptor } = require('../src/middleware/api-response.interceptor.ts');
const { AuthGuard } = require('../src/middleware/auth.guard.ts');
const { RssArticleEntity } = require('../src/model/rss-article.entity.ts');
const { RssDownloadRule } = require('../src/model/rss-download-rule.entity.ts');
const { RssFeed } = require('../src/model/rss-feed.entity.ts');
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
const { buildRssHook, describeRssHook, detectRssCallbackHost, rssCallbackOrigin } = require('../src/util/rss-notification.ts');
const { parseRssFeedXml, redactFeedUrl, RssXmlParseError } = require('../src/util/rss-xml.ts');

const adminToken = 'a'.repeat(43);
const preferences = '/qbt/api/v2/app/preferences';
const requests = [];
const titlesInspected = [];
let reply = (_req, res) => res.writeHead(404).end();
let config;
let upstream;
let app;
let rssService;
let notificationSettings = null;
const notificationReceipts = new Map();
const notificationEvents = [];

// 内存仓储：精确模拟 rss_feeds、rss_articles 与 rss_download_rules 的 TypeORM 查询与更新行为。
const feedStore = new Map();
const articleStore = new Map();
const ruleStore = new Map();

function matchesWhere(row, where) {
  if (!where) return true;
  if (Array.isArray(where)) return where.some(clause => matchesWhere(row, clause));
  for (const [key, expected] of Object.entries(where)) {
    if (expected && typeof expected === 'object' && Array.isArray(expected._value)) {
      if (!expected._value.includes(row[key])) return false;
    } else if (row[key] !== expected) {
      return false;
    }
  }
  return true;
}

function createMemoryRepo(store, defaults = () => ({})) {
  return {
    create(partial) {
      return { ...defaults(), ...partial };
    },
    async find(options = {}) {
      let items = [...store.values()].filter(row => matchesWhere(row, options.where));
      if (options.order) {
        const entries = Object.entries(options.order);
        items.sort((a, b) => {
          for (const [field, dir] of entries) {
            const av = a[field] instanceof Date ? a[field].getTime() : a[field];
            const bv = b[field] instanceof Date ? b[field].getTime() : b[field];
            if (av === bv) continue;
            if (av == null) return 1;
            if (bv == null) return -1;
            const cmp = av < bv ? -1 : 1;
            return String(dir).toUpperCase() === 'DESC' ? -cmp : cmp;
          }
          return 0;
        });
      }
      return items.map(row => ({ ...row }));
    },
    async findOne(options = {}) {
      const list = await this.find(options);
      return list[0] ?? null;
    },
    async findOneBy(where) {
      const found = [...store.values()].find(row => matchesWhere(row, where));
      return found ? { ...found } : null;
    },
    async countBy(where) {
      return [...store.values()].filter(row => matchesWhere(row, where)).length;
    },
    async save(entity) {
      const now = new Date();
      const id = entity.id ?? randomUUID();
      const existing = store.get(id);
      const saved = {
        ...defaults(),
        ...existing,
        ...entity,
        id,
        createdAt: entity.createdAt ?? existing?.createdAt ?? now,
        ...('updatedAt' in defaults() ? { updatedAt: now } : {}),
      };
      store.set(id, saved);
      return { ...saved };
    },
    async insert(entities) {
      const list = Array.isArray(entities) ? entities : [entities];
      const identifiers = [];
      for (const item of list) {
        const saved = await this.save(item);
        identifiers.push({ id: saved.id });
      }
      return { identifiers };
    },
    async update(where, patch) {
      let affected = 0;
      for (const [id, row] of store.entries()) {
        if (matchesWhere(row, where)) {
          store.set(id, { ...row, ...patch, ...('updatedAt' in row ? { updatedAt: new Date() } : {}) });
          affected++;
        }
      }
      return { affected };
    },
    async delete(where) {
      let affected = 0;
      for (const [id, row] of [...store.entries()]) {
        if (matchesWhere(row, where)) {
          store.delete(id);
          affected++;
        }
      }
      return { affected };
    },
  };
}

const feedRepo = createMemoryRepo(feedStore, () => ({
  siteTitle: null,
  enabled: true,
  maxArticles: 100,
  lastBuildDate: null,
  lastSyncedAt: null,
  lastAttemptAt: null,
  lastError: null,
  createdAt: new Date(),
  updatedAt: new Date(),
}));
const articleRepo = createMemoryRepo(articleStore, () => ({
  link: null,
  torrentUrl: null,
  canonicalTorrentUrl: null,
  category: null,
  author: null,
  comments: null,
  description: null,
  publishedAt: null,
  rawDate: null,
  isRead: false,
  fetchedAt: new Date(),
  createdAt: new Date(),
}));
const ruleRepo = createMemoryRepo(ruleStore, () => ({
  enabled: true,
  sortOrder: 10,
  feeds: [],
  createdAt: new Date(),
  updatedAt: new Date(),
}));

function resolveRepository(entity) {
  if (entity === RssFeed) return feedRepo;
  if (entity === RssArticleEntity) return articleRepo;
  if (entity === RssDownloadRule) return ruleRepo;
  throw new Error('Unexpected entity in rss.test.cjs: ' + (entity?.name ?? entity));
}

const fakeDatabase = {
  withAdvisoryLock: async (_name, work) => work(),
  getRepository: async entity => resolveRepository(entity),
  transaction: async work => work({ getRepository: entity => resolveRepository(entity) }),
};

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
      { provide: DatabaseService, useValue: fakeDatabase },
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
      { provide: RssDownloadPreferencesService, useValue: {
        read: async () => ({ enabled: false }), sources: async () => ({ feeds: [], categories: [] }),
        save: async body => body,
      } },
      { provide: RssDownloadMatchService, useValue: { preview: async body => ({ previewRequest: body }) } },
      { provide: RssDownloadQueueService, useValue: { list: async () => ({ items: [] }), listFiles: async () => ({ items: [] }),
        listMedia: async () => ({ items: [{ id: 'media-fixture' }] }), listMediaRecords: async mediaId => ({ items: [{ mediaId }] }),
        updateMediaRetention: async (id, body) => ({ id, status: body.keepForever ? 'keep_forever' : 'active' }),
        unblockMedia: async id => ({ id, status: 'active' }),
        retry: async id => ({ id, queueStatus: 'pending' }), deleteSeasonRecord: async id => ({ id }) } },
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
      { provide: SessionService, useValue: { authenticate: async token => {
        if (token === adminToken) return { user: { username: 'admin' } };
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
  rssService = app.get(RssService);
  rssService.configureRuntimeLimits({ fetchTimeoutMs: 400, cooldownMs: 60_000 });
});

beforeEach(() => {
  feedStore.clear();
  articleStore.clear();
  ruleStore.clear();
  requests.length = 0;
  rssService?.configureRuntimeLimits({ fetchTimeoutMs: 400, cooldownMs: 60_000 });
});

after(async () => {
  await app?.close();
  if (upstream) {
    upstream.closeAllConnections();
    await new Promise(resolve => upstream.close(resolve));
  }
});

function upstreamOrigin() {
  return `http://127.0.0.1:${upstream.address().port}`;
}

function mockUpstream(handler) {
  config = { baseUrl: `${upstreamOrigin()}/qbt/`, apiKey: 'test-key' };
  requests.length = 0;
  reply = handler;
}

function json(res, value) {
  res.setHeader('Content-Type', 'application/json');
  res.end(JSON.stringify(value));
}

function xml(res, body) {
  res.setHeader('Content-Type', 'application/rss+xml; charset=utf-8');
  res.end(body);
}

async function readRss(token) {
  const headers = token ? { Cookie: `z_media_workflow_session=${token}` } : {};
  const response = await fetch(`${await app.getUrl()}/api/rss`, { headers });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('Cache-Control'), 'no-store');
  return response.json();
}

async function writeRss(route, method, body, { token = adminToken, verified = true, contentType = 'application/json' } = {}) {
  const headers = { Cookie: `z_media_workflow_session=${token}` };
  if (body !== undefined) headers['Content-Type'] = contentType;
  if (verified) headers['X-Media-Workflow-Request'] = '1';
  const response = await fetch(`${await app.getUrl()}/api/rss/${route}`, {
    method,
    headers,
    ...(body !== undefined ? { body: typeof body === 'string' && contentType !== 'application/json' ? body : JSON.stringify(body) } : {}),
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

test('parseRssFeedXml accurately parses real HDSky, HHClub, M-Team RSS 2.0 samples, Atom feeds, and blocks XXE', () => {
  const prdsDir = path.resolve(__dirname, '../../prds');
  const hdskyXml = readFileSync(path.join(prdsDir, 'hdsky-torrentrss.xml'), 'utf8');
  const hhclubXml = readFileSync(path.join(prdsDir, 'hhclub-torrentrss.xml'), 'utf8');
  const mteamXml = readFileSync(path.join(prdsDir, 'mteam-torrentrss.xml'), 'utf8');

  const hdsky = parseRssFeedXml(hdskyXml);
  assert.equal(hdsky.siteTitle, 'HDSky Torrents');
  assert.equal(hdsky.articles.length, 50);
  assert.match(hdsky.articles[0].title, /Where Colors Dream/);
  assert.ok(hdsky.articles[0].torrentUrl.startsWith('https://hdsky.me/download.php?'));
  assert.ok(hdsky.articles[0].description.includes('https://img.hdsky.me/'));

  const hhclub = parseRssFeedXml(hhclubXml);
  assert.equal(hhclub.siteTitle, 'HHCLUB Torrents');
  assert.equal(hhclub.articles.length, 50);
  // 验证 XML 属性中的 &amp; 已解码为 &，且 CDATA 内 HTML 原样保留。
  assert.ok(!hhclub.articles[0].torrentUrl.includes('&amp;'));
  assert.ok(hhclub.articles[0].torrentUrl.includes('&passkey='));
  assert.equal(hhclub.articles[0].articleGuid, '676c8223f3e46e807ab6313dd6cff830cc42a9ce');

  const mteam = parseRssFeedXml(mteamXml);
  assert.equal(mteam.siteTitle, 'M-Team - TP');
  assert.equal(mteam.articles.length, 30);
  const dsod = mteam.articles.find(a => a.articleGuid === '1325096');
  assert.ok(dsod);
  assert.match(dsod.category, /AV\(無碼\)/);
  assert.ok(dsod.torrentUrl.startsWith('https://rss.m-team.cc/api/rss/dlv2?sign='));
  // 动态签名剥离后规范键不含 sign 与 t，但保留 tid 与 uid。
  assert.ok(!dsod.canonicalTorrentUrl.includes('sign='));
  assert.ok(!dsod.canonicalTorrentUrl.includes('t='));
  assert.ok(dsod.canonicalTorrentUrl.includes('tid=1325096'));
  // 非 CDATA 的转义 HTML 描述应被单次还原为 <p><img ...
  assert.ok(mteam.articles[0].description.startsWith('<p><img '));

  // Atom 1.0 兼容校验
  const atom = parseRssFeedXml(`<?xml version="1.0" encoding="utf-8"?>
    <feed xmlns="http://www.w3.org/2005/Atom">
      <title>Atom Releases, Main</title>
      <updated>2027-01-01T10:00:00Z</updated>
      <entry>
        <id>urn:uuid:entry-1</id>
        <title>Sample Atom Release</title>
        <published>2027-01-01T09:00:00Z</published>
        <link rel="alternate" href="https://example.org/entry/1" />
        <link rel="enclosure" type="application/x-bittorrent" href="https://example.org/dl/1.torrent" />
        <category term="Movie" />
        <summary>&lt;p&gt;Atom summary&lt;/p&gt;</summary>
      </entry>
    </feed>`);
  assert.equal(atom.siteTitle, 'Atom Releases, Main');
  assert.equal(atom.articles.length, 1);
  assert.equal(atom.articles[0].torrentUrl, 'https://example.org/dl/1.torrent');
  assert.equal(atom.articles[0].category, 'Movie');
  assert.equal(atom.articles[0].description, '<p>Atom summary</p>');

  // 拒绝 XXE 实体定义、JSON 错误响应和畸形 XML
  assert.throws(
    () => parseRssFeedXml('<!DOCTYPE rss [<!ENTITY xxe SYSTEM "file:///etc/passwd">]><rss><channel><title>&xxe;</title></channel></rss>'),
    RssXmlParseError,
  );
  assert.throws(() => parseRssFeedXml('{"code":"1","message":"連結不可用！ 超出有效期"}'), RssXmlParseError);
  assert.throws(() => parseRssFeedXml('<html><body>Login</body></html>'), RssXmlParseError);
  assert.equal(
    redactFeedUrl('https://user:secret@rss.m-team.cc/api/rss/fetch?sign=abcdef&uid=264393#hash'),
    'https://rss.m-team.cc/api/rss/fetch',
  );
});

test('RSS requires a valid administrator session and operates completely independently of qBittorrent', async () => {
  config = null; // 未配置 qBittorrent 时，自管 RSS 仍完全可用
  mockUpstream((_req, res) => res.writeHead(500).end());
  config = null;

  assert.equal((await readRss()).code, 1401);
  assert.equal((await readRss('x'.repeat(43))).code, 1401);
  assert.deepEqual(requests, []);

  // 已登录管理员只读查询空库返回空列表，不发起任何外部 HTTP 请求
  const empty = await readRss(adminToken);
  assert.deepEqual(empty, { code: 200, message: '成功', data: { items: [] } });
  assert.deepEqual(requests, []);
});

test('self-managed RSS creates feeds with auto-extracted title, pure local GET, in-place dlv2 signature refresh, cooldown, and configurable maxArticles', async () => {
  config = null; // 证明全程无需 qBittorrent
  let currentSign = 'sign_v1';
  let currentT = '1798800000';
  let upstreamHits = 0;

  reply = (req, res) => {
    if (req.url.startsWith('/mteam.xml')) {
      upstreamHits++;
      return xml(res, `<?xml version="1.0" encoding="UTF-8"?>
        <rss version="2.0">
          <channel>
            <title>M-Team, TP</title>
            <lastBuildDate>Fri, 01 Jan 2027 12:00:00 GMT</lastBuildDate>
            ${Array.from({ length: 15 }, (_, idx) => {
              const num = idx + 1;
              const pub = new Date(Date.UTC(2027, 0, 1, 12, 0, 15 - idx)).toUTCString();
              return `<item>
                <guid isPermaLink="false">tid-${num}</guid>
                <title>[AV(無碼)/HD Uncensored]DSOD-${String(100 + num)} 中字</title>
                <link>https://kp.m-team.cc/detail/${num}</link>
                <pubDate>${pub}</pubDate>
                <category>AV(無碼)/HD Uncensored</category>
                <description>&lt;p&gt;作品 ${num}&lt;/p&gt;</description>
                <enclosure type="application/x-bittorrent" length="1024"
                  url="https://rss.m-team.cc/api/rss/dlv2?sign=${currentSign}&amp;t=${currentT}&amp;tid=${num}&amp;uid=264393" />
              </item>`;
            }).join('')}
          </channel>
        </rss>`);
    }
    res.writeHead(404).end();
  };

  const targetUrl = `${upstreamOrigin()}/mteam.xml?sign=secret_feed_token&uid=264393`;
  // 新增订阅：留空 name 自动提取频道 title（并将英文逗号替换为空格），设置 maxArticles = 12（裁剪 15 篇至最新 12 篇）
  const created = await writeRss('feeds', 'POST', { url: targetUrl, maxArticles: 12 });
  assert.equal(created.code, 200);
  assert.equal(created.data.name, 'M-Team TP');
  assert.equal(created.data.maxArticles, 12);
  assert.equal(created.data.articleCount, 12);
  assert.equal(upstreamHits, 1);

  const feedId = created.data.id;
  // 重复地址或重复名称返回 1409 且不请求上游
  assert.equal((await writeRss('feeds', 'POST', { url: targetUrl, name: '另一个名称' })).code, 1409);
  assert.equal((await writeRss('feeds', 'POST', { url: `${upstreamOrigin()}/other.xml`, name: 'm-team tp' })).code, 1409);
  assert.equal(upstreamHits, 1);

  // GET /api/rss 纯读本地库，不触发上游请求
  const snap1 = await readRss(adminToken);
  assert.equal(upstreamHits, 1);
  assert.equal(snap1.data.items.length, 1);
  assert.equal(snap1.data.items[0].articles.length, 12);
  assert.equal(snap1.data.items[0].articles[0].id, 'tid-1');
  assert.ok(snap1.data.items[0].articles[0].torrentURL.includes('sign=sign_v1&t=1798800000'));

  // 标记 tid-1 已读（纯本地操作）
  assert.equal((await writeRss('articles/read', 'PATCH', { feedId, articleId: 'tid-1' })).code, 200);
  assert.equal((await readRss(adminToken)).data.items[0].articles[0].isRead, true);
  assert.equal(upstreamHits, 1);

  // 60 秒冷却期内手动同步：跳过上游拉取
  const cooled = await writeRss('sync', 'POST', { feedId });
  assert.equal(cooled.code, 200);
  assert.equal(cooled.data.skippedCooldown, 1);
  assert.equal(upstreamHits, 1);

  // 放开冷却后再次同步：上游签发新 sign_v2 与新时间戳，原地覆盖更新 torrentURL 且保留 tid-1 的已读状态！
  rssService.configureRuntimeLimits({ cooldownMs: 0 });
  currentSign = 'sign_v2';
  currentT = '1798800900';
  const synced = await writeRss('sync', 'POST', { feedId });
  assert.equal(synced.code, 200);
  assert.equal(synced.data.synced, 1);
  assert.equal(upstreamHits, 2);

  const snap2 = await readRss(adminToken);
  const firstArticle = snap2.data.items[0].articles[0];
  assert.equal(firstArticle.id, 'tid-1');
  assert.equal(firstArticle.isRead, true);
  assert.ok(firstArticle.torrentURL.includes('sign=sign_v2&t=1798800900'));

  // 验证纯本地按规范键反查最新动态签名 URL
  const cachedLookup = await rssService.lookupCachedTorrentUrl(
    'M-Team TP',
    'https://rss.m-team.cc/api/rss/dlv2?tid=1&uid=264393',
  );
  assert.equal(cachedLookup.feedFound, true);
  assert.ok(cachedLookup.torrentUrl.includes('sign=sign_v2&t=1798800900'));

  // 绑定一条下载规则后：重命名订阅自动同步规则显示名；调小 maxArticles = 10 立即裁剪超出旧文章；被绑定时拒绝删除（1409）
  const rule = await ruleRepo.save({
    name: '成人规则',
    feeds: [{ uid: feedId, name: 'M-Team TP' }],
  });
  const patched = await writeRss(`feeds/${feedId}`, 'PATCH', {
    name: 'M-Team 成人源',
    maxArticles: 10,
  });
  assert.equal(patched.code, 200);
  assert.equal(patched.data.articleCount, 10);
  assert.equal((await readRss(adminToken)).data.items[0].articles.length, 10);
  const updatedRule = await ruleRepo.findOneBy({ id: rule.id });
  assert.deepEqual(updatedRule.feeds, [{ uid: feedId, name: 'M-Team 成人源' }]);

  const blockedDelete = await writeRss(`feeds/${feedId}`, 'DELETE');
  assert.equal(blockedDelete.code, 1409);
  assert.match(blockedDelete.message, /成人规则/);

  // 解除规则绑定后可正常删除并级联清理缓存文章
  await ruleRepo.delete({ id: rule.id });
  const deleted = await writeRss(`feeds/${feedId}`, 'DELETE');
  assert.equal(deleted.code, 200);
  assert.equal(articleStore.size, 0);
  assert.deepEqual((await readRss(adminToken)).data.items, []);
});

test('self-managed RSS validates parameters, redacts sensitive query tokens on failure, and preserves cached articles when sync fails', async () => {
  assert.equal((await writeRss('feeds', 'POST', { url: 'https://example.org/a.xml' }, { verified: false })).code, 1403);
  assert.equal((await writeRss('feeds', 'POST', '{bad', { contentType: 'text/plain' })).code, 1415);
  assert.equal((await writeRss('feeds', 'POST', { url: 'ftp://example.org/a.xml' })).code, 1400);
  // 禁止英文逗号（qBittorrent 标签分隔符）及超出 10-1000 范围的保留篇数
  assert.equal((await writeRss('feeds', 'POST', { url: 'https://example.org/a.xml', name: 'Bad,Name' })).code, 1400);
  assert.equal((await writeRss('feeds', 'POST', { url: 'https://example.org/a.xml', maxArticles: 5 })).code, 1400);
  assert.equal((await writeRss('feeds', 'POST', { url: 'https://example.org/a.xml', maxArticles: 1001 })).code, 1400);
  assert.equal((await writeRss('feeds/not-a-uuid', 'PATCH', { enabled: false })).code, 1400);
  assert.equal((await writeRss('feeds/not-a-uuid', 'DELETE')).code, 1400);

  let mode = 'ok';
  reply = (_req, res) => {
    if (mode === 'ok') {
      return xml(res, `<rss version="2.0"><channel><title>Safe Feed</title>
        <item><guid>g1</guid><title>Item 1</title><enclosure url="https://example.org/1.torrent" type="application/x-bittorrent"/></item>
      </channel></rss>`);
    }
    if (mode === 'json_error') {
      res.setHeader('Content-Type', 'application/json');
      return res.end('{"secret":"MUST_NOT_LEAK"}');
    }
    if (mode === 'http_502') {
      return res.writeHead(502).end('upstream secret stacktrace');
    }
    if (mode === 'hang') {
      return; // 触发超时
    }
    reqDestroy(res);
  };
  function reqDestroy(res) {
    res.socket?.destroy();
  }

  const secretUrl = `${upstreamOrigin()}/feed.xml?passkey=TOP_SECRET_PASSKEY_123&sign=SECRET_SIGN_456`;
  mode = 'json_error';
  const badXml = await writeRss('feeds', 'POST', { url: secretUrl });
  assert.equal(badXml.code, 1400);
  assert.doesNotMatch(JSON.stringify(badXml), /TOP_SECRET_PASSKEY_123|SECRET_SIGN_456|MUST_NOT_LEAK/);

  mode = 'hang';
  const timedOut = await writeRss('feeds', 'POST', { url: secretUrl });
  assert.equal(timedOut.code, 1503);
  assert.match(timedOut.message, /超时/);
  assert.doesNotMatch(JSON.stringify(timedOut), /TOP_SECRET_PASSKEY_123|SECRET_SIGN_456/);

  mode = 'ok';
  const created = await writeRss('feeds', 'POST', { url: secretUrl });
  assert.equal(created.code, 200);
  const feedId = created.data.id;

  // 同步失败时保留已有缓存文章，并记录脱敏后的 lastError
  rssService.configureRuntimeLimits({ cooldownMs: 0 });
  mode = 'http_502';
  const failedSync = await writeRss('sync', 'POST', { feedId });
  assert.equal(failedSync.code, 200);
  assert.equal(failedSync.data.failed, 1);
  assert.doesNotMatch(JSON.stringify(failedSync), /TOP_SECRET_PASSKEY_123|SECRET_SIGN_456|stacktrace/);

  const afterFail = await readRss(adminToken);
  assert.equal(afterFail.data.items[0].hasError, true);
  assert.equal(afterFail.data.items[0].articles.length, 1);
  assert.doesNotMatch(afterFail.data.items[0].lastError, /TOP_SECRET_PASSKEY_123|SECRET_SIGN_456/);

  // 整源标为已读
  assert.equal((await writeRss('articles/read', 'PATCH', { feedId })).code, 200);
  assert.equal((await readRss(adminToken)).data.items[0].articles[0].isRead, true);
});

test('RSS download endpoints enforce administrator access and only forward the submitted title', async () => {
  const endpoint = (await app.getUrl()) + '/api/rss/download/options';
  assert.equal((await (await fetch(endpoint)).json()).code, 1401);
  const optionsResponse = await fetch(endpoint, { headers: { Cookie: 'z_media_workflow_session=' + adminToken } });
  assert.equal(optionsResponse.headers.get('Cache-Control'), 'no-store');
  assert.deepEqual((await optionsResponse.json()).data, []);

  const body = { title: '炮神 S01E17', torrentURL: 'https://example.invalid/private' };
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
  assert.deepEqual((await writeRss('download/preferences', 'PUT', input)).data, input);
  assert.equal((await writeRss('download/preview', 'POST', { ruleId: 'ae7b923a-1a22-4d47-aa76-cad645773f4a' }, { verified: false })).code, 1403);
  assert.deepEqual(
    (await writeRss('download/preview', 'POST', { ruleId: 'ae7b923a-1a22-4d47-aa76-cad645773f4a' })).data,
    { previewRequest: { ruleId: 'ae7b923a-1a22-4d47-aa76-cad645773f4a' } },
  );
  const id = 'ae7b923a-1a22-4d47-aa76-cad645773f4a';
  const retryRoute = 'download/queue/' + id + '/retry';
  assert.equal((await writeRss('download/queue/1/retry', 'POST', {})).code, 1400);
  assert.deepEqual((await writeRss(retryRoute, 'POST', {})).data, { id, queueStatus: 'pending' });
  assert.deepEqual((await writeRss('download/queue/' + id + '/recheck', 'POST', {})).data, { id, replacement: null });
  const deleteRoute = 'download/queue/' + id;
  assert.equal((await writeRss(deleteRoute, 'DELETE', {}, { verified: false })).code, 1403);
  assert.deepEqual((await writeRss(deleteRoute, 'DELETE', {})).data, { id });
  const filesEndpoint = (await app.getUrl()) + '/api/rss/download/queue/' + id + '/files';
  const mediaEndpoint = (await app.getUrl()) + '/api/rss/download/media';
  const adminHeaders = { Cookie: 'z_media_workflow_session=' + adminToken };
  assert.equal((await (await fetch(mediaEndpoint)).json()).code, 1401);
  assert.deepEqual((await (await fetch(mediaEndpoint, { headers: adminHeaders })).json()).data, { items: [{ id: 'media-fixture' }] });
  assert.equal((await (await fetch(mediaEndpoint + '/invalid/records', { headers: adminHeaders })).json()).code, 1400);
  assert.deepEqual((await (await fetch(mediaEndpoint + '/' + id + '/records', { headers: adminHeaders })).json()).data, { items: [{ mediaId: id }] });
  const retentionRoute = 'download/media/' + id + '/retention';
  assert.equal((await writeRss(retentionRoute, 'PATCH', { keepForever: true }, { verified: false })).code, 1403);
  assert.equal((await writeRss('download/media/invalid/retention', 'PATCH', { keepForever: true })).code, 1400);
  assert.deepEqual((await writeRss(retentionRoute, 'PATCH', { keepForever: true })).data, { id, status: 'keep_forever' });
  const blockRoute = 'download/media/' + id + '/block';
  assert.equal((await writeRss(blockRoute, 'POST', {}, { verified: false })).code, 1403);
  assert.equal((await writeRss('download/media/invalid/block', 'POST', {})).code, 1400);
  assert.deepEqual((await writeRss(blockRoute, 'POST', {})).data, {
    id, status: 'blocked', deletedRecords: 2, deletedTorrents: 1, remainingRecords: 0,
  });
  const unblockRoute = 'download/media/' + id + '/block';
  assert.equal((await writeRss(unblockRoute, 'DELETE', {}, { verified: false })).code, 1403);
  assert.equal((await writeRss('download/media/invalid/block', 'DELETE', {})).code, 1400);
  assert.deepEqual((await writeRss(unblockRoute, 'DELETE', {})).data, { id, status: 'active' });
  assert.equal((await (await fetch(filesEndpoint)).json()).code, 1401);
  assert.deepEqual((await (await fetch(filesEndpoint, { headers: { Cookie: 'z_media_workflow_session=' + adminToken } })).json()).data, { items: [] });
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
    assert.equal(anonymous.code, 1401);
    assert.doesNotMatch(JSON.stringify(anonymous), /hidden-argument|readback-fixture-token/);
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

test('rssCallbackOrigin and describeRssHook support safe subpath bases and reject unsafe URLs', () => {
  assert.equal(rssCallbackOrigin('https://example.org/mediaflow/'), 'https://example.org/mediaflow');
  assert.equal(rssCallbackOrigin('http://192.168.1.20:3000/mediaflow'), 'http://192.168.1.20:3000/mediaflow');
  assert.equal(rssCallbackOrigin('http://example.org/mediaflow?x=1'), undefined);
  assert.equal(rssCallbackOrigin('http://example.org/a/../b'), undefined);
  assert.equal(rssCallbackOrigin('http://example.org/"bad"'), undefined);
  const hook = buildRssHook('completed', 'https://example.org/mediaflow', 'secret-token');
  assert.deepEqual(describeRssHook(true, hook, 'completed', 'secret-token'), {
    enabled: true,
    owner: 'managed',
    callbackUrl: 'https://example.org/mediaflow/api/rss/download/callback',
  });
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
    const routePath = 'download/notifications';
    const auto = { autoConfigure: true };
    const blocked = await writeRss(routePath, 'PUT', auto);
    assert.match(blocked.message, /外部/);
    assert.equal(updates.length, 0);
    const stale = await writeRss(routePath, 'PUT', { ...auto, replaceExternal: true, expectedRevision: '0'.repeat(64) });
    assert.equal(stale.code, 1409);
    assert.equal(updates.length, 0);
    const confirmed = await writeRss(routePath, 'PUT', { ...auto, replaceExternal: true, expectedRevision: blocked.data.revision });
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
    const disabled = await writeRss(routePath, 'PUT', { autoConfigure: false });
    assert.equal(disabled.data.autoConfigure, false);
    assert.equal(state.autorun_enabled, true);
    assert.equal(updates.length, 1);
    const manual = { autoConfigure: false, manualOrigin: await app.getUrl(), addedEnabled: true, completedEnabled: false };
    const invalid = await writeRss(routePath, 'PUT', { ...manual, manualOrigin: 'http://example.org/mediaflow?invalid=1' });
    assert.equal(invalid.code, 1400);
    assert.equal(updates.length, 1);
    const unrelatedAddress = new URL(config.baseUrl).origin;
    const unverified = await writeRss(routePath, 'PUT', { ...manual, manualOrigin: unrelatedAddress, completedEnabled: true });
    assert.equal(unverified.code, 200);
    assert.match(unverified.data.addressWarning, /未能验证/);
    assert.equal(unverified.data.manualOrigin, unrelatedAddress);
    assert.equal(unverified.data.qbittorrent.added.callbackUrl, unrelatedAddress + '/api/rss/download/callback');
    assert.equal(unverified.data.qbittorrent.completed.callbackUrl, unrelatedAddress + '/api/rss/download/callback');
    ignoreWrite = true;
    const unconfirmed = await writeRss(routePath, 'PUT', manual);
    assert.equal(unconfirmed.code, 1503);
    assert.equal(state.autorun_enabled, true);
    ignoreWrite = false;
    const saved = await writeRss(routePath, 'PUT', manual);
    assert.equal(saved.code, 200);
    assert.equal(saved.data.addressWarning, null);
    assert.equal(saved.data.qbittorrent.completed.enabled, false);
    assert.deepEqual(Object.keys(updates.at(-1)).sort(), ['autorun_enabled', 'autorun_on_torrent_added_program']);

    const callbackUrl = (await app.getUrl()) + '/api/rss/download/callback';
    const notify = async (tokenValue, event, category) => (await fetch(callbackUrl + (category === undefined
      ? '' : '?' + new URLSearchParams({ category }).toString()), { method: 'POST',
      headers: { Authorization: 'Bearer ' + tokenValue, 'Content-Type': 'application/json' },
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
    const readback = await (await fetch((await app.getUrl()) + '/api/rss/' + routePath, {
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
