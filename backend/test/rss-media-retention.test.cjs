const assert = require('node:assert/strict');
const { createServer } = require('node:http');
const { test } = require('node:test');
const { ServiceUnavailableException } = require('@nestjs/common');
const { jellyfinAuthHeader, JellyfinClient } = require('../src/service/jellyfin.service.ts');
const { RssMediaRetentionService } = require('../src/service/rss-media-retention.service.ts');
const { baseChineseName, extractPathSeasons, extractPathYears, jellyfinSearchTerms, pathMatchesMediaName, pathMatchesMediaYear, relativeSeriesLibraryPath, sameSeasonSet } = require('../src/util/jellyfin-media-match.ts');
const { nextDailyCheckTime, parseRetentionCheckTime, parseRssDownloadPreferences } = require('../src/util/rss-download-match.ts');

const now = new Date('2026-12-16T03:00:00+08:00');
const endedOld = new Date('2026-10-01T00:00:00.000Z');
const endedRecent = new Date('2026-12-01T00:00:00.000Z');

function createHarness({
  settings = { retentionCleanupEnabled: true, retentionDays: 60, retentionCheckTime: '03:00' },
  mediaList = [],
  recordsList = [],
  torrents = [],
  filesByHash = new Map(),
  libraries = [{ id: 'lib-tv', name: '剧集', mediaType: 'series', locations: ['/media/tv'] }],
  jellyfinSeriesByTerm = new Map(),
  jellyfinSeriesByLibrary = new Map(),
  jellyfinSeasonsBySeries = new Map(),
  jellyfinMoviesByTerm = new Map(),
  jellyfinMoviesByLibrary = new Map(),
  qbOffline = false,
  jellyfinState = 'ok',
} = {}) {
  const media = new Map(mediaList.map(item => [item.id, { ...item }]));
  const records = recordsList.map(item => ({ ...item }));
  let remoteTorrents = torrents.map(item => ({ ...item, tags: [...item.tags] }));
  const deletedHashes = [];
  const deletedJellyfinIds = [];
  const refreshedLibraries = [];
  const searchTerms = [];
  const listedLibraries = [];
  const recognitionUpdates = [];
  const discardedIds = [];
  const clearedReplacements = [];

  const matchesCriteria = (row, criteria) => Object.entries(criteria).every(([key, value]) => {
    if (value && typeof value === 'object' && '_type' in value && value._type === 'lessThanOrEqual') {
      return row[key] instanceof Date && row[key].getTime() <= value._value.getTime();
    }
    return row[key] === value;
  });

  const mediaRepo = {
    find: async ({ where } = {}) => [...media.values()].filter(row => !where || matchesCriteria(row, where)),
    findOneBy: async ({ id }) => media.get(id) ?? null,
    update: async ({ id }, patch) => {
      const target = media.get(id);
      if (target) Object.assign(target, patch);
      return { affected: target ? 1 : 0 };
    },
    delete: async ({ id }) => {
      const existed = media.delete(id);
      return { affected: existed ? 1 : 0 };
    },
  };

  const recordRepo = {
    find: async ({ where } = {}) => records.filter(row => !where || matchesCriteria(row, where)),
    findOne: async ({ where } = {}) => records
      .filter(row => !where || matchesCriteria(row, where))
      .sort((a, b) => (a.createdAt?.getTime() ?? 0) - (b.createdAt?.getTime() ?? 0))[0] ?? null,
    countBy: async criteria => records.filter(row => matchesCriteria(row, criteria)).length,
    update: async ({ id }, patch) => {
      const target = records.find(row => row.id === id);
      if (target) Object.assign(target, patch);
    },
    delete: async ({ id }) => {
      const index = records.findIndex(row => row.id === id);
      if (index >= 0) records.splice(index, 1);
    },
  };

  const recognitionRepo = {
    update: async (criteria, patch) => {
      recognitionUpdates.push({ criteria, patch });
    },
  };

  const getRepository = entity => {
    if (entity.name === 'RssMedia') return mediaRepo;
    if (entity.name === 'RssMediaRecord') return recordRepo;
    if (entity.name === 'MediaRecognitionRecord') return recognitionRepo;
    if (entity.name === 'SystemConfig') return { findOne: async () => ({ value: settings }) };
    throw new Error('Unexpected repository: ' + entity.name);
  };

  const database = {
    withAdvisoryLock: async (_lock, work) => work(),
    getRepository: async entity => getRepository(entity),
    transaction: async work => work({ getRepository }),
  };

  const qbClient = {
    torrents: async (filter = {}) => {
      if (filter.hashes) {
        const wanted = new Set(filter.hashes.split('|'));
        return remoteTorrents.filter(item => wanted.has(item.hash)).map(item => ({ ...item, tags: [...item.tags] }));
      }
      if (filter.tag) {
        return remoteTorrents.filter(item => item.tags.includes(filter.tag)).map(item => ({ ...item, tags: [...item.tags] }));
      }
      return remoteTorrents.map(item => ({ ...item, tags: [...item.tags] }));
    },
    files: async hash => filesByHash.get(hash) ?? [],
    deleteTorrentWithFiles: async hash => {
      deletedHashes.push(hash);
      remoteTorrents = remoteTorrents.filter(item => item.hash !== hash);
    },
  };

  const jellyfinClient = {
    libraries: async () => libraries,
    searchSeries: async term => {
      searchTerms.push(term);
      return jellyfinSeriesByTerm.get(term) ?? [];
    },
    listSeries: async libraryId => {
      listedLibraries.push(libraryId);
      if (jellyfinState === 'list_error') throw new Error('list series timeout');
      return jellyfinSeriesByLibrary.get(libraryId) ?? [];
    },
    searchMovies: async term => {
      searchTerms.push(term);
      return jellyfinMoviesByTerm.get(term) ?? [];
    },
    listMovies: async libraryId => {
      listedLibraries.push(libraryId);
      if (jellyfinState === 'list_error') throw new Error('list movies timeout');
      return jellyfinMoviesByLibrary.get(libraryId) ?? [];
    },
    seriesSeasons: async seriesId => jellyfinSeasonsBySeries.get(seriesId) ?? [],
    deleteItem: async itemId => {
      if (jellyfinState === 'delete_error') throw new Error('delete forbidden');
      deletedJellyfinIds.push(itemId);
    },
    refreshLibrary: async id => {
      if (jellyfinState === 'refresh_error') throw new Error('jellyfin timeout');
      refreshedLibraries.push(id);
    },
  };

  const service = new RssMediaRetentionService(
    database,
    { get: async () => settings },
    { snapshot: async () => ({ settings, options: [] }) },
    { connect: async () => { if (qbOffline) throw new Error('qb offline'); return qbClient; } },
    { connect: async () => {
      if (jellyfinState === 'unconfigured') throw new ServiceUnavailableException('请先配置 Jellyfin 服务地址和 API Key');
      if (jellyfinState === 'connect_error') throw new ServiceUnavailableException('无法读取 Jellyfin');
      return jellyfinClient;
    } },
    { delete: async id => { clearedReplacements.push(id); } },
    { queue: { discard: async id => { discardedIds.push(id); } } },
  );

  return {
    service, media, records, deletedHashes, deletedJellyfinIds, refreshedLibraries, searchTerms, listedLibraries, recognitionUpdates, discardedIds, clearedReplacements,
    setRemoteTorrents: list => { remoteTorrents = list; },
  };
}

test('daily retention check time validates HH:mm and computes next Asia/Shanghai slot accurately', () => {
  assert.equal(parseRetentionCheckTime(undefined), '03:00');
  assert.equal(parseRetentionCheckTime('04:30'), '04:30');
  assert.throws(() => parseRetentionCheckTime('24:00'), /HH:mm/);
  assert.throws(() => parseRetentionCheckTime('3:00'), /HH:mm/);
  assert.equal(parseRssDownloadPreferences({
    enabled: false, scanIntervalMinutes: 15, queueAddIntervalSeconds: 10,
    episodeCategory: null, seasonCategory: null, selected: {}, blockedWords: '',
    retentionCleanupEnabled: true, retentionDays: 60, retentionCheckTime: '02:15',
  }).settings.retentionCheckTime, '02:15');

  const before = nextDailyCheckTime(new Date('2026-12-16T02:30:00+08:00'), '03:00');
  assert.equal(before.toISOString(), new Date('2026-12-16T03:00:00+08:00').toISOString());
  const exact = nextDailyCheckTime(new Date('2026-12-16T03:00:00+08:00'), '03:00');
  assert.equal(exact.toISOString(), new Date('2026-12-17T03:00:00+08:00').toISOString());
});

test('jellyfin path matching extracts exact single/multi seasons and enforces library boundaries', () => {
  const libs = [{ id: 'lib-tv', name: '剧集', mediaType: 'series', locations: ['/media/tv'] }];
  assert.equal(relativeSeriesLibraryPath(libs, '/media/tv'), null);
  assert.deepEqual(relativeSeriesLibraryPath(libs, '/media/tv/贵妃生存法则.S01-S02.2023'), {
    library: libs[0], relativePath: '贵妃生存法则.S01-S02.2023',
  });
  assert.equal(pathMatchesMediaName('North.Shore.S01.2026', 'North Shore', null), true);
  assert.equal(pathMatchesMediaName('Northshorex.S01.2026', 'North Shore', null), false);
  assert.equal(pathMatchesMediaName('花落花开.Hua.Luo.S01.1995', null, '花落花开'), true);
  assert.equal(pathMatchesMediaYear('花落花开.S01.1995.2160p', 1995), true);
  assert.equal(pathMatchesMediaYear('花落花开.S01.19950.2160p', 1995), false);
  assert.deepEqual(extractPathSeasons('花落花开.S01.1995'), ['01']);
  assert.deepEqual(extractPathSeasons('贵妃生存法则.S01-S02.2023'), ['01', '02']);
  assert.deepEqual(extractPathSeasons('某剧.全3季.2024'), ['01', '02', '03']);
  assert.deepEqual(extractPathSeasons('某剧 (2025)'), []);
  assert.equal(sameSeasonSet(extractPathSeasons('贵妃生存法则.S01-S02.2023'), ['01']), false);
  assert.equal(sameSeasonSet(extractPathSeasons('贵妃生存法则.S01-S02.2023'), ['01', '02']), true);
  assert.equal(baseChineseName('模范出租车2'), '模范出租车');
  assert.equal(baseChineseName('飞常日志2'), '飞常日志');
  assert.equal(baseChineseName('哈哈哈哈哈 特别篇'), '哈哈哈哈哈');
  assert.equal(baseChineseName('花儿与少年2026'), '花儿与少年');
  assert.equal(baseChineseName('碰撞搜查线2：愤怒之路'), '碰撞搜查线');
  assert.equal(baseChineseName('花落花开'), null);
  assert.deepEqual(jellyfinSearchTerms('The Airport Diary II', '飞常日志2'), ['飞常日志2', '飞常日志', 'The Airport Diary II']);
  assert.equal(pathMatchesMediaName('飞常日志.The.Airport.Diary.S02.2026.1080p', 'The Airport Diary II', '飞常日志2'), true);
  assert.equal(
    pathMatchesMediaName("修学旅行时被分进了合不来的组.School.Trip.Joined.a.Group.I'm.Not.Close.To.S02.2026", "School Trip: Joined a Group I'm Not Close To", '修学旅行被分到了不熟的组'),
    true,
  );
  assert.deepEqual(extractPathYears('Good.Partner.S02.2024.1080p.WEB-DL-HHWEB'), [2024]);
  assert.deepEqual(extractPathYears('花儿与少年2026.Divas.Hit.the.Road.S08.2014.1080p-HDSWEB'), [2014]);
  assert.deepEqual(extractPathYears('Crash.S02.2160p.WEB-DL'), []);
});

test('expired cleanup ignores qBittorrent completion state, deletes present tasks, searches Jellyfin (zh then en), and deletes matched series', async () => {
  const disabled = createHarness({ settings: { retentionCleanupEnabled: false, retentionDays: 60 } });
  assert.equal(await disabled.service.runExpiredCleanupOnce(now), false);

  const seasonHash = '2'.repeat(40);
  const h = createHarness({
    mediaList: [
      { id: 'due-en', name: 'Due Show', nameZh: '到期剧', releaseYear: 2024, seasonNumber: '01', isEnded: true, endedAt: endedOld, status: 'active', statusUpdatedAt: null, cleanupNote: null },
      { id: 'due-multi-no-qb', name: null, nameZh: '贵妃生存法则', releaseYear: 2023, seasonNumber: '01,02', isEnded: true, endedAt: endedOld, status: 'active', statusUpdatedAt: null, cleanupNote: null },
      { id: 'kept', name: 'Kept Show', nameZh: null, releaseYear: 2024, seasonNumber: '01', isEnded: true, endedAt: endedOld, status: 'keep_forever', statusUpdatedAt: endedOld, cleanupNote: null },
      { id: 'recent', name: 'Recent Show', nameZh: null, releaseYear: 2026, seasonNumber: '01', isEnded: true, endedAt: endedRecent, status: 'active', statusUpdatedAt: null, cleanupNote: null },
    ],
    recordsList: [
      // 即使处于 downloading 状态（非 completed），满保留天数后仍直接清理。
      { id: 'r-se', mediaId: 'due-en', type: 'season', source: 'rss', rssName: 'FeedA', status: 'downloading', torrentHash: seasonHash, createdAt: endedOld },
    ],
    torrents: [
      { hash: seasonHash, tags: ['FeedA'], state: 'downloading', progress: 0.4, savePath: '/media/tv', contentPath: '/media/tv/Due.Show.S01.2024' },
    ],
    filesByHash: new Map([
      [seasonHash, [{ index: 0, name: 'Due.Show.S01.2024/E01.mkv', priority: 1, progress: 0.4 }]],
    ]),
    jellyfinSeriesByTerm: new Map([
      ['到期剧', []],
      ['Due Show', [{ id: 'jf-due-1', name: 'Due Show', path: '/media/tv/Due.Show.S01.2024' }]],
      ['贵妃生存法则', [{ id: 'jf-multi-1', name: '贵妃生存法则', path: '/media/tv/贵妃生存法则.S01-S02.2023' }]],
    ]),
  });

  assert.equal(await h.service.runExpiredCleanupOnce(now), true);
  assert.deepEqual(h.deletedHashes, [seasonHash]);
  assert.deepEqual(h.searchTerms, ['到期剧', 'Due Show', '贵妃生存法则']);
  assert.deepEqual(h.deletedJellyfinIds, ['jf-due-1', 'jf-multi-1']);
  assert.deepEqual(h.recognitionUpdates.map(u => u.criteria.jellyfinItemId), ['jf-due-1', 'jf-multi-1']);
  assert.equal(h.media.get('due-en').status, 'cleaned');
  assert.equal(h.media.get('due-en').isEnded, true);
  assert.equal(h.media.get('due-en').cleanupNote, null);
  assert.equal(h.media.get('due-multi-no-qb').status, 'cleaned');
  assert.equal(h.media.get('due-multi-no-qb').cleanupNote, null);
  assert.equal(h.media.get('kept').status, 'keep_forever');
  assert.equal(h.media.get('recent').status, 'active');
});

test('single-season cleanup never deletes an S01-S02 directory, and shared multi-season folders delete only target season', async () => {
  // 场景 1：单季 01 不应误删 S01-S02 目录，自动降级刷新
  const multiDirGuard = createHarness({
    mediaList: [{ id: 'm-s1', name: null, nameZh: '贵妃生存法则', releaseYear: 2023, seasonNumber: '01', isEnded: true, endedAt: endedOld, status: 'active', statusUpdatedAt: null, cleanupNote: null }],
    jellyfinSeriesByTerm: new Map([
      ['贵妃生存法则', [{ id: 'jf-multi', name: '贵妃生存法则', path: '/media/tv/贵妃生存法则.S01-S02.2023' }]],
    ]),
  });
  await multiDirGuard.service.runExpiredCleanupOnce(now);
  assert.deepEqual(multiDirGuard.deletedJellyfinIds, []);
  assert.equal(multiDirGuard.media.get('m-s1').status, 'cleaned');
  assert.match(multiDirGuard.media.get('m-s1').cleanupNote, /未在 Jellyfin 匹配/);

  // 场景 2：合目录 /media/tv/某剧 (2025) 下有 Season 01 + Season 02，清理 01 仅删 Season 01
  const sharedFolder = createHarness({
    mediaList: [{ id: 'm-shared', name: null, nameZh: '某剧', releaseYear: 2025, seasonNumber: '01', isEnded: true, endedAt: endedOld, status: 'active', statusUpdatedAt: null, cleanupNote: null }],
    jellyfinSeriesByTerm: new Map([
      ['某剧', [{ id: 'jf-series', name: '某剧', path: '/media/tv/某剧 (2025)' }]],
    ]),
    jellyfinSeasonsBySeries: new Map([
      ['jf-series', [
        { id: 'jf-s1', seasonNumber: 1, path: '/media/tv/某剧 (2025)/Season 01' },
        { id: 'jf-s2', seasonNumber: 2, path: '/media/tv/某剧 (2025)/Season 02' },
      ]],
    ]),
  });
  await sharedFolder.service.runExpiredCleanupOnce(now);
  assert.deepEqual(sharedFolder.deletedJellyfinIds, ['jf-s1']);
  assert.deepEqual(sharedFolder.refreshedLibraries, ['lib-tv']);
  assert.deepEqual(sharedFolder.recognitionUpdates, []);
  assert.equal(sharedFolder.media.get('m-shared').cleanupNote, null);
});

test('falls back to library refresh on missing year, ambiguous Jellyfin matches, or delete failure without rolling back cleanup', async () => {
  const hash = '7'.repeat(40);
  const jfFail = createHarness({
    mediaList: [{ id: 'jf', name: 'JF Fail', nameZh: null, releaseYear: 2024, seasonNumber: '01', isEnded: true, endedAt: endedOld, status: 'active', statusUpdatedAt: null, cleanupNote: null }],
    recordsList: [{ id: 'r-jf', mediaId: 'jf', type: 'season', source: 'rss', rssName: 'FeedA', status: 'completed', torrentHash: hash, createdAt: endedOld }],
    torrents: [{ hash, tags: ['FeedA'], state: 'stalledUP', progress: 1, savePath: '/media/tv', contentPath: '/media/tv/JF.Fail.S01.2024' }],
    filesByHash: new Map([[hash, [{ index: 0, name: 'JF.Fail.S01.2024/E01.mkv', priority: 1, progress: 1 }]]]),
    jellyfinSeriesByTerm: new Map([
      ['JF Fail', [{ id: 'jf-id', name: 'JF Fail', path: '/media/tv/JF.Fail.S01.2024' }]],
    ]),
    jellyfinState: 'delete_error',
  });
  await jfFail.service.runExpiredCleanupOnce(now);
  assert.deepEqual(jfFail.deletedHashes, [hash]);
  assert.deepEqual(jfFail.refreshedLibraries, ['lib-tv']);
  assert.equal(jfFail.media.get('jf').status, 'cleaned');
  assert.match(jfFail.media.get('jf').cleanupNote, /Jellyfin 媒体删除失败.*已降级刷新/);

  const unconfigured = createHarness({
    mediaList: [{ id: 'gone', name: 'Manual Gone', nameZh: null, releaseYear: 2024, seasonNumber: '01', isEnded: true, endedAt: endedOld, status: 'active', statusUpdatedAt: null, cleanupNote: null }],
    jellyfinState: 'unconfigured',
  });
  await unconfigured.service.runExpiredCleanupOnce(now);
  assert.equal(unconfigured.media.get('gone').status, 'cleaned');
  assert.equal(unconfigured.media.get('gone').cleanupNote, null);
});

test('expired cleanup deletes all exact multi-directory/multi-release Jellyfin matches and supports base Chinese fallback search', async () => {
  const h = createHarness({
    libraries: [{ id: 'lib-tv', name: 'series', mediaType: 'series', locations: ['/media/episodes', '/media/series'] }],
    mediaList: [
      { id: 'multi-ver', name: 'Still a Family', nameZh: '多喜一家人', releaseYear: 2026, seasonNumber: '01', isEnded: true, endedAt: endedOld, status: 'active', statusUpdatedAt: null, cleanupNote: null },
      { id: 'suffix-zh', name: 'The Airport Diary II', nameZh: '飞常日志2', releaseYear: 2026, seasonNumber: '02', isEnded: true, endedAt: endedOld, status: 'active', statusUpdatedAt: null, cleanupNote: null },
    ],
    jellyfinSeriesByTerm: new Map([
      ['多喜一家人', [
        { id: 'jf-ep-1', name: '多喜一家人', path: '/media/episodes/Still.a.Family.S01.2026.2160p-HHWEB' },
        { id: 'jf-se-1', name: '多喜一家人', path: '/media/series/多喜一家人.Still.a.Family.S01.2026.2160p-HDSWEB' },
        { id: 'jf-other-season', name: '多喜一家人', path: '/media/series/多喜一家人.Still.a.Family.S02.2026.2160p-HDSWEB' },
      ]],
      ['飞常日志2', []],
      ['飞常日志', [
        { id: 'jf-airport-s2', name: '飞常日志', path: '/media/series/飞常日志.The.Airport.Diary.S02.2026.1080p-HDSWEB' },
      ]],
    ]),
  });

  await h.service.runExpiredCleanupOnce(now);
  assert.deepEqual(h.searchTerms, ['多喜一家人', '飞常日志2', '飞常日志']);
  assert.deepEqual(h.deletedJellyfinIds, ['jf-ep-1', 'jf-se-1', 'jf-airport-s2']);
  assert.deepEqual(h.recognitionUpdates.map(u => u.criteria.jellyfinItemId), ['jf-ep-1', 'jf-se-1', 'jf-airport-s2']);
  assert.equal(h.media.get('multi-ver').cleanupNote, null);
  assert.equal(h.media.get('suffix-zh').cleanupNote, null);
});

test('later-season Jellyfin cleanup prefers strict year, relaxes Branch A on mismatch, and blocks cross-era ambiguity', async () => {
  const libs = [{ id: 'lib-tv', name: 'series', mediaType: 'series', locations: ['/media/episodes', '/media/series'] }];

  // 场景 1：严格年份优先（同时存在 2024 和 2026 的 S02 时，仅删除严格匹配的 2026）
  const strictFirst = createHarness({
    libraries: libs,
    mediaList: [{ id: 'm-strict', name: 'Crash', nameZh: null, releaseYear: 2026, seasonNumber: '02', isEnded: true, endedAt: endedOld, status: 'active', statusUpdatedAt: null, cleanupNote: null }],
    jellyfinSeriesByTerm: new Map([
      ['Crash', [
        { id: 'jf-old', name: 'Crash', path: '/media/series/Crash.S02.2008.1080p-OLD' },
        { id: 'jf-new', name: 'Crash', path: '/media/series/Crash.S02.2026.1080p-HDSWEB' },
      ]],
    ]),
  });
  await strictFirst.service.runExpiredCleanupOnce(now);
  assert.deepEqual(strictFirst.deletedJellyfinIds, ['jf-new']);
  assert.equal(strictFirst.media.get('m-strict').cleanupNote, null);

  // 场景 2：好搭档2（2026, S02）严格年份 0 命中时，放宽年份命中多条同年份（2024）S02 目录并全部删除
  const relaxedSameYear = createHarness({
    libraries: libs,
    mediaList: [{ id: 'm-gp', name: 'Good Partner', nameZh: '好搭档2', releaseYear: 2026, seasonNumber: '02', isEnded: true, endedAt: endedOld, status: 'active', statusUpdatedAt: null, cleanupNote: null }],
    jellyfinSeriesByTerm: new Map([
      ['好搭档2', []],
      ['好搭档', [
        { id: 'jf-gp-ep', name: '好搭档', path: '/media/episodes/Good.Partner.S02.2024.1080p-HHWEB' },
        { id: 'jf-gp-se', name: '好搭档', path: '/media/series/Good.Partner.S02.2024.2160p-FRDS' },
        { id: 'jf-gp-s1', name: '好搭档', path: '/media/series/Good.Partner.S01.2024.1080p-HHWEB' },
      ]],
    ]),
  });
  await relaxedSameYear.service.runExpiredCleanupOnce(now);
  assert.deepEqual(relaxedSameYear.deletedJellyfinIds, ['jf-gp-ep', 'jf-gp-se']);
  assert.equal(relaxedSameYear.media.get('m-gp').cleanupNote, null);

  // 场景 3：放宽年份后同时命中 2008 与 2024 两个不同年份的 S02 目录，判定跨年代冲突并跳过删除
  const crossEra = createHarness({
    libraries: libs,
    mediaList: [{ id: 'm-amb', name: 'Crash', nameZh: null, releaseYear: 2026, seasonNumber: '02', isEnded: true, endedAt: endedOld, status: 'active', statusUpdatedAt: null, cleanupNote: null }],
    jellyfinSeriesByTerm: new Map([
      ['Crash', [
        { id: 'jf-2008', name: 'Crash', path: '/media/series/Crash.S02.2008.1080p-OLD' },
        { id: 'jf-2024', name: 'Crash', path: '/media/series/Crash.S02.2024.1080p-HHWEB' },
      ]],
    ]),
  });
  await crossEra.service.runExpiredCleanupOnce(now);
  assert.deepEqual(crossEra.deletedJellyfinIds, []);
  assert.deepEqual(crossEra.refreshedLibraries, ['lib-tv']);
  assert.match(crossEra.media.get('m-amb').cleanupNote, /多个不同年份/);

  // 场景 4：S01 / S01,02（包含 01）以及分支 B（路径不含季号）均不放宽年份
  const noRelax = createHarness({
    libraries: libs,
    mediaList: [
      { id: 'm-s1', name: 'Alpha', nameZh: null, releaseYear: 2026, seasonNumber: '01', isEnded: true, endedAt: endedOld, status: 'active', statusUpdatedAt: null, cleanupNote: null },
      { id: 'm-s12', name: 'Beta', nameZh: null, releaseYear: 2026, seasonNumber: '01,02', isEnded: true, endedAt: endedOld, status: 'active', statusUpdatedAt: null, cleanupNote: null },
      { id: 'm-seasonless', name: 'Gamma', nameZh: null, releaseYear: 2026, seasonNumber: '02', isEnded: true, endedAt: endedOld, status: 'active', statusUpdatedAt: null, cleanupNote: null },
    ],
    jellyfinSeriesByTerm: new Map([
      ['Alpha', [{ id: 'jf-a', name: 'Alpha', path: '/media/series/Alpha.S01.2024.1080p' }]],
      ['Beta', [{ id: 'jf-b', name: 'Beta', path: '/media/series/Beta.S01-S02.2024.1080p' }]],
      ['Gamma', [{ id: 'jf-g', name: 'Gamma', path: '/media/series/Gamma (2024)' }]],
    ]),
  });
  await noRelax.service.runExpiredCleanupOnce(now);
  assert.deepEqual(noRelax.deletedJellyfinIds, []);
  assert.match(noRelax.media.get('m-s1').cleanupNote, /未在 Jellyfin 匹配/);
  assert.match(noRelax.media.get('m-s12').cleanupNote, /未在 Jellyfin 匹配/);
  assert.match(noRelax.media.get('m-seasonless').cleanupNote, /未在 Jellyfin 匹配/);
});

test('falls back to listing series library paths when Jellyfin SearchTerm misses due to metadata translation or traditional Chinese', async () => {
  const libs = [{ id: 'lib-tv', name: 'series', mediaType: 'series', locations: ['/media/episodes', '/media/series'] }];
  const librarySeries = [
    { id: 'jf-lv', name: '悠長假期', path: '/media/episodes/悠长假期.Long.Vacation.S01.2026.1080p-HDSWEB' },
    { id: 'jf-np', name: '赤裸的心', path: '/media/series/赤裸裸的人们.Naked.People.S01.2026.1080p-HDSWEB' },
    { id: 'jf-st', name: '修学旅行时被分进了合不来的组', path: "/media/episodes/修学旅行时被分进了合不来的组.School.Trip.Joined.a.Group.I'm.Not.Close.To.S02.2026.1080p-HDSWEB" },
  ];

  const h = createHarness({
    libraries: libs,
    mediaList: [
      { id: 'm-hit', name: 'Direct Hit', nameZh: '直搜命中', releaseYear: 2026, seasonNumber: '01', isEnded: true, endedAt: endedOld, status: 'active', statusUpdatedAt: null, cleanupNote: null },
      { id: 'm-lv', name: 'Long Vacation', nameZh: '悠长假期', releaseYear: 2026, seasonNumber: '01', isEnded: true, endedAt: endedOld, status: 'active', statusUpdatedAt: null, cleanupNote: null },
      { id: 'm-np', name: 'Naked People', nameZh: '赤裸裸的人们', releaseYear: 2026, seasonNumber: '01', isEnded: true, endedAt: endedOld, status: 'active', statusUpdatedAt: null, cleanupNote: null },
      { id: 'm-st', name: "School Trip: Joined a Group I'm Not Close To", nameZh: '修学旅行被分到了不熟的组', releaseYear: 2026, seasonNumber: '02', isEnded: true, endedAt: endedOld, status: 'active', statusUpdatedAt: null, cleanupNote: null },
    ],
    jellyfinSeriesByTerm: new Map([
      ['直搜命中', [{ id: 'jf-hit', name: '直搜命中', path: '/media/series/直搜命中.Direct.Hit.S01.2026.1080p' }]],
    ]),
    jellyfinSeriesByLibrary: new Map([['lib-tv', librarySeries]]),
  });

  await h.service.runExpiredCleanupOnce(now);
  assert.deepEqual(h.deletedJellyfinIds, ['jf-hit', 'jf-lv', 'jf-np', 'jf-st']);
  // 直搜命中的 1 部不触发 listSeries，仅搜索 0 命中的 3 部触发兜底遍历
  assert.deepEqual(h.listedLibraries, ['lib-tv', 'lib-tv', 'lib-tv']);
  assert.equal(h.media.get('m-lv').cleanupNote, null);
  assert.equal(h.media.get('m-np').cleanupNote, null);
  assert.equal(h.media.get('m-st').cleanupNote, null);

  const listFail = createHarness({
    libraries: libs,
    mediaList: [{ id: 'm-fail', name: 'Long Vacation', nameZh: '悠长假期', releaseYear: 2026, seasonNumber: '01', isEnded: true, endedAt: endedOld, status: 'active', statusUpdatedAt: null, cleanupNote: null }],
    jellyfinState: 'list_error',
  });
  await listFail.service.runExpiredCleanupOnce(now);
  assert.deepEqual(listFail.deletedJellyfinIds, []);
  assert.match(listFail.media.get('m-fail').cleanupNote, /读取 Jellyfin 剧集列表失败/);
});

test('blockMedia deletes episodes, seasons, queue entries, qB tasks and Jellyfin media even when qB has no torrent', async () => {
  const epHash = '8'.repeat(40);
  const h = createHarness({
    mediaList: [
      { id: 'm1', name: 'Drop Show', nameZh: '弃追剧', releaseYear: 2026, seasonNumber: '01', isEnded: true, endedAt: endedOld, status: 'keep_forever', statusUpdatedAt: endedOld, cleanupNote: null },
      { id: 'm2', name: 'Shell Only', nameZh: '空壳剧', releaseYear: 2025, seasonNumber: '01', isEnded: false, endedAt: null, status: 'active', statusUpdatedAt: null, cleanupNote: null },
    ],
    recordsList: [
      { id: 'r-pending', mediaId: 'm1', type: 'episode', source: 'rss', rssName: 'FeedA', status: 'pending', torrentHash: null, createdAt: endedOld },
      { id: 'r-ep', mediaId: 'm1', type: 'episode', source: 'rss', rssName: 'FeedA', status: 'downloading', torrentHash: epHash, createdAt: endedOld },
    ],
    torrents: [
      { hash: epHash, tags: ['FeedA'], state: 'downloading', progress: 0.3, savePath: '/media/tv', contentPath: '/media/tv/弃追剧.S01.2026' },
    ],
    filesByHash: new Map([
      [epHash, [{ index: 0, name: '弃追剧.S01.2026/E01.mkv', priority: 1, progress: 0.3 }]],
    ]),
    jellyfinSeriesByTerm: new Map([
      ['弃追剧', [{ id: 'jf-drop', name: '弃追剧', path: '/media/tv/弃追剧.S01.2026' }]],
      ['空壳剧', [{ id: 'jf-shell', name: '空壳剧', path: '/media/tv/空壳剧.S01.2025' }]],
    ]),
  });

  const result1 = await h.service.blockMedia('m1', now);
  assert.equal(result1.status, 'blocked');
  assert.equal(result1.deletedRecords, 2);
  assert.equal(result1.deletedTorrents, 1);
  assert.equal(result1.cleanupNote, null);
  assert.deepEqual(h.deletedHashes, [epHash]);
  assert.deepEqual(h.deletedJellyfinIds, ['jf-drop']);

  const result2 = await h.service.blockMedia('m2', now);
  assert.equal(result2.status, 'blocked');
  assert.equal(result2.deletedRecords, 0);
  assert.equal(result2.cleanupNote, null);
  assert.deepEqual(h.deletedJellyfinIds, ['jf-drop', 'jf-shell']);
});

test('blockMedia guards submitting tasks, prevents deletion on ownership mismatch, and supports idempotent retry', async () => {
  const submitting = createHarness({
    mediaList: [{ id: 'm-sub', name: 'Submitting', nameZh: null, releaseYear: 2026, seasonNumber: '01', isEnded: false, endedAt: null, status: 'active', statusUpdatedAt: null, cleanupNote: null }],
    recordsList: [{ id: '11111111-1111-4111-8111-111111111111', mediaId: 'm-sub', type: 'episode', source: 'rss', rssName: 'FeedA', status: 'submitting', torrentHash: null, createdAt: now }],
    torrents: [],
  });
  await assert.rejects(() => submitting.service.blockMedia('m-sub', now), /正在提交中/);
  assert.equal(submitting.media.get('m-sub').status, 'active');

  const epHash = 'a'.repeat(40);
  const partial = createHarness({
    mediaList: [{ id: 'm-own', name: 'Ownership', nameZh: null, releaseYear: 2026, seasonNumber: '01', isEnded: false, endedAt: null, status: 'active', statusUpdatedAt: null, cleanupNote: null }],
    recordsList: [
      { id: 'r-pending', mediaId: 'm-own', type: 'episode', source: 'rss', rssName: 'FeedA', status: 'pending', torrentHash: null, createdAt: endedOld },
      { id: 'r-own', mediaId: 'm-own', type: 'episode', source: 'rss', rssName: 'FeedA', status: 'completed', torrentHash: epHash, createdAt: endedOld },
    ],
    torrents: [
      { hash: epHash, tags: ['OtherTag'], state: 'stalledUP', progress: 1, savePath: '/media/tv', contentPath: '/media/tv/Ownership' },
    ],
    jellyfinState: 'unconfigured',
  });

  const first = await partial.service.blockMedia('m-own', now);
  assert.equal(first.status, 'blocked');
  assert.equal(first.deletedRecords, 1);
  assert.equal(first.remainingRecords, 1);
  assert.match(first.cleanupNote, /归属/);

  partial.setRemoteTorrents([
    { hash: epHash, tags: ['FeedA'], state: 'stalledUP', progress: 1, savePath: '/media/tv', contentPath: '/media/tv/Ownership' },
  ]);
  const retry = await partial.service.blockMedia('m-own', now);
  assert.equal(retry.deletedRecords, 1);
  assert.equal(retry.deletedTorrents, 1);
  assert.equal(retry.remainingRecords, 0);
  assert.equal(retry.cleanupNote, null);
});

test('blockMedia and expired cleanup delete owned torrents directly without path or overlap restrictions', async () => {
  const incompleteHash = 'c'.repeat(40);
  const sharedHash = 'd'.repeat(40);
  const blockHarness = createHarness({
    mediaList: [
      { id: 'm-inc', name: 'Demi-Gods', nameZh: '天龙八部之虚竹传奇', releaseYear: 1982, seasonNumber: '01', isEnded: true, endedAt: endedRecent, status: 'active', statusUpdatedAt: null, cleanupNote: null },
    ],
    recordsList: [
      { id: 'r-inc', mediaId: 'm-inc', type: 'season', source: 'rss', rssName: 'HHCLUB', status: 'downloading', torrentHash: incompleteHash, createdAt: endedRecent },
    ],
    torrents: [
      { hash: incompleteHash, tags: ['HHCLUB'], state: 'downloading', progress: 0.5, savePath: '/media/tv', downloadPath: '/media/incomplete/tv', contentPath: '/media/incomplete/tv/Demi-Gods.S01.1982' },
      { hash: sharedHash, tags: ['HHCLUB'], state: 'downloading', progress: 0.2, savePath: '/media/tv', downloadPath: '/media/incomplete/tv', contentPath: '/media/incomplete/tv/Demi-Gods.S01.1982' },
    ],
    jellyfinState: 'unconfigured',
  });

  const blocked = await blockHarness.service.blockMedia('m-inc', now);
  assert.equal(blocked.status, 'blocked');
  assert.equal(blocked.deletedRecords, 1);
  assert.equal(blocked.deletedTorrents, 1);
  assert.equal(blocked.remainingRecords, 0);
  assert.equal(blocked.cleanupNote, null);
  assert.deepEqual(blockHarness.deletedHashes, [incompleteHash]);

  const expiredHash = 'f'.repeat(40);
  const foreignHash = '9'.repeat(40);
  const expiredHarness = createHarness({
    mediaList: [
      { id: 'm-exp', name: 'Overlap Due', nameZh: null, releaseYear: 2024, seasonNumber: '01', isEnded: true, endedAt: endedOld, status: 'active', statusUpdatedAt: null, cleanupNote: null },
    ],
    recordsList: [
      { id: 'r-exp', mediaId: 'm-exp', type: 'season', source: 'rss', rssName: 'FeedA', status: 'downloading', torrentHash: expiredHash, createdAt: endedOld },
    ],
    torrents: [
      { hash: expiredHash, tags: ['FeedA'], state: 'stalledDL', progress: 0.9, savePath: '/media/tv', downloadPath: '/media/incomplete/tv', contentPath: '/media/incomplete/tv/Overlap.Due.S01.2024' },
      { hash: foreignHash, tags: ['Other'], state: 'stalledUP', progress: 1, savePath: '/media/tv', contentPath: '/media/incomplete/tv/Overlap.Due.S01.2024' },
    ],
    jellyfinState: 'unconfigured',
  });

  assert.equal(await expiredHarness.service.runExpiredCleanupOnce(now), true);
  assert.deepEqual(expiredHarness.deletedHashes, [expiredHash]);
  assert.equal(expiredHarness.media.get('m-exp').status, 'cleaned');
  assert.equal(expiredHarness.media.get('m-exp').cleanupNote, null);
});

test('JellyfinClient.deleteItem sends DELETE and treats 404 as idempotent success', async t => {
  const requests = [];
  const server = createServer((req, res) => {
    assert.equal(req.headers['x-emby-token'], undefined);
    requests.push([req.method, req.url, req.headers.authorization]);
    if (req.url === '/Items/missing') return res.writeHead(404).end();
    if (req.url === '/Items/existing') return res.writeHead(204).end();
    return res.writeHead(403).end();
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));

  const client = new JellyfinClient(`http://127.0.0.1:${server.address().port}`, 'secret-key');
  await client.deleteItem('existing');
  await client.deleteItem('missing');
  await assert.rejects(() => client.deleteItem('forbidden'), /403/);
  const expectedAuth = jellyfinAuthHeader('secret-key');
  assert.deepEqual(requests, [
    ['DELETE', '/Items/existing', expectedAuth],
    ['DELETE', '/Items/missing', expectedAuth],
    ['DELETE', '/Items/forbidden', expectedAuth],
  ]);
});

test('JellyfinClient.deleteItem confirms item disappearance once on timeout without polling', async t => {
  const adminId = '9'.repeat(32);
  const goneId = '1'.repeat(32);
  const stillThereId = '2'.repeat(32);
  const queries = [];
  const server = createServer((req, res) => {
    if (req.method === 'DELETE') {
      // 模拟 NAS 大目录删除超时，不主动返回响应。
      setTimeout(() => { if (!res.writableEnded) res.writeHead(204).end(); }, 200);
      return;
    }
    queries.push(req.url);
    if (req.url === '/Users') {
      res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify([
        { Id: adminId, Name: 'admin', Policy: { IsAdministrator: true, IsDisabled: false } },
      ]));
      return;
    }
    if (req.url === `/Items/${goneId}?userId=${adminId}`) {
      res.writeHead(404).end();
      return;
    }
    const items = req.url.includes(stillThereId) ? [{ Id: stillThereId, Path: '/media/tv/Still.There.S01.2026' }] : [];
    res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ Items: items }));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));

  const client = new JellyfinClient(`http://127.0.0.1:${server.address().port}`, 'secret-key');
  // 超时后单次回查确认已消失（含单条 404 确认非多版本从属隐藏），按删除成功返回。
  await client.deleteItem(goneId, 30);
  // 超时后单次回查确认仍存在，保持抛出超时异常。
  await assert.rejects(() => client.deleteItem(stillThereId, 30), /超时/);
  assert.equal(queries.filter(url => url.startsWith('/Items?')).length, 2);
  assert.equal(queries.filter(url => url === `/Items/${goneId}?userId=${adminId}`).length, 1);
});

test('blockMedia retry clears stale cleanupNote once Jellyfin no longer contains matching media', async () => {
  const h = createHarness({
    mediaList: [{
      id: 'm-stale', name: 'Gone Show', nameZh: '已删剧', releaseYear: 2026, seasonNumber: '01',
      isEnded: false, endedAt: null, status: 'blocked', statusUpdatedAt: endedOld,
      cleanupNote: '部分或全部 Jellyfin 媒体删除失败，已降级刷新媒体库',
    }],
    jellyfinSeriesByTerm: new Map(),
    jellyfinSeriesByLibrary: new Map([['lib-tv', []]]),
  });

  const retried = await h.service.blockMedia('m-stale', now);
  assert.equal(retried.status, 'blocked');
  assert.equal(retried.cleanupNote, null);
  assert.equal(h.media.get('m-stale').cleanupNote, null);
});

test('expired cleanup and manual block delete matching Jellyfin movies via movie libraries and mark recognition removed', async () => {
  const movieHash = 'e'.repeat(40);
  const movieJfId = '1'.repeat(32);
  const wrongYearJfId = '2'.repeat(32);
  const h = createHarness({
    libraries: [
      { id: 'lib-tv', name: '剧集', mediaType: 'series', locations: ['/media/tv'] },
      { id: 'lib-movie', name: '电影', mediaType: 'movie', locations: ['/media/movies'] },
    ],
    mediaList: [{
      id: 'm-movie-expired', type: 'movie', name: 'Without Remorse', nameZh: '无名火之歃血同盟',
      releaseYear: 2026, seasonNumber: '', isEnded: true, endedAt: endedOld, status: 'active',
      statusUpdatedAt: null, cleanupNote: null,
    }],
    recordsList: [{
      id: 'r-movie-1', mediaId: 'm-movie-expired', type: 'movie', episodes: '',
      rssName: 'HHClub', source: 'rss', status: 'completed', torrentHash: movieHash, torrentFiles: [0],
    }],
    torrents: [{
      hash: movieHash, state: 'stalledUP', category: 'movies', tags: ['HHClub'], progress: 1,
      savePath: '/media/movies', contentPath: '/media/movies/无名火之歃血同盟.Without.Remorse.2026',
    }],
    filesByHash: new Map([[movieHash, [{ index: 0, name: '无名火之歃血同盟.Without.Remorse.2026/Without.Remorse.2026.mkv', priority: 1 }]]]),
    jellyfinMoviesByTerm: new Map([
      ['无名火之歃血同盟', [
        { id: wrongYearJfId, name: '无名火之歃血同盟', path: '/media/movies/Without.Remorse.2021.mkv' },
        { id: movieJfId, name: '无名火之歃血同盟', path: '/media/movies/无名火之歃血同盟.Without.Remorse.2026/Without.Remorse.2026.mkv' },
      ]],
    ]),
  });

  await h.service.runExpiredCleanupOnce(now);
  assert.deepEqual(h.deletedHashes, [movieHash]);
  assert.deepEqual(h.deletedJellyfinIds, [movieJfId]);
  assert.equal(h.media.get('m-movie-expired').status, 'cleaned');
  assert.equal(h.media.get('m-movie-expired').cleanupNote, null);
  assert.deepEqual(h.recognitionUpdates.map(u => u.criteria.jellyfinItemId), [movieJfId]);

  // 搜索未命中（译名不同）时兜底遍历电影库按路径精确匹配并删除。
  const blockJfId = '3'.repeat(32);
  const blockHarness = createHarness({
    libraries: [{ id: 'lib-movie', name: '电影', mediaType: 'movie', locations: ['/media/movies'] }],
    mediaList: [{
      id: 'm-movie-block', type: 'movie', name: 'Adhure Hum Adhure Tum', nameZh: '不完整的我们',
      releaseYear: 2026, seasonNumber: '', isEnded: true, endedAt: endedRecent, status: 'active',
      statusUpdatedAt: null, cleanupNote: null,
    }],
    jellyfinMoviesByTerm: new Map(),
    jellyfinMoviesByLibrary: new Map([['lib-movie', [
      { id: blockJfId, name: 'Incomplete Us', path: '/media/movies/Adhure.Hum.Adhure.Tum.2026.2160p.mkv' },
    ]]]),
  });
  const blocked = await blockHarness.service.blockMedia('m-movie-block', now);
  assert.equal(blocked.status, 'blocked');
  assert.equal(blocked.cleanupNote, null);
  assert.deepEqual(blockHarness.deletedJellyfinIds, [blockJfId]);
  assert.deepEqual(blockHarness.listedLibraries, ['lib-movie']);
});

test('JellyfinClient.searchMovies and listMovies query IncludeItemTypes=Movie', async t => {
  const queries = [];
  const idA = 'a'.repeat(32);
  const idB = 'b'.repeat(32);
  const server = createServer((req, res) => {
    queries.push(req.url);
    const url = new URL(req.url, 'http://127.0.0.1');
    assert.equal(url.searchParams.get('IncludeItemTypes'), 'Movie');
    const items = url.searchParams.has('SearchTerm')
      ? [{ Id: idA, Name: '幕后之眼', Path: '/media/movies/幕后之眼.2026.mkv' }]
      : [{ Id: idB, Name: '不完整的我们', Path: '/media/movies/Adhure.Hum.Adhure.Tum.2026.mkv' }];
    res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ Items: items }));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));

  const client = new JellyfinClient(`http://127.0.0.1:${server.address().port}`, 'secret-key');
  assert.deepEqual(await client.searchMovies('幕后之眼'), [{ id: idA, name: '幕后之眼', path: '/media/movies/幕后之眼.2026.mkv' }]);
  assert.deepEqual(await client.listMovies('lib-movie'), [{ id: idB, name: '不完整的我们', path: '/media/movies/Adhure.Hum.Adhure.Tum.2026.mkv' }]);
  assert.equal(queries.length, 2);
});

test('movie collection cleanup matches both start and end years in path and spares standalone single movies', async () => {
  const packItem1 = '1'.repeat(32);
  const packItem8 = '8'.repeat(32);
  const standalone2004 = '4'.repeat(32);
  const standalone2017 = '7'.repeat(32);
  const h = createHarness({
    libraries: [{ id: 'lib-movie', name: '电影', mediaType: 'movie', locations: ['/media/movies'] }],
    mediaList: [{
      id: 'm-saw-pack', type: 'movie', name: 'SAW', nameZh: null,
      releaseYear: '2004,2017', seasonNumber: '', isEnded: true, endedAt: endedRecent, status: 'active',
      statusUpdatedAt: null, cleanupNote: null,
    }],
    jellyfinMoviesByTerm: new Map(),
    jellyfinMoviesByLibrary: new Map([['lib-movie', [
      { id: packItem1, name: '电锯惊魂', path: '/media/movies/SAW.1-8.2004-2017.BluRay.1080p-BeiTai/Saw.2004.mkv' },
      { id: packItem8, name: '电锯惊魂8', path: '/media/movies/SAW.1-8.2004-2017.BluRay.1080p-BeiTai/Jigsaw.2017.mkv' },
      { id: standalone2004, name: '电锯惊魂', path: '/media/movies/Saw.2004.BluRay.1080p/Saw.2004.mkv' },
      { id: standalone2017, name: '电锯惊魂8', path: '/media/movies/SAW.Jigsaw.2017.BluRay/Jigsaw.2017.mkv' },
    ]]]),
  });

  const blocked = await h.service.blockMedia('m-saw-pack', now);
  assert.equal(blocked.status, 'blocked');
  assert.equal(blocked.cleanupNote, null);
  assert.deepEqual(h.deletedJellyfinIds, [packItem1, packItem8]);
});

test('deleteMedia removes qBittorrent torrents, records, Jellyfin items, and rss_media while guarding submitting and qB failures', async () => {
  const hashA = 'a'.repeat(40);
  const jfId = '9'.repeat(32);

  // 1. 正常活跃剧季：同时含无哈希记录与已入 qB 种子，联动清理 qB、Jellyfin、Redis 缓存与两张表。
  const h = createHarness({
    mediaList: [{
      id: 'm-del-1', type: 'series', name: 'Delete Me', nameZh: '待删剧集',
      releaseYear: '2026', seasonNumber: '01', isEnded: true, endedAt: endedRecent,
      status: 'active', statusUpdatedAt: null, cleanupNote: null,
    }],
    recordsList: [
      { id: 'r-del-1', mediaId: 'm-del-1', type: 'episode', source: 'rss', status: 'pending', rssName: 'FeedA', torrentHash: null, createdAt: endedRecent },
      { id: 'r-del-2', mediaId: 'm-del-1', type: 'season', source: 'rss', status: 'completed', rssName: 'FeedA', torrentHash: hashA, createdAt: endedRecent },
    ],
    torrents: [
      { hash: hashA, name: 'Delete.Me.S01.2026', savePath: '/media/tv', contentPath: '/media/tv/待删剧集.Delete.Me.S01.2026', tags: ['FeedA'] },
    ],
    jellyfinSeriesByTerm: new Map([['待删剧集', [
      { id: jfId, name: '待删剧集', path: '/media/tv/待删剧集.Delete.Me.S01.2026' },
    ]]]),
  });
  const res = await h.service.deleteMedia('m-del-1');
  assert.deepEqual(res, {
    id: 'm-del-1', deleted: true, deletedRecords: 2, deletedTorrents: 1, remainingRecords: 0, cleanupNote: null,
  });
  assert.equal(h.media.has('m-del-1'), false);
  assert.equal(h.records.length, 0);
  assert.deepEqual(h.deletedHashes, [hashA]);
  assert.deepEqual(h.deletedJellyfinIds, [jfId]);
  assert.deepEqual(h.discardedIds, ['r-del-1', 'r-del-2']);
  assert.deepEqual(h.clearedReplacements, ['r-del-1', 'r-del-2']);
  assert.deepEqual(h.recognitionUpdates.map(u => u.criteria.jellyfinItemId), [jfId]);

  // 2. 已屏蔽且无下载记录、Jellyfin 已无残留的媒体：直接彻底删除 rss_media 且无告警提示。
  const blockedHarness = createHarness({
    mediaList: [{
      id: 'm-del-blocked', type: 'series', name: 'Old Show', nameZh: '旧剧',
      releaseYear: '1986', seasonNumber: '01', isEnded: false, endedAt: null,
      status: 'blocked', statusUpdatedAt: endedRecent, cleanupNote: null,
    }],
    qbOffline: true,
  });
  const blockedRes = await blockedHarness.service.deleteMedia('m-del-blocked');
  assert.deepEqual(blockedRes, {
    id: 'm-del-blocked', deleted: true, deletedRecords: 0, deletedTorrents: 0, remainingRecords: 0, cleanupNote: null,
  });
  assert.equal(blockedHarness.media.has('m-del-blocked'), false);

  // 3. 存在 submitting 任务时拒绝删除，保护媒体与下载记录。
  const submittingHarness = createHarness({
    mediaList: [{
      id: 'm-del-sub', type: 'series', name: 'Busy', nameZh: '提交中',
      releaseYear: '2026', seasonNumber: '01', isEnded: false, endedAt: null,
      status: 'active', statusUpdatedAt: null, cleanupNote: null,
    }],
    recordsList: [
      { id: 'r-sub', mediaId: 'm-del-sub', type: 'episode', source: 'rss', status: 'submitting', rssName: 'FeedA', torrentHash: null, createdAt: endedRecent },
    ],
  });
  await assert.rejects(() => submittingHarness.service.deleteMedia('m-del-sub'), /正在提交中/);
  assert.equal(submittingHarness.media.has('m-del-sub'), true);
  assert.equal(submittingHarness.records.length, 1);

  // 4. qBittorrent 不可用且存在带哈希记录时：不删除 rss_media 与带哈希记录，写入 cleanupNote 以便重试。
  const offlineHarness = createHarness({
    mediaList: [{
      id: 'm-del-offline', type: 'series', name: 'Offline', nameZh: '离线测试',
      releaseYear: '2026', seasonNumber: '01', isEnded: true, endedAt: endedRecent,
      status: 'active', statusUpdatedAt: null, cleanupNote: null,
    }],
    recordsList: [
      { id: 'r-off', mediaId: 'm-del-offline', type: 'season', source: 'rss', status: 'completed', rssName: 'FeedA', torrentHash: hashA, createdAt: endedRecent },
    ],
    qbOffline: true,
  });
  const offlineRes = await offlineHarness.service.deleteMedia('m-del-offline');
  assert.equal(offlineRes.deleted, false);
  assert.equal(offlineRes.remainingRecords, 1);
  assert.match(offlineRes.cleanupNote, /qBittorrent 暂不可用/);
  assert.equal(offlineHarness.media.has('m-del-offline'), true);
  assert.equal(offlineHarness.media.get('m-del-offline').cleanupNote, offlineRes.cleanupNote);

  // 5. qB 清理成功后 Jellyfin 删除失败：触发降级刷新，仍移除 rss_media 并返回提示。
  const jfErrorHarness = createHarness({
    mediaList: [{
      id: 'm-del-jf', type: 'series', name: 'JfFail', nameZh: '清理提示',
      releaseYear: '2026', seasonNumber: '01', isEnded: true, endedAt: endedRecent,
      status: 'active', statusUpdatedAt: null, cleanupNote: null,
    }],
    recordsList: [
      { id: 'r-jf', mediaId: 'm-del-jf', type: 'season', source: 'rss', status: 'completed', rssName: 'FeedA', torrentHash: hashA, createdAt: endedRecent },
    ],
    torrents: [
      { hash: hashA, name: 'JfFail.S01.2026', savePath: '/media/tv', contentPath: '/media/tv/清理提示.JfFail.S01.2026', tags: ['FeedA'] },
    ],
    jellyfinSeriesByTerm: new Map([['清理提示', [
      { id: jfId, name: '清理提示', path: '/media/tv/清理提示.JfFail.S01.2026' },
    ]]]),
    jellyfinState: 'delete_error',
  });
  const jfErrorRes = await jfErrorHarness.service.deleteMedia('m-del-jf');
  assert.equal(jfErrorRes.deleted, true);
  assert.equal(jfErrorRes.deletedTorrents, 1);
  assert.match(jfErrorRes.cleanupNote, /已降级刷新媒体库/);
  assert.equal(jfErrorHarness.media.has('m-del-jf'), false);
  assert.deepEqual(jfErrorHarness.refreshedLibraries, ['lib-tv']);

  // 6. 媒体不存在返回 404。
  await assert.rejects(() => h.service.deleteMedia('non-existent'), /不存在/);
});

test('blockMedia and deleteMedia clean candidate variety records without calling Jellyfin', async () => {
  const blockH = createHarness({
    mediaList: [{
      id: 'v-cand-block', type: 'variety', name: 'Show A', nameZh: '待追更A',
      releaseYear: '2026', seasonNumber: '01', isEnded: false, endedAt: null,
      status: 'candidate', statusUpdatedAt: null, cleanupNote: null,
    }],
    recordsList: [
      { id: 'c-1', mediaId: 'v-cand-block', type: 'episode', source: 'rss', status: 'candidate', rssName: 'FeedA', torrentHash: null, createdAt: endedRecent },
    ],
    jellyfinState: 'offline',
  });
  const blocked = await blockH.service.blockMedia('v-cand-block', now);
  assert.equal(blocked.status, 'blocked');
  assert.equal(blocked.deletedRecords, 1);
  assert.equal(blocked.cleanupNote, null);
  assert.equal(blockH.records.length, 0);

  const deleteH = createHarness({
    mediaList: [{
      id: 'v-cand-del', type: 'variety', name: 'Show B', nameZh: '待追更B',
      releaseYear: '2026', seasonNumber: '01', isEnded: false, endedAt: null,
      status: 'candidate', statusUpdatedAt: null, cleanupNote: null,
    }],
    recordsList: [
      { id: 'c-2', mediaId: 'v-cand-del', type: 'episode', source: 'rss', status: 'candidate', rssName: 'FeedA', torrentHash: null, createdAt: endedRecent },
    ],
    jellyfinState: 'offline',
  });
  const deleted = await deleteH.service.deleteMedia('v-cand-del');
  assert.equal(deleted.deleted, true);
  assert.equal(deleted.deletedRecords, 1);
  assert.equal(deleted.cleanupNote, null);
  assert.equal(deleteH.media.has('v-cand-del'), false);
  assert.equal(deleteH.records.length, 0);
});
