const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { after, before, test } = require('node:test');
const { Module } = require('@nestjs/common');
const { APP_FILTER, APP_GUARD, APP_INTERCEPTOR, NestFactory } = require('@nestjs/core');
const { RssDownloadRulesController } = require('../src/controller/rss-download-rules.controller.ts');
const { ApiExceptionFilter } = require('../src/middleware/api-exception.filter.ts');
const { ApiHttpAdapter } = require('../src/middleware/api-http.adapter.ts');
const { ApiResponseInterceptor } = require('../src/middleware/api-response.interceptor.ts');
const { AuthGuard } = require('../src/middleware/auth.guard.ts');
const { MediaRecognitionRecord } = require('../src/model/media-recognition.entity.ts');
const { MediaTechnicalOption } = require('../src/model/media-technical-option.entity.ts');
const { RssDownloadRule } = require('../src/model/rss-download-rule.entity.ts');
const { RssMediaRecord } = require('../src/model/rss-media-record.entity.ts');
const { RssMedia } = require('../src/model/rss-media.entity.ts');
const { DatabaseService } = require('../src/service/database.service.ts');
const { JellyfinService } = require('../src/service/jellyfin.service.ts');
const { MediaRecognitionScheduleService } = require('../src/service/media-recognition-schedule.service.ts');
const { MediaRecognitionService } = require('../src/service/media-recognition.service.ts');
const { QBittorrentDownloadService } = require('../src/service/qbittorrent-download.service.ts');
const { RedisService } = require('../src/service/redis.service.ts');
const { RssDownloadPreferencesService } = require('../src/service/rss-download-preferences.service.ts');
const { RssDownloadRulesService } = require('../src/service/rss-download-rules.service.ts');
const { SessionService } = require('../src/service/session.service.ts');
const { SystemConfigService } = require('../src/service/system-config.service.ts');
const { sessionCookie } = require('../src/util/auth-request.ts');
const { categoryRelocationsKey } = require('../src/util/media-completion-queue.ts');
const {
  parseRssDownloadRuleInput,
  parseRuleOrderInput,
  validateRuleAgainstContext,
} = require('../src/util/rss-download-rule.ts');

const tvLibId = 'a'.repeat(32);
const movieLibId = 'b'.repeat(32);
const avLibId = 'c'.repeat(32);
const adminToken = 'A'.repeat(43);
const adminCookie = `${sessionCookie}=${adminToken}`;

const dictionaryOptions = [
  { category: 'resolution', value: '2160p', displayName: '2160p', aliases: ['4K'], enabled: true },
  { category: 'resolution', value: '1080p', displayName: '1080p', aliases: [], enabled: true },
  { category: 'videoCodec', value: 'hevc', displayName: 'HEVC', aliases: ['H.265'], enabled: true },
  { category: 'dynamicRange', value: 'dv', displayName: 'DV', aliases: ['杜比视界'], enabled: true },
];

let app;
let baseUrl;
let rulesStore = [];
let mediaStore = [];
let downloadStore = [];
let qbOnline = true;
let qbCategories = ['tv', 'tv-archive', 'tv-final', 'movies-4k', 'movies', 'adult'];
let qbTorrents = [];
let qbActions = [];
let relocationRedis = new Map();
let downloadConfigState = { enabled: false, revision: 'initial-rev' };
let jellyfinOnline = true;
let jellyfinLibraries = [
  { id: tvLibId, name: '电视剧', mediaType: 'series', locations: ['/media/tv', '/media/tv-archive'] },
  { id: movieLibId, name: '4K 电影', mediaType: 'movie', locations: ['/media/movies'] },
  { id: avLibId, name: '私人电影', mediaType: 'movie', locations: ['/media/private'] },
];

function createInMemoryRuleRepo() {
  return {
    find: async opts => {
      const copy = [...rulesStore];
      if (opts?.order?.sortOrder === 'ASC') {
        copy.sort((a, b) => a.sortOrder - b.sortOrder || a.createdAt - b.createdAt || a.id.localeCompare(b.id));
      }
      return copy;
    },
    findOneBy: async where => {
      if (where.id !== undefined) return rulesStore.find(r => r.id === where.id) ?? null;
      if (where.name !== undefined) return rulesStore.find(r => r.name === where.name) ?? null;
      return null;
    },
    existsBy: async where => {
      if (where.name !== undefined) return rulesStore.some(r => r.name === where.name);
      return false;
    },
    create: partial => ({ ...partial }),
    save: async input => {
      const now = new Date();
      if (Array.isArray(input)) {
        for (const item of input) {
          item.updatedAt = now;
          const idx = rulesStore.findIndex(r => r.id === item.id);
          if (idx >= 0) rulesStore[idx] = item;
        }
        return input;
      }
      const existingIdx = input.id ? rulesStore.findIndex(r => r.id === input.id) : -1;
      if (existingIdx >= 0) {
        const updated = { ...rulesStore[existingIdx], ...input, updatedAt: now };
        rulesStore[existingIdx] = updated;
        return updated;
      }
      const created = {
        ...input,
        id: randomUUID(),
        createdAt: now,
        updatedAt: now,
      };
      rulesStore.push(created);
      return created;
    },
    delete: async where => {
      const beforeCount = rulesStore.length;
      rulesStore = rulesStore.filter(r => r.id !== where.id);
      return { affected: beforeCount - rulesStore.length };
    },
  };
}

const mockManager = {
  getRepository: entity => {
    if (entity === RssDownloadRule) return createInMemoryRuleRepo();
    if (entity === MediaTechnicalOption) return { find: async () => dictionaryOptions };
    if (entity === RssMedia) {
      return {
        find: async ({ where } = {}) => mediaStore.filter(m => !where?.ruleId || m.ruleId === where.ruleId),
        countBy: async ({ ruleId }) => mediaStore.filter(m => m.ruleId === ruleId).length,
      };
    }
    if (entity === RssMediaRecord) {
      return {
        find: async ({ where } = {}) => downloadStore.filter(d => {
          const mediaMatch = where?.mediaId?._type === 'in'
            ? where.mediaId.value.includes(d.mediaId)
            : (!where?.mediaId || d.mediaId === where.mediaId);
          return mediaMatch && Boolean(d.torrentHash);
        }),
      };
    }
    throw new Error(`Unexpected entity repository: ${entity?.name}`);
  },
};

const mockRedisService = {
  evaluate: async (script, keys, args) => {
    if (keys?.[0] !== categoryRelocationsKey) return null;
    if (script.includes('HGETALL')) {
      const flat = [];
      for (const [k, v] of relocationRedis.entries()) flat.push(k, v);
      return flat;
    }
    if (script.includes('HGET')) return relocationRedis.get(args[0]) ?? null;
    if (script.includes('HSET')) { relocationRedis.set(args[0], args[1]); return 1; }
    if (script.includes('HDEL')) { relocationRedis.delete(args[0]); return 1; }
    return null;
  },
};

const mockQbService = {
  connect: async () => {
    if (!qbOnline) throw new Error('qBittorrent 连接失败');
    return {
      categories: async () => qbCategories,
      torrents: async ({ hashes } = {}) => {
        if (!hashes) return qbTorrents;
        const set = new Set(hashes.split('|'));
        return qbTorrents.filter(t => set.has(t.hash));
      },
      setAutoManagement: async (hashes, enable) => {
        qbActions.push({ action: 'setAutoManagement', hashes, enable });
        const set = new Set(Array.isArray(hashes) ? hashes : [hashes]);
        for (const t of qbTorrents) if (set.has(t.hash)) t.autoTmm = enable;
      },
      setCategory: async (hashes, category) => {
        qbActions.push({ action: 'setCategory', hashes, category });
        const set = new Set(Array.isArray(hashes) ? hashes : [hashes]);
        for (const t of qbTorrents) {
          if (set.has(t.hash)) {
            t.category = category;
            t.state = 'moving';
          }
        }
      },
    };
  },
};

before(async () => {
  class RulesTestModule {}
  Module({
    controllers: [RssDownloadRulesController],
    providers: [
      RssDownloadRulesService,
      {
        provide: DatabaseService,
        useValue: {
          withAdvisoryLock: async (_key, work) => work(),
          getRepository: async entity => mockManager.getRepository(entity),
        },
      },
      {
        provide: SystemConfigService,
        useValue: {
          update: async (_name, change) => {
            downloadConfigState = await change(downloadConfigState, mockManager);
            return downloadConfigState;
          },
        },
      },
      {
        provide: JellyfinService,
        useValue: {
          connect: async () => {
            if (!jellyfinOnline) throw new Error('Jellyfin 暂时不可达');
            return { libraries: async () => jellyfinLibraries };
          },
        },
      },
      { provide: QBittorrentDownloadService, useValue: mockQbService },
      { provide: RedisService, useValue: mockRedisService },
      {
        provide: SessionService,
        useValue: {
          authenticate: async token => (token === adminToken ? { user: { username: 'admin' } } : null),
        },
      },
      { provide: APP_GUARD, useClass: AuthGuard },
      { provide: APP_FILTER, useClass: ApiExceptionFilter },
      { provide: APP_INTERCEPTOR, useClass: ApiResponseInterceptor },
    ],
  })(RulesTestModule);

  app = await NestFactory.create(RulesTestModule, new ApiHttpAdapter(), { logger: false });
  app.setGlobalPrefix('api');
  await app.listen(0, '127.0.0.1');
  baseUrl = `http://127.0.0.1:${app.getHttpServer().address().port}`;
});

after(async () => {
  if (app) await app.close();
});

async function apiRequest(path, method = 'GET', body = undefined, authenticated = true) {
  const headers = {};
  if (authenticated) headers.Cookie = adminCookie;
  if (method !== 'GET') headers['X-Media-Workflow-Request'] = '1';
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  const response = await fetch(baseUrl + path, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  assert.equal(response.status, 200);
  return response.json();
}

test('rule validation enforces library/resourceType pairing, single-select movie/av, mandatory feeds & qbCategory, and optional AV technical specs', () => {
  const baseRule = {
    name: '测试规则',
    enabled: true,
    jellyfinLibraryId: 'A1B2C3D4-E5F6-0718-293A-4B5C6D7E8F90',
    resourceTypes: ['series', 'variety'],
    feeds: [{ uid: 'feed-1', name: 'M-Team - TP' }, { uid: 'feed-1', name: '重复去重' }],
    qbCategory: 'tv',
    selectedOptions: { resolution: ['2160p'] },
    requiredKeywords: 'NF\n国语\nNF',
    blockedWords: ['水印', '  ', '水印'],
    minReleaseYear: 2020,
    varietyMode: 'auto',
    retentionDays: 45,
  };

  const parsed = parseRssDownloadRuleInput({
    ...baseRule,
    selectedOptions: { resolution: ['1080p', '2160p', '1080p'] },
  });
  assert.equal(parsed.jellyfinLibraryId, 'a1b2c3d4e5f60718293a4b5c6d7e8f90');
  assert.deepEqual(parsed.feeds, [{ uid: 'feed-1', name: 'M-Team - TP' }]);
  assert.deepEqual(parsed.selectedOptions.resolution, ['1080p', '2160p']);
  assert.deepEqual(
    parseRssDownloadRuleInput({ ...baseRule, selectedOptions: { resolution: ['2160p', '1080p'] } }).selectedOptions.resolution,
    ['2160p', '1080p'],
  );
  assert.deepEqual(parsed.requiredKeywords, ['NF', '国语']);
  assert.deepEqual(parsed.blockedWords, ['水印']);

  const validatedTv = validateRuleAgainstContext(parsed, 'series', dictionaryOptions);
  assert.equal(validatedTv.varietyMode, 'auto');

  // 剧集库禁止勾选电影或成人(AV)
  assert.throws(
    () => validateRuleAgainstContext({ ...parsed, resourceTypes: ['movie'] }, 'series', dictionaryOptions),
    /剧集库仅支持选择剧集或综艺/,
  );

  // 电影库禁止勾选剧集，且严禁同时混选 movie 与 av
  assert.throws(
    () => validateRuleAgainstContext({ ...parsed, resourceTypes: ['series'] }, 'movie', dictionaryOptions),
    /电影库仅支持选择电影或成人/,
  );
  assert.throws(
    () => validateRuleAgainstContext({ ...parsed, resourceTypes: ['movie', 'av'] }, 'movie', dictionaryOptions),
    /不支持同时混选电影与成人/,
  );

  // 常规电影/剧集规则必须至少勾选 1 个技术参数，而成人(AV)单选规则允许为空且自动忽略最低年份
  assert.throws(
    () => validateRuleAgainstContext({ ...parsed, resourceTypes: ['movie'], selectedOptions: {} }, 'movie', dictionaryOptions),
    /至少需要勾选 1 项媒体技术参数/,
  );
  const validatedAv = validateRuleAgainstContext(
    { ...parsed, resourceTypes: ['av'], selectedOptions: {}, minReleaseYear: 2024, varietyMode: 'ignore' },
    'movie',
    dictionaryOptions,
  );
  assert.deepEqual(validatedAv.selectedOptions, {});
  assert.equal(validatedAv.minReleaseYear, null);
  assert.equal(validatedAv.varietyMode, 'candidate');

  // 订阅源与 qbCategory 必填，禁止空数组或子目录反斜杠订阅
  assert.throws(() => parseRssDownloadRuleInput({ ...baseRule, feeds: [] }), /至少选择 1 个 RSS 订阅源/);
  assert.throws(() => parseRssDownloadRuleInput({ ...baseRule, feeds: [{ uid: 'u', name: 'dir\\sub' }] }), /根目录订阅/);
  assert.throws(() => parseRssDownloadRuleInput({ ...baseRule, qbCategory: '   ' }), /qBittorrent 保存分类/);
  assert.throws(() => parseRuleOrderInput({ ruleIds: [randomUUID(), 'not-a-uuid'] }), /无效的规则标识/);
});

test('GET /sources reads self-managed RSS feeds, qBittorrent categories, and Jellyfin libraries in parallel with independent fault tolerance', async () => {
  const healthyService = new RssDownloadPreferencesService(
    {},
    {},
    {
      listFeeds: async () => [
        { id: 'uid-mteam', uid: 'uid-mteam', name: 'M-Team - TP', enabled: true, maxArticles: 100, lastSyncedAt: null },
        { id: 'uid-paused', uid: 'uid-paused', name: '备用源', enabled: false, maxArticles: 100, lastSyncedAt: null },
      ],
    },
    {
      connect: async () => ({
        libraries: async () => jellyfinLibraries,
      }),
    },
    {
      connect: async () => ({
        categories: async () => ['tv', 'movies-4k', 'adult'],
      }),
    },
  );
  const healthy = await healthyService.sources();
  assert.deepEqual(healthy.feeds, [
    { uid: 'uid-mteam', name: 'M-Team - TP', enabled: true },
    { uid: 'uid-paused', name: '备用源', enabled: false },
  ]);
  assert.deepEqual(healthy.categories, ['tv', 'movies-4k', 'adult']);
  assert.deepEqual(healthy.libraries, [
    { id: tvLibId, name: '电视剧', mediaType: 'series' },
    { id: movieLibId, name: '4K 电影', mediaType: 'movie' },
    { id: avLibId, name: '私人电影', mediaType: 'movie' },
  ]);
  assert.equal(healthy.rssError, null);
  assert.equal(healthy.qbittorrentError, null);
  assert.equal(healthy.jellyfinError, null);

  // qBittorrent 离线时，本地自管 RSS 订阅源与 Jellyfin 媒体库依然正常返回
  const partialService = new RssDownloadPreferencesService(
    {},
    {},
    { listFeeds: async () => [{ id: 'uid-mteam', uid: 'uid-mteam', name: 'M-Team - TP', enabled: true, maxArticles: 100, lastSyncedAt: null }] },
    { connect: async () => ({ libraries: async () => [jellyfinLibraries[0]] }) },
    { connect: async () => { throw new Error('qBittorrent 连接超时'); } },
  );
  const partial = await partialService.sources();
  assert.deepEqual(partial.feeds, [{ uid: 'uid-mteam', name: 'M-Team - TP', enabled: true }]);
  assert.deepEqual(partial.categories, []);
  assert.equal(partial.rssError, null);
  assert.equal(partial.qbittorrentError, 'qBittorrent 连接超时');
  assert.equal(partial.libraries.length, 1);
  assert.equal(partial.jellyfinError, null);
});

test('rules CRUD, state toggle, priority reorder, offline library cache fallback, and revision bumping over HTTP API', async () => {
  rulesStore = [];
  jellyfinOnline = true;

  // 未登录返回 1401
  const unauth = await apiRequest('/api/rss/download/rules', 'GET', undefined, false);
  assert.equal(unauth.code, 1401);

  // 创建第 1 条规则：4K 电影
  const prevRev = downloadConfigState.revision;
  const movieRes = await apiRequest('/api/rss/download/rules', 'POST', {
    name: '4K 杜比电影收藏',
    enabled: true,
    jellyfinLibraryId: movieLibId,
    resourceTypes: ['movie'],
    feeds: [{ uid: 'uid-mteam', name: 'M-Team - TP' }],
    qbCategory: 'movies-4k',
    selectedOptions: { resolution: ['2160p'], videoCodec: ['hevc'], dynamicRange: ['dv'] },
    requiredKeywords: [],
    blockedWords: ['CAM'],
    minReleaseYear: null,
    retentionDays: 90,
  });
  assert.equal(movieRes.code, 200);
  assert.equal(movieRes.data.jellyfinLibraryName, '4K 电影');
  assert.equal(movieRes.data.jellyfinLibraryType, 'movie');
  assert.equal(movieRes.data.sortOrder, 10);
  assert.notEqual(downloadConfigState.revision, prevRev);

  // 创建第 2 条规则：剧集与综艺同库共用单 qbCategory
  const tvRes = await apiRequest('/api/rss/download/rules', 'POST', {
    name: '主力剧集与综艺追更',
    enabled: true,
    jellyfinLibraryId: tvLibId,
    resourceTypes: ['series', 'variety'],
    feeds: [{ uid: 'uid-mteam', name: 'M-Team - TP' }, { uid: 'uid-hdsky', name: 'HDSky' }],
    qbCategory: 'tv',
    selectedOptions: { resolution: ['2160p', '1080p'] },
    requiredKeywords: [],
    blockedWords: [],
    minReleaseYear: 1995,
    varietyMode: 'candidate',
    retentionDays: 60,
  });
  assert.equal(tvRes.code, 200);
  assert.equal(tvRes.data.sortOrder, 20);
  assert.equal(tvRes.data.jellyfinLibraryType, 'series');

  // 创建第 3 条规则：成人(AV)（免技术参数 + 必含关键词 中字）
  const avRes = await apiRequest('/api/rss/download/rules', 'POST', {
    name: 'M-Team 中字成人规则',
    enabled: true,
    jellyfinLibraryId: avLibId,
    resourceTypes: ['av'],
    feeds: [{ uid: 'uid-mteam', name: 'M-Team - TP' }],
    qbCategory: 'adult',
    selectedOptions: {},
    requiredKeywords: ['中字', '中文字幕'],
    blockedWords: ['有碼'],
    retentionDays: 30,
  });
  assert.equal(avRes.code, 200);
  assert.equal(avRes.data.sortOrder, 30);
  assert.deepEqual(avRes.data.selectedOptions, {});
  assert.deepEqual(avRes.data.requiredKeywords, ['中字', '中文字幕']);

  // 电影库混选 movie + av 返回 1400
  const mixedReject = await apiRequest('/api/rss/download/rules', 'POST', {
    name: '非法混选规则',
    enabled: true,
    jellyfinLibraryId: movieLibId,
    resourceTypes: ['movie', 'av'],
    feeds: [{ uid: 'uid-mteam', name: 'M-Team - TP' }],
    qbCategory: 'movies',
    selectedOptions: { resolution: ['1080p'] },
  });
  assert.equal(mixedReject.code, 1400);
  assert.match(mixedReject.message, /不支持同时混选/);

  // 重名规则返回 1409
  const dupName = await apiRequest('/api/rss/download/rules', 'POST', {
    name: '4K 杜比电影收藏',
    enabled: false,
    jellyfinLibraryId: movieLibId,
    resourceTypes: ['movie'],
    feeds: [{ uid: 'uid-mteam', name: 'M-Team - TP' }],
    qbCategory: 'movies-4k',
    selectedOptions: { resolution: ['2160p'] },
  });
  assert.equal(dupName.code, 1409);

  // Jellyfin 临时离线时，未修改 jellyfinLibraryId 的既有规则仍可正常编辑关键词与保留天数
  jellyfinOnline = false;
  const offlineEdit = await apiRequest(`/api/rss/download/rules/${avRes.data.id}`, 'PUT', {
    name: 'M-Team 中字成人规则',
    enabled: true,
    jellyfinLibraryId: avLibId,
    resourceTypes: ['av'],
    feeds: [{ uid: 'uid-mteam', name: 'M-Team - TP' }],
    qbCategory: 'adult',
    selectedOptions: {},
    requiredKeywords: ['中字'],
    blockedWords: [],
    retentionDays: 15,
  });
  assert.equal(offlineEdit.code, 200);
  assert.equal(offlineEdit.data.retentionDays, 15);
  assert.equal(offlineEdit.data.jellyfinLibraryName, '私人电影');
  jellyfinOnline = true;

  // 快速启停单条规则
  const toggled = await apiRequest(`/api/rss/download/rules/${movieRes.data.id}/state`, 'PATCH', { enabled: false });
  assert.equal(toggled.code, 200);
  assert.equal(toggled.data.enabled, false);

  // 批量重排优先级：漏传 ID 返回 1409，完整顺序更新后列表按新优先级返回
  const partialOrder = await apiRequest('/api/rss/download/rules/order', 'PUT', {
    ruleIds: [tvRes.data.id, movieRes.data.id],
  });
  assert.equal(partialOrder.code, 1409);

  const reordered = await apiRequest('/api/rss/download/rules/order', 'PUT', {
    ruleIds: [tvRes.data.id, avRes.data.id, movieRes.data.id],
  });
  assert.equal(reordered.code, 200);
  assert.deepEqual(reordered.data.items.map(item => [item.id, item.sortOrder]), [
    [tvRes.data.id, 10],
    [avRes.data.id, 20],
    [movieRes.data.id, 30],
  ]);

  const listed = await apiRequest('/api/rss/download/rules');
  assert.equal(listed.code, 200);
  assert.deepEqual(listed.data.items.map(item => item.id), [tvRes.data.id, avRes.data.id, movieRes.data.id]);

  // 删除规则并核对不存在时返回 1404
  const removed = await apiRequest(`/api/rss/download/rules/${movieRes.data.id}`, 'DELETE');
  assert.equal(removed.code, 200);
  const removeAgain = await apiRequest(`/api/rss/download/rules/${movieRes.data.id}`, 'DELETE');
  assert.equal(removeAgain.code, 1404);
});

test('v1.10 rule reference protection, Auto TMM category relocation, consecutive edit snapshot preservation, and media recognition scheduled cleanup', async () => {
  rulesStore = [];
  mediaStore = [];
  downloadStore = [];
  qbActions = [];
  qbTorrents = [];
  relocationRedis.clear();
  jellyfinOnline = true;
  qbOnline = true;

  const tvRes = await apiRequest('/api/rss/download/rules', 'POST', {
    name: '剧集分类迁移测试规则',
    enabled: true,
    jellyfinLibraryId: tvLibId,
    resourceTypes: ['series'],
    feeds: [{ uid: 'uid-mteam', name: 'M-Team - TP' }],
    qbCategory: 'tv',
    selectedOptions: { resolution: ['2160p'] },
    retentionDays: 60,
  });
  assert.equal(tvRes.code, 200);
  const ruleId = tvRes.data.id;

  // 关联 1 部已完成剧集与 1 部在途下载剧集
  const completedHash = '1'.repeat(40);
  const downloadingHash = '2'.repeat(40);
  mediaStore.push({ id: 'm-1', ruleId, type: 'series', name: 'Wonderland', nameZh: '明日乐园' });
  downloadStore.push(
    { id: 'd-1', mediaId: 'm-1', type: 'episode', source: 'rss', status: 'completed', rssName: 'M-Team - TP', torrentFiles: [0], torrentHash: completedHash },
    { id: 'd-2', mediaId: 'm-1', type: 'episode', source: 'manual', status: 'downloading', rssName: null, torrentFiles: [0], torrentHash: downloadingHash },
  );
  qbTorrents.push(
    {
      hash: completedHash,
      category: 'tv',
      tags: ['M-Team - TP'],
      state: 'stalledUP',
      progress: 1,
      autoTmm: false,
      savePath: '/media/tv',
      contentPath: '/media/tv/明日乐园 (2026).Mixed',
    },
    {
      hash: downloadingHash,
      category: 'tv',
      tags: [],
      state: 'downloading',
      progress: 0.5,
      autoTmm: false,
      savePath: '/media/tv',
      contentPath: '/media/tv/明日乐园 (2026).Mixed',
    },
  );

  // 1. 仍有 rss_media 引用时，禁止直接删除规则（返回 1409），也禁止跨资源大类切换为 movie/av（返回 1409）
  const blockedDelete = await apiRequest(`/api/rss/download/rules/${ruleId}`, 'DELETE');
  assert.equal(blockedDelete.code, 1409);
  assert.match(blockedDelete.message, /关联 1 部媒体记录/);

  const blockedCrossFamily = await apiRequest(`/api/rss/download/rules/${ruleId}`, 'PUT', {
    name: '剧集分类迁移测试规则',
    enabled: true,
    jellyfinLibraryId: movieLibId,
    resourceTypes: ['movie'],
    feeds: [{ uid: 'uid-mteam', name: 'M-Team - TP' }],
    qbCategory: 'movies',
    selectedOptions: { resolution: ['2160p'] },
  });
  assert.equal(blockedCrossFamily.code, 1409);
  assert.match(blockedCrossFamily.message, /跨资源类型切换/);

  // 2. 修改 qbCategory: tv -> tv-archive，同步校验分类、为两颗种子开启 Auto TMM 并改分类，仅对已完成种子记入旧路径快照
  const move1 = await apiRequest(`/api/rss/download/rules/${ruleId}`, 'PUT', {
    name: '剧集分类迁移测试规则',
    enabled: true,
    jellyfinLibraryId: tvLibId,
    resourceTypes: ['series'],
    feeds: [{ uid: 'uid-mteam', name: 'M-Team - TP' }],
    qbCategory: 'tv-archive',
    selectedOptions: { resolution: ['2160p'] },
  });
  assert.equal(move1.code, 200);
  assert.equal(qbActions.length, 2);
  assert.deepEqual(qbActions[0], { action: 'setAutoManagement', hashes: [completedHash, downloadingHash], enable: true });
  assert.deepEqual(qbActions[1], { action: 'setCategory', hashes: [completedHash, downloadingHash], category: 'tv-archive' });
  assert.equal(relocationRedis.size, 1);
  assert.equal(JSON.parse(relocationRedis.get(completedHash)).oldContentPath, '/media/tv/明日乐园 (2026).Mixed');

  // 模拟中间态路径短暂变为 /media/tv-archive/...，在媒体识别尚未收尾前再次改分类 tv-archive -> tv-final：保留最早原始旧路径 /media/tv/...！
  qbTorrents[0].savePath = '/media/tv-archive';
  qbTorrents[0].contentPath = '/media/tv-archive/明日乐园 (2026).Mixed';
  const move2 = await apiRequest(`/api/rss/download/rules/${ruleId}`, 'PUT', {
    name: '剧集分类迁移测试规则',
    enabled: true,
    jellyfinLibraryId: tvLibId,
    resourceTypes: ['series'],
    feeds: [{ uid: 'uid-mteam', name: 'M-Team - TP' }],
    qbCategory: 'tv-final',
    selectedOptions: { resolution: ['2160p'] },
  });
  assert.equal(move2.code, 200);
  const preservedSnapshot = JSON.parse(relocationRedis.get(completedHash));
  assert.equal(preservedSnapshot.oldSavePath, '/media/tv');
  assert.equal(preservedSnapshot.oldContentPath, '/media/tv/明日乐园 (2026).Mixed');

  // 3. 接入媒体识别定时检查收尾：当种子仍处于 state === 'moving' 时，绝不误删 Jellyfin 旧条目
  const deletedJellyfinIds = [];
  const refreshedLibraries = [];
  const recognitionRecords = [{ jellyfinItemId: 'jf-old-wonderland', status: 'recognized', message: null }];
  const jfClient = {
    libraries: async () => jellyfinLibraries,
    listSeries: async () => [
      { id: 'jf-old-wonderland', name: '明日乐园', path: '/media/tv/明日乐园 (2026).Mixed' },
      { id: 'jf-unrelated', name: '其他剧集', path: '/media/tv/其他剧集 (2026).Mixed' },
    ],
    deleteItem: async id => { deletedJellyfinIds.push(id); },
    refreshLibrary: async libId => { refreshedLibraries.push(libId); },
    page: async () => [],
    episodePage: async () => [],
  };
  const recognitionService = new MediaRecognitionService(
    { connect: async () => jfClient },
    {
      getRepository: async entity => {
        if (entity === MediaRecognitionRecord) {
          return {
            find: async () => [],
            findBy: async () => [],
            update: async ({ jellyfinItemId }, patch) => {
              const target = recognitionRecords.find(r => r.jellyfinItemId === jellyfinItemId);
              if (target) Object.assign(target, patch);
              return { affected: target ? 1 : 0 };
            },
          };
        }
        throw new Error('unexpected repo');
      },
    },
    {
      ...mockRedisService,
      get: async () => null,
      set: async () => 'OK',
      getMany: async () => [null, null],
      evaluate: async (script, keys, args) => {
        if (keys?.[0] === categoryRelocationsKey) return mockRedisService.evaluate(script, keys, args);
        return 1;
      },
    },
    { get: async () => ({ refreshWaitSeconds: 0, scheduledCheckEnabled: true, scheduledCheckIntervalMinutes: 60 }) },
    {},
    undefined,
    mockQbService,
  );
  const scheduleService = new MediaRecognitionScheduleService(
    { withAdvisoryLock: async (_k, work) => work() },
    { connect: async () => jfClient },
    recognitionService,
  );

  // 种子仍在 moving 中：保持 Redis 快照不动，不删 Jellyfin
  const whileMoving = await scheduleService.runScheduledWithSummary({ force: true });
  assert.equal(whileMoving.status, 'succeeded');
  assert.deepEqual(deletedJellyfinIds, []);
  assert.equal(relocationRedis.has(completedHash), true);

  // 模拟两颗共享 .Mixed 目录的种子均已完成搬迁至 /media/tv-final
  qbTorrents[0].state = 'stalledUP';
  qbTorrents[0].savePath = '/media/tv-final';
  qbTorrents[0].contentPath = '/media/tv-final/明日乐园 (2026).Mixed';
  qbTorrents[1].state = 'downloading';
  qbTorrents[1].savePath = '/media/tv-final';
  qbTorrents[1].contentPath = '/media/tv-final/明日乐园 (2026).Mixed';

  const afterMoved = await scheduleService.runScheduledWithSummary({ force: true });
  assert.equal(afterMoved.status, 'succeeded');
  assert.match(afterMoved.summary, /清理迁移旧条目 1/);
  assert.deepEqual(deletedJellyfinIds, ['jf-old-wonderland']);
  assert.equal(recognitionRecords[0].status, 'removed');
  assert.ok(refreshedLibraries.includes(tvLibId));
  assert.equal(relocationRedis.has(completedHash), false);

  // 清空关联媒体后，规则可被正常删除
  mediaStore = [];
  const cleanDelete = await apiRequest(`/api/rss/download/rules/${ruleId}`, 'DELETE');
  assert.equal(cleanDelete.code, 200);
});
