const assert = require('node:assert/strict');
const { createHash, randomUUID } = require('node:crypto');
const { createServer } = require('node:http');
const { setTimeout: delay } = require('node:timers/promises');
const { test } = require('node:test');
const { Module } = require('@nestjs/common');
const { APP_FILTER, APP_GUARD, APP_INTERCEPTOR, NestFactory } = require('@nestjs/core');
const { createConnection } = require('mysql2/promise');
const { DataSource } = require('typeorm');
const { MediaRecognitionController } = require('../src/controller/media-recognition.controller');
const { databaseOptions } = require('../src/database/database-options');
const { ApiExceptionFilter } = require('../src/middleware/api-exception.filter');
const { ApiHttpAdapter } = require('../src/middleware/api-http.adapter');
const { ApiResponseInterceptor } = require('../src/middleware/api-response.interceptor');
const { AuthGuard } = require('../src/middleware/auth.guard');
const { MediaRecognitionRecord } = require('../src/model/media-recognition.entity');
const { SystemConfig, SystemConfigServiceName } = require('../src/model/system-config.entity');
const { DatabaseService } = require('../src/service/database.service');
const { DeepSeekService } = require('../src/service/deepseek.service');
const { candidatePosterUrl, jellyfinAuthHeader, JellyfinClient, JellyfinService } = require('../src/service/jellyfin.service');
const { RssMedia } = require('../src/model/rss-media.entity');
const { RssDownloadRule } = require('../src/model/rss-download-rule.entity');
const { comparableAvCode, extractAvCodesFromProviderIds, sameAvCode } = require('../src/util/rss-media-title');
const { parseEpisodeNumberFromPath } = require('../src/util/episode-number');
const { downloadRemotePoster, extractDescriptionPayload, isPublicHttpUrl, maxPosterBytes, validateUploadedPoster } = require('../src/util/rss-description');
const { MediaRecognitionCompletionService } = require('../src/service/media-recognition-completion.service');
const { isLaterSeason, MediaRecognitionMatcherService } = require('../src/service/media-recognition-matcher.service');
const { MediaRecognitionScheduleService } = require('../src/service/media-recognition-schedule.service');
const { MediaRecognitionService, selectAvCandidateByCode } = require('../src/service/media-recognition.service');
const { RedisService } = require('../src/service/redis.service');
const { SessionService } = require('../src/service/session.service');
const { SystemConfigService } = require('../src/service/system-config.service');
const { WorkflowNotificationService } = require('../src/service/workflow-notification.service');
const { completionDueKey, completionHistoryKey, completionJobsKey, manualDueKey, manualRecognitionMember,
  scheduleMediaCompletion } = require('../src/util/media-completion-queue');
const { probeConfiguredService } = require('../src/util/system-config-probe');

const movieLibraryId = 'a'.repeat(32);
const seriesLibraryId = 'b'.repeat(32);
const adminToken = 'a'.repeat(43);
const id = number => number.toString(16).padStart(32, '0');
const boundary = '2026-12-11T14:20:00.1230001Z';
const movieCollection = 'A.Chinese.Ghost.Story.1-3.1987-1991';
const originalMovie = 'A.Chinese.Ghost.Story.1987';
const sequelMovie = 'A.Chinese.Ghost.Story.II.1990';
const item = (number, date = '2026-12-10T12:00:00.0000000Z') => ({
  Id: id(number), DateCreated: date, Path: number === 1 ? '/movies/Single (2024).mkv' : `/movies/Film ${number}/Film ${number}.mkv`,
  ProviderIds: { Tmdb: String(number) },
});

test('media matching abstains on ambiguous or fabricated choices and bypasses AI for a unique exact match', async () => {
  let answer = { index: null, reason: '无法区分同名作品' };
  let calls = 0;
  const matcher = new MediaRecognitionMatcherService({ json: async () => { calls++; return answer; } });
  const film = { name: '星际穿越', year: 2014, providerIds: { Tmdb: '157336' }, raw: { Name: '星际穿越' } };
  const another = { ...film, providerIds: { Tmdb: '99999' } };
  const title = { name: ' 星际穿越 ', year: 2014 };
  assert.equal((await matcher.match(title, 'movie', [film])).method, 'exact');
  assert.equal(calls, 0);
  assert.equal((await matcher.match(title, 'movie', [film, another])).candidate, null);
  assert.equal(calls, 1);
  answer = { index: 3, reason: '不在返回列表中' };
  assert.equal((await matcher.match({ ...title, year: null }, 'movie', [film, another])).candidate, null);
  answer = { index: 2, reason: '核对为第二条' };
  const decided = await matcher.match({ ...title, year: null }, 'movie', [film, another]);
  assert.equal(decided.candidate, another);
  assert.equal(decided.method, 'ai');
});

test('only explicit, unambiguous later-season markers relax the series title match', () => {
  for (const source of ['Crash.S02.2024', '你好，星期六2026.H!6.S05E48.2022', '剧集 Season 2', '剧集 Ｓ０２ 第２季', '剧集第十二季']) {
    assert.equal(isLaterSeason(source), true, source);
  }
  for (const source of ['Crash.2026', 'Crash.S01.2024', 'Crash.S00', 'Crash.S02-03', 'Crash.S01E09-S02E02', 'Crash.S02 第三季', 'Crash第2至3季']) {
    assert.equal(isLaterSeason(source), false, source);
  }
  assert.equal(isLaterSeason('Initial.D.Fifth.Stage.2012', '05'), true);
  assert.equal(isLaterSeason('Crash.2026', '01'), false);
  assert.equal(isLaterSeason('Crash.2026', null), false);
  assert.equal(isLaterSeason('Crash.S02.2026', '01'), true);
  assert.equal(isLaterSeason('Crash.S01.2026', '05'), false);
  assert.equal(isLaterSeason('Crash.S01E09-S02E02', '02'), false);
  assert.equal(isLaterSeason('Crash.S02-03', '02'), false);
  const matcher = new MediaRecognitionMatcherService();
  const original = { name: '碰撞搜查线', year: 2024, providerIds: { Tmdb: '226102' }, raw: { OriginalTitle: 'Crash' } };
  const other = { name: 'Crash', year: 2026, providerIds: { Tmdb: '8016' }, raw: {} };
  assert.equal(matcher.matchLaterSeason('Ｃｒａｓｈ', [original]).candidate, original);
  assert.equal(matcher.matchLaterSeason('Crash', [original, other]).candidate, null);
  assert.equal(matcher.matchLaterSeason('Crash II', [original, other]).candidate, null);
});

test('single-candidate fallbacks run after both regular queries and prefer an exact name over an exact year', async () => {
  const library = { id: movieLibraryId, mediaType: 'movie' };
  const matcher = new MediaRecognitionMatcherService({ json: async () => ({ index: null, reason: '未选中候选' }) });
  matcher.parse = async () => ({ nameZh: '海边影院', nameEn: 'Seaside Cinema', year: 2024 });
  const service = new MediaRecognitionService({}, {}, {}, {}, matcher);
  service.saveTask = async () => {};
  const candidate = (name, year, id) => ({ name, year, providerIds: { Tmdb: id }, raw: {} });
  const yearOnly = candidate('另一家影院', 2024, '1');
  const nameOnly = candidate('Ｓｅａｓｉｄｅ Cinema', 2023, '2');
  const identify = (chinese, english) => service.identify(library, {
    candidates: async (_library, _id, name) => name === '海边影院' ? chinese : english,
  }, {}, id(21), 'Seaside.Cinema.2024');

  assert.equal((await identify([yearOnly], [])).matchMethod, 'yearOnly');
  const sameName = await identify([yearOnly], [nameOnly]);
  assert.equal(sameName.matchMethod, 'nameOnly');
  assert.equal(sameName.parsedName, 'Seaside Cinema');
  assert.equal(sameName.candidate, nameOnly);
  assert.equal((await identify([yearOnly], [candidate('Seaside Cinema', 2024, '3')])).matchMethod, 'exact');
  assert.equal((await identify([yearOnly], [{ ...yearOnly }])).matchMethod, 'yearOnly');
  const conflicting = await identify([yearOnly], [candidate('Other Cinema', 2024, '4')]);
  assert.equal(conflicting.status, 'retry');
  assert.match(conflicting.message, /不同作品/u);
  assert.equal((await identify([yearOnly, candidate('另一条', 2023, '5')], [])).status, 'retry');
  assert.equal((await identify([], [{ ...nameOnly, year: null }])).status, 'retry');
  assert.equal((await identify([candidate('另一条', 2023, '5')], [])).status, 'retry');

  const laterSeason = await service.identify({ ...library, mediaType: 'series' }, {
    candidates: async () => [yearOnly],
  }, {}, id(22), 'Seaside.Cinema.S02.2024');
  assert.equal(laterSeason.status, 'retry');
});

test('recognized media can search and confirm a replacement, with stale results rejected before staging', async () => {
  const oldCandidate = { name: '旧候选', year: 2023, providerIds: { Tmdb: '1' } };
  const newCandidate = { name: '正确候选', year: 2024, providerIds: { Tmdb: '2' }, raw: {} };
  const itemId = id(21);
  const record = { status: 'recognized', sourceName: 'Title.2024', mediaType: 'movie', selectedCandidate: oldCandidate,
    lastAttemptAt: new Date(1000), jellyfinLibraryId: movieLibraryId, jellyfinItemId: itemId };
  const repository = {
    findOneBy: async () => ({ ...record }),
    update: async (criteria, changes) => {
      assert.equal(criteria.status, record.status);
      Object.assign(record, changes);
      return { affected: 1 };
    },
    find: async () => record.status === 'confirming' ? [{ ...record }] : [],
  };
  let job;
  let applied;
  const client = {
    mediaPaths: async () => new Map([[itemId, '/movies/Title.2024.mkv']]),
    candidates: async () => [newCandidate],
    apply: async (_id, candidate) => { applied = candidate; },
    mediaProviderIds: async () => new Map([[itemId, applied.providerIds]]),
  };
  const cache = new Map();
  const redis = {
    evaluate: async (script, _keys, args) => {
      if (script.includes('HSET')) job = JSON.parse(args[1]);
      return 1;
    },
    get: async key => cache.get(key),
    set: async (key, value) => cache.set(key, value),
    delete: async key => cache.delete(key),
  };
  const service = new MediaRecognitionService({ connect: async () => client }, { getRepository: async () => repository }, redis, {},
    { cachedTitle: async () => ({ nameZh: '解析片名', nameEn: 'Title', year: 2024 }) });
  service.claimManualLock = async () => 'lease';
  service.releaseManualLock = async () => {};
  service.saveTask = async () => {};
  assert.deepEqual(await service.manualFields(movieLibraryId, itemId), { name: '旧候选', year: 2023, nameEn: 'Title' });
  const stale = await service.searchManually(movieLibraryId, itemId, '正确候选', 2024);
  assert.equal(record.status, 'recognized');
  assert.equal(record.selectedCandidate, oldCandidate);
  record.lastAttemptAt = new Date(2000);
  await assert.rejects(service.confirmManually(movieLibraryId, itemId, stale.searchId, 0), /重新查找候选/u);
  assert.equal(job, undefined);

  const fresh = await service.searchManually(movieLibraryId, itemId, '正确候选', 2024);
  assert.deepEqual(await service.confirmManually(movieLibraryId, itemId, fresh.searchId, 0), { status: 'processing' });
  assert.equal(record.selectedCandidate, oldCandidate);
  await assert.rejects(service.manualFields(movieLibraryId, itemId), /暂不可手动识别/u);
  await service.applyManualJob(movieLibraryId, itemId, job, 'lock', 'lease');
  assert.equal(record.status, 'confirming');
  assert.deepEqual(applied, newCandidate);
  const task = { id: 'check', recognized: 0 };
  await service.confirmPending({ id: movieLibraryId }, client, task, new Date());
  assert.equal(record.status, 'recognized');
  assert.equal(record.matchMethod, 'manual');
  assert.equal(record.selectedCandidate.name, '正确候选');
});

test('series title parsing requests and caches a two-digit season with names and year', async () => {
  const values = new Map();
  const requests = [];
  const writes = [];
  const reads = [];
  const sourceName = 'Initial.D.Fifth.Stage.2012.1080p.BluRay.DTS.x265-10bit-HDS';
  const base = { nameZh: '头文字D', nameEn: 'Initial D', year: 2012 };
  let answer = { ...base, seasonNumber: '05' };
  const matcher = new MediaRecognitionMatcherService({
    json: async (prompt, input) => { requests.push({ prompt, input: JSON.parse(input) }); return answer; },
  }, {
    get: async key => { reads.push(key); return values.get(key) ?? null; },
    set: async (key, value, ttl) => { values.set(key, value); writes.push({ key, ttl }); },
  });
  const hash = createHash('sha256').update(sourceName).digest('hex');
  const legacyKey = 'media-recognition:title:series:' + hash;
  const currentKey = 'media-recognition:title:v2:series:' + hash;
  values.set(legacyKey, JSON.stringify(base));
  assert.equal(await matcher.cachedTitle(sourceName, 'series'), undefined);
  assert.equal(requests.length, 0);
  assert.deepEqual(await matcher.parse(sourceName, 'series'), answer);
  assert.deepEqual(requests[0].input, { sourceName, mediaType: 'series' });
  assert.match(requests[0].prompt, /Fifth\.Stage.*"seasonNumber":"05"/u);
  const regularTitle = '今天是太阳雨.Sunshine.through.the.Rain.S01.2026.1080p.WEB-DL.AAC.H265-HDSWEB';
  const regularResult = { nameZh: '今天是太阳雨', nameEn: 'Sunshine through the Rain', year: 2026, seasonNumber: '01' };
  assert.ok(requests[0].prompt.includes(regularTitle + ' → ' + JSON.stringify(regularResult)));
  assert.deepEqual(JSON.parse(values.get(legacyKey)), base);
  assert.deepEqual(JSON.parse(values.get(currentKey)), answer);
  assert.deepEqual(writes, [{ key: currentKey, ttl: 30 * 24 * 60 * 60 }]);
  assert.ok(reads.every(key => key === currentKey));
  assert.deepEqual(await matcher.parse(sourceName, 'series'), answer);
  assert.equal(requests.length, 1);

  for (const [name, seasonNumber] of [['Crash.S01.2024', '01'], ['Crash 2024', null], ['Long Series S100', '100']]) {
    answer = { ...base, seasonNumber };
    assert.deepEqual(await matcher.parse(name, 'series'), answer);
    assert.deepEqual(await matcher.cachedTitle(name, 'series'), answer);
  }
  assert.equal((await matcher.parse('Crash 2024', 'series')).seasonNumber, null);
  assert.equal(requests.length, 4);
  for (const seasonNumber of [5, '5', 'S05', '005']) {
    answer = { ...base, seasonNumber };
    await assert.rejects(() => matcher.parse('Invalid season ' + seasonNumber, 'series'), /解析结果无效/u);
  }
  answer = base;
  await assert.rejects(() => matcher.parse('Missing season', 'series'), /解析结果无效/u);
  const movieTitle = 'Movie.2012';
  const movieHash = createHash('sha256').update(movieTitle).digest('hex');
  const legacyMovieKey = 'media-recognition:title:movie:' + movieHash;
  const legacyMovie = { nameZh: null, nameEn: 'Legacy Movie', year: 2012 };
  values.set(legacyMovieKey, JSON.stringify(legacyMovie));
  const requestCount = requests.length;
  assert.deepEqual(await matcher.parse(movieTitle, 'movie'), base);
  assert.deepEqual(await matcher.parse(movieTitle, 'movie'), base);
  assert.equal(requests.length, requestCount + 1);
  assert.equal(reads.includes(legacyMovieKey), false);
  assert.deepEqual(JSON.parse(values.get(legacyMovieKey)), legacyMovie);
  assert.deepEqual(JSON.parse(values.get('media-recognition:title:v2:movie:' + movieHash)), base);
  assert.doesNotMatch(requests.at(-1).prompt, /seasonNumber/u);
});

test('candidate poster URL extraction returns trimmed ImageUrl verbatim or null when empty', () => {
  assert.equal(candidatePosterUrl({ ImageUrl: ' https://image.tmdb.org/t/p/original/abc.jpg ' }), 'https://image.tmdb.org/t/p/original/abc.jpg');
  assert.equal(candidatePosterUrl({ ImageUrl: 'https://artworks.thetvdb.com/banners/posters/123.jpg' }), 'https://artworks.thetvdb.com/banners/posters/123.jpg');
  assert.equal(candidatePosterUrl({ ImageUrl: '   ' }), null);
  assert.equal(candidatePosterUrl({ ImageUrl: '' }), null);
  assert.equal(candidatePosterUrl({}), null);
});

test('manual checks bypass the 24-hour retry cooldown while completion checks preserve it and lost manual jobs stay untouched in the same round', async () => {
  const queries = [];
  const processed = [];
  const updated = [];
  let returnedPage = false;
  const repository = {
    find: async options => {
      if (!Array.isArray(options.where)) return [{ jellyfinItemId: id(99) }];
      queries.push(options.where);
      if (returnedPage) return [];
      returnedPage = true;
      return [{ jellyfinItemId: id(99), status: 'retry', selectedCandidate: null }, { jellyfinItemId: id(100), status: 'retry', selectedCandidate: null }];
    },
    update: async (criteria, patch) => { updated.push({ criteria, patch }); return { affected: 1 }; },
  };
  const service = new MediaRecognitionService(
    {},
    { getRepository: async () => repository },
    { evaluate: async script => (script.includes('HMGET') ? [null] : 1) },
    {},
    {},
  );
  service.recognizeBatch = async (_library, _client, _task, rows) => { processed.push(...rows.map(row => row.jellyfinItemId)); };
  const library = { id: movieLibraryId, name: 'Movies', mediaType: 'movie', locations: ['/movies'] };

  await service.recognizePending(library, {}, {
    id: randomUUID(), libraryId: movieLibraryId, trigger: 'completed', status: 'checking',
    registered: 0, recognized: 0, retry: 0, removed: 0, startedAt: new Date().toISOString(), finishedAt: null, message: null,
  }, []);
  const completedRetryCriteria = queries[0].find(criteria => criteria.status === 'retry');
  assert.ok('lastAttemptAt' in completedRetryCriteria);
  assert.deepEqual(processed, [id(100)]);
  assert.equal(updated.length, 1);

  queries.length = 0;
  processed.length = 0;
  updated.length = 0;
  returnedPage = false;
  await service.recognizePending(library, {}, {
    id: randomUUID(), libraryId: movieLibraryId, trigger: 'manual', status: 'checking',
    registered: 0, recognized: 0, retry: 0, removed: 0, startedAt: new Date().toISOString(), finishedAt: null, message: null,
  }, []);
  const manualRetryCriteria = queries[0].find(criteria => criteria.status === 'retry');
  assert.equal('lastAttemptAt' in manualRetryCriteria, false);
  assert.deepEqual(processed, [id(100)]);
  assert.equal(updated.length, 1);
});

test('administrator checks persist resumable progress in Redis and preserve MariaDB recognition results', {
  skip: process.env.MEDIA_RECOGNITION_INTEGRATION_TEST !== '1' && 'Run with isolated MariaDB and Redis using MEDIA_RECOGNITION_INTEGRATION_TEST=1',
}, async t => {
  const options = databaseOptions();
  const schema = 'media_recognition_test_' + randomUUID().replaceAll('-', '');
  const holder = await createConnection({ host: options.host, port: options.port, user: options.username, password: options.password });
  await holder.query('CREATE DATABASE `' + schema + '`');
  const dataSource = new DataSource({ ...options, database: schema });
  const previous = process.env.MARIADB_DATABASE;
  process.env.MARIADB_DATABASE = schema;
  const redis = new RedisService();
  if (previous === undefined) delete process.env.MARIADB_DATABASE;
  else process.env.MARIADB_DATABASE = previous;
  const progressKey = 'media-recognition:progress:' + movieLibraryId;
  const titleCacheKey = (name, type = 'movie') => 'media-recognition:title:v2:' + type + ':' + createHash('sha256').update(name).digest('hex');
  const titleCacheKeys = new Set();
  const redisKeys = [progressKey, 'media-recognition:lock:' + movieLibraryId, 'media-recognition:task:' + movieLibraryId,
    ...['progress', 'lock', 'task'].map(key => 'media-recognition:' + key + ':' + seriesLibraryId),
    'config:integration.jellyfin', 'config:integration.deepseek', 'config:media.recognition'];
  t.after(async () => {
    try {
      if (dataSource.isInitialized) await dataSource.destroy();
      await holder.query('DROP DATABASE `' + schema + '`');
    } finally { await holder.end(); }
  });
  await dataSource.initialize();
  await dataSource.runMigrations();

  let items = Array.from({ length: 55 }, (_, index) => item(index + 1, index < 2 ? boundary : undefined));
  items[1].Path = `/movies/Collections/${movieCollection}/${originalMovie}.mkv`;
  items[53].Path = `/movies/Collections/${movieCollection}/${sequelMovie}.MKV`.replaceAll('/', '\\');
  const seriesItem = { Id: id(100), DateCreated: boundary, Path: '/shows/国产剧/古乐风华录.2026/' };
  const series = [seriesItem];
  let failPage = false;
  let pendingPage;
  const scans = [];
  const retryLookups = [];
  const confirmationLookups = [];
  const confirmationProviderIds = new Map();
  let failConfirmationRead = false;
  const applies = [];
  const searches = [];
  const parses = [];
  const bilingualTitles = new Map([
    ['海边影院 Seaside Cinema', { nameZh: '海边影院', nameEn: 'Seaside Cinema' }],
    ['午夜剧场 Midnight Theater', { nameZh: '午夜剧场', nameEn: 'Midnight Theater' }],
    ['雾中桥 Bridge in the Fog', { nameZh: '雾中桥', nameEn: 'Bridge in the Fog' }],
    ['远山 Distant Hills', { nameZh: '远山', nameEn: 'Distant Hills' }],
    ['归途 Way Home', { nameZh: '归途', nameEn: 'Way Home' }],
    ['2160p.WEB-DL.H265', { nameZh: null, nameEn: null }],
    ['Uncached Movie', { nameZh: null, nameEn: 'Uncached Movie' }],
  ]);
  let allowAmbiguousChoice = false;
  let failingSubmit;
  let waitForApply;
  let firstCandidateReadyAt;
  let failTitleRequest = true;
  const upstream = createServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    const send = (value, status = 200) => res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(value));
    if (req.method === 'POST') {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const body = JSON.parse(Buffer.concat(chunks).toString());
      if (url.pathname === '/deepseek/chat/completions' && req.headers.authorization === 'Bearer fixture-ai-key') {
        const input = JSON.parse(body.messages[1].content);
        if (!input.candidates) {
          parses.push(input.sourceName);
          titleCacheKeys.add(titleCacheKey(input.sourceName, input.mediaType));
          if (input.sourceName === 'Uncached Movie' && failTitleRequest) return send({}, 503);
        }
        const titles = bilingualTitles.get(input.sourceName) ?? (/\p{Script=Han}/u.test(input.sourceName)
          ? { nameZh: input.sourceName, nameEn: null } : { nameZh: null, nameEn: input.sourceName });
        const value = input.candidates
          ? { index: input.name === '雾中桥' ? null : input.name === 'Film 57' && !allowAmbiguousChoice ? 9 : 1, reason: '核对了本轮候选名称' }
          : { ...titles, year: /^Film (56|57)$/.test(input.sourceName) ? null
            : Number(input.sourceName.match(/\.(1987|1990|2012|2026)(?:\.|$)/)?.[1] ?? 2024),
            ...(input.mediaType === 'series'
              ? { seasonNumber: titles.seasonNumber ?? input.sourceName.match(/\bS(\d{2,})\b/u)?.[1] ?? null } : {}),
          };
        return send({ choices: [{ finish_reason: 'stop', message: { content: JSON.stringify(value) } }] });
      }
      if (req.headers.authorization !== jellyfinAuthHeader('fixture-key') || req.headers['x-emby-token'] !== undefined) return send({}, 403);
      if (['/jellyfin/Items/RemoteSearch/Movie', '/jellyfin/Items/RemoteSearch/Series'].includes(url.pathname)) {
        const { Name, Year = 2024 } = body.SearchInfo;
        searches.push([body.ItemId, Name, Year, Object.hasOwn(body.SearchInfo, 'Year')]);
        const seriesCandidate = (Name, ProductionYear, id) => ({ Name, ProductionYear, ProviderIds: { Tmdb: id }, SearchProviderName: 'fixture-provider' });
        if (body.ItemId === id(101)) return send([seriesCandidate('碰撞搜查线', 2024, '226102')]);
        if (body.ItemId === id(102)) return send([seriesCandidate('Crash', 2024, '226102'), seriesCandidate('Crash', 2008, '8016')]);
        if (body.ItemId === id(103)) return send(Name === '冒险之旅' ? [seriesCandidate('冒险之旅外传', 2026, '111')] : [seriesCandidate('Adventure', 2024, '555')]);
        if (body.ItemId === id(104)) return send([seriesCandidate('你好，星期六', 2022, '154770')]);
        if (body.ItemId === id(106)) return send([seriesCandidate('头文字D', 1998, '11')]);
        if (Name === '手动搜索') return send([
          { Name: '旧版候选', ProductionYear: 1986, ProviderIds: { Tmdb: '111' }, SearchProviderName: 'fixture-provider' },
          {
            Name: '正确候选', ProductionYear: 2024, ProviderIds: { Tmdb: '222' },
            SearchProviderName: 'fixture-provider', ImageUrl: 'https://image.tmdb.org/t/p/original/poster-222.jpg',
          },
        ]);
        if (['午夜剧场', '远山', 'Distant Hills'].includes(Name)) return send([]);
        if (Name === '雾中桥') {
          return send([{ Name: '雾中桥旧版', ProductionYear: 1985, ProviderIds: { Tmdb: '321' } }]);
        }
        if (body.ItemId === id(1)) firstCandidateReadyAt = Date.now();
        return send([{ Name, PremiereDate: `${Year}-02-01T00:00:00Z`, ProviderIds: { Tmdb: '123' }, SearchProviderName: 'fixture-provider' }]);
      }
      if (url.pathname.startsWith('/jellyfin/Items/RemoteSearch/Apply/')) {
        const itemId = url.pathname.split('/').at(-1);
        applies.push(itemId);
        if (waitForApply) await waitForApply(itemId);
        if (itemId === failingSubmit) return send({}, 403);
        if (itemId === id(56)) return send({}, 503);
        if (itemId === id(58)) return res.destroy();
        if (body.SearchProviderName !== 'fixture-provider' || url.searchParams.get('replaceAllImages') !== 'false') return send({}, 400);
        return res.writeHead(204).end();
      }
    }
    if (req.method !== 'GET' || req.headers.authorization !== jellyfinAuthHeader('fixture-key') || req.headers['x-emby-token'] !== undefined) return send({}, 403);
    if (url.pathname === '/jellyfin/Users') return send([
      { Id: id(999), Name: 'admin', Policy: { IsAdministrator: true, IsDisabled: false } },
    ]);
    if (url.pathname.startsWith('/jellyfin/Items/') && !url.pathname.slice('/jellyfin/Items/'.length).includes('/')) {
      if (url.searchParams.get('userId') !== id(999)) return send({}, 400);
      const targetId = url.pathname.slice('/jellyfin/Items/'.length);
      const found = [...items, ...series].find(entry => entry.Id === targetId);
      return found ? send({ ...found, ProviderIds: confirmationProviderIds.get(found.Id) ?? found.ProviderIds }) : send({}, 404);
    }
    if (url.pathname === '/jellyfin/Library/VirtualFolders') return send([
      { ItemId: movieLibraryId, Name: 'Movies', CollectionType: 'movies', Locations: ['/movies'] },
      { ItemId: seriesLibraryId, Name: 'Shows', CollectionType: 'tvshows', Locations: ['/shows'] },
      { Name: '音乐', CollectionType: 'music' },
    ]);
    if (url.pathname !== '/jellyfin/Items') return send({}, 404);
    const query = url.searchParams;
    if (query.has('Ids')) {
      const ids = query.get('Ids').split(',');
      if (query.get('Fields') === 'ProviderIds') {
        confirmationLookups.push(ids);
        if (failConfirmationRead) return send({}, 503);
        return send({ Items: [...items, ...series].filter(entry => ids.includes(entry.Id))
          .map(entry => ({ Id: entry.Id, ProviderIds: confirmationProviderIds.get(entry.Id) ?? entry.ProviderIds })) });
      }
      retryLookups.push(ids);
      return send({ Items: [...items, ...series].filter(entry => ids.includes(entry.Id)) });
    }
    if (query.get('ParentId') === seriesLibraryId && query.get('IncludeItemTypes') === 'Series') {
      const start = Number(query.get('StartIndex'));
      return send({ Items: series.slice(start, start + Number(query.get('Limit'))) });
    }
    if (query.get('ParentId') !== movieLibraryId || query.get('IncludeItemTypes') !== 'Movie'
        || query.get('SortBy') !== 'DateCreated,SortName' || query.get('SortOrder') !== 'Descending,Ascending') return send({}, 400);
    const offset = Number(query.get('StartIndex'));
    scans.push(offset);
    if (pendingPage) await pendingPage;
    if (failPage && offset > 0) return send({}, 503);
    return send({ Items: items.slice(offset, offset + Number(query.get('Limit'))) });
  });
  await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => { upstream.closeAllConnections(); upstream.close(resolve); }));
  await dataSource.getRepository(SystemConfig).update({ name: 'integration.jellyfin' }, {
    value: { baseUrl: `http://127.0.0.1:${upstream.address().port}/jellyfin/`, apiKey: 'fixture-key' },
  });
  await dataSource.getRepository(SystemConfig).update({ name: 'integration.deepseek' }, {
    value: { baseUrl: `http://127.0.0.1:${upstream.address().port}/deepseek`, apiKey: 'fixture-ai-key', defaultModel: 'fixture-model' },
  });

  class TestModule {}
  Module({ controllers: [MediaRecognitionController], providers: [
    MediaRecognitionService, MediaRecognitionMatcherService, DeepSeekService, JellyfinService, SystemConfigService,
    { provide: WorkflowNotificationService, useValue: { report: async () => {} } },
    { provide: MediaRecognitionCompletionService, useValue: { recent: async () => ({ items: [] }) } },
    { provide: DatabaseService, useValue: new DatabaseService(dataSource) },
    { provide: RedisService, useValue: redis },
    { provide: SessionService, useValue: { authenticate: async token => token === adminToken ? { user: { username: 'admin' } } : null } },
    { provide: APP_GUARD, useClass: AuthGuard },
    { provide: APP_FILTER, useClass: ApiExceptionFilter },
    { provide: APP_INTERCEPTOR, useClass: ApiResponseInterceptor },
  ] })(TestModule);
  const app = await NestFactory.create(TestModule, new ApiHttpAdapter(), { logger: false });
  app.setGlobalPrefix('api');
  await app.listen(0, '127.0.0.1');
  t.after(async () => {
    await Promise.all([...redisKeys, ...titleCacheKeys].map(key => redis.delete(key)));
    await app.close();
  });
  const base = (await app.getUrl()) + '/api/media-recognition/';
  const path = 'libraries/' + movieLibraryId + '/check';
  const recordsPath = 'libraries/' + movieLibraryId + '/records';
  async function api(route, method = 'GET', token = adminToken, body = {}) {
    const response = await fetch(base + route, { method, headers: {
      ...(token ? { Cookie: 'z_media_workflow_session=' + token } : {}),
      ...(method === 'GET' ? {} : { 'Content-Type': 'application/json', 'X-Media-Workflow-Request': '1' }),
    }, body: method === 'GET' ? undefined : JSON.stringify(body) });
    assert.equal(response.status, 200);
    return response.json();
  }
  async function done(route = path) {
    for (let attempt = 0; attempt < 400; attempt++) {
      const { data } = await api(route);
      if (data.task?.status !== 'checking') return data.task;
      await delay(20);
    }
    assert.fail('background check did not finish');
  }
  async function waitForRecord(number, predicate) {
    for (let attempt = 0; attempt < 100; attempt++) {
      const record = await repository.findOneBy({ jellyfinItemId: id(number) });
      if (record && predicate(record)) return record;
      await delay(20);
    }
    assert.fail('recognition record did not reach the expected state');
  }

  assert.equal((await api('libraries', 'GET', null)).code, 1401);
  assert.equal((await api('completions', 'GET', null)).code, 1401);
  assert.equal((await api(path, 'POST', null)).code, 1401);
  assert.equal((await api('libraries/not-a-guid/check', 'POST')).code, 1400);
  assert.deepEqual((await api('libraries')).data.items.map(x => x.mediaType), ['movie', 'series']);
  assert.deepEqual((await api('settings')).data, {
    refreshWaitSeconds: 30,
    scheduledCheckEnabled: false,
    scheduledCheckIntervalMinutes: 60,
  });
  assert.equal((await api('settings', 'PUT', adminToken, { refreshWaitSeconds: -1 })).code, 1400);
  assert.equal((await api('settings', 'PUT', adminToken, { refreshWaitSeconds: 45, scheduledCheckIntervalMinutes: 4 })).code, 1400);
  assert.deepEqual((await api('settings', 'PUT', adminToken, { refreshWaitSeconds: 45 })).data, {
    refreshWaitSeconds: 45,
    scheduledCheckEnabled: false,
    scheduledCheckIntervalMinutes: 60,
  });

  failPage = true;
  let resumePage;
  pendingPage = new Promise(resolve => { resumePage = resolve; });
  const started = await api(path, 'POST');
  assert.equal(started.data.status, 'checking');
  try { assert.match((await api(path, 'POST')).message, /正在检查/); }
  finally { resumePage(); pendingPage = undefined; }
  assert.equal((await done()).status, 'failed');
  const interrupted = JSON.parse(await redis.get(progressKey));
  assert.equal(interrupted.boundary, null);
  assert.equal(interrupted.scan.offset, 49);
  const initial = (await api(recordsPath + '?limit=100')).data;
  assert.equal(initial.total, 50);
  assert.ok(initial.items.every(row => row.lastTaskId === null));

  failPage = false;
  scans.length = 0;
  let releaseAutomatic;
  const heldAutomatic = new Promise(resolve => { releaseAutomatic = resolve; });
  waitForApply = itemId => itemId === id(1) ? heldAutomatic : undefined;
  let resumed;
  try {
    await api(path, 'POST');
    resumed = await done();
    assert.equal(resumed.status, 'completed');
    assert.ok(applies.includes(id(54)));
  } finally {
    releaseAutomatic();
    waitForApply = undefined;
  }
  assert.equal(resumed.registered, 5);
  assert.equal(resumed.recognized, 0);
  assert.deepEqual(scans, [0, 49, 0]);
  const saved = JSON.parse(await redis.get(progressKey));
  assert.deepEqual(saved, { boundary: { addedAt: boundary, itemIds: [id(1), id(2)] } });
  assert.equal(await redis.evaluate("return redis.call('TTL', KEYS[1])", [progressKey]), -1);

  const repository = dataSource.getRepository(MediaRecognitionRecord);
  const first = await repository.findOneBy({ jellyfinItemId: id(1) });
  assert.equal(first.sourceName, 'Single (2024)');
  assert.equal(first.matchMethod, 'exact');
  assert.equal(first.status, 'confirming');
  assert.ok(first.lastAttemptAt.getTime() >= firstCandidateReadyAt);
  assert.equal(first.recognizedAt, null);
  assert.equal(first.lastTaskId, resumed.id);
  await repository.update({ jellyfinItemId: id(1) }, { parsedName: '已确认片名' });
  const [original, sequel] = await Promise.all([id(2), id(54)].map(jellyfinItemId => repository.findOneBy({ jellyfinItemId })));
  assert.deepEqual([original, sequel].map(row => [row.sourceName, row.parsedYear]), [[originalMovie, 1987], [sequelMovie, 1990]]);
  const dayMs = 24 * 60 * 60 * 1000;
  await repository.update({ jellyfinItemId: id(54) }, {
    status: 'retry', sourceName: movieCollection, lastAttemptAt: new Date(Date.now() - dayMs),
  });
  await repository.update({ jellyfinItemId: id(55) }, { status: 'retry', lastAttemptAt: null });
  items.pop();
  items.splice(2, 0, item(56, boundary));
  scans.length = 0;
  retryLookups.length = 0;
  failingSubmit = id(54);
  await api(path, 'POST');
  const incremental = await done();
  assert.deepEqual([incremental.registered, incremental.recognized, incremental.removed], [1, 0, 1]);
  assert.deepEqual(scans, [0, 0]);
  assert.deepEqual(retryLookups, [[id(54), id(55), id(56)]]);
  const failed = await waitForRecord(54, row => row.status === 'retry');
  assert.equal(failed.status, 'retry');
  assert.match(failed.message, /403/);
  assert.equal(failed.lastTaskId, incremental.id);
  const removed = await repository.findOneBy({ jellyfinItemId: id(55) });
  assert.equal(removed.status, 'removed');
  assert.equal(removed.lastTaskId, resumed.id);
  const uncertain = await waitForRecord(56, row => row.message.includes('请求结果未确认'));
  assert.equal(uncertain.status, 'confirming');
  assert.equal(uncertain.matchMethod, 'ai');
  const retries = await api(recordsPath + '?status=retry&limit=1');
  assert.equal(retries.code, 200);
  assert.equal(retries.data.total, 1);
  assert.deepEqual(retries.data.items.map(row => row.jellyfinItemId), [id(54)]);
  const confirmingPage = await api(recordsPath + '?status=confirming&offset=1&limit=1');
  assert.equal(confirmingPage.data.total, 54);
  assert.equal(confirmingPage.data.items.length, 1);
  assert.equal(confirmingPage.data.items[0].status, 'confirming');
  assert.deepEqual((await api(recordsPath + '?status=pending')).data, { items: [], total: 0 });
  assert.equal((await api(recordsPath + '?status=invalid')).code, 1400);

  items.unshift(item(57, '2026-12-11T14:20:00.1230002Z'));
  await api(path, 'POST');
  assert.equal((await done()).registered, 1);
  assert.equal(JSON.parse(await redis.get(progressKey)).boundary.addedAt, '2026-12-11T14:20:00.1230002Z');
  assert.equal((await repository.findOneBy({ jellyfinItemId: id(57) })).status, 'retry');
  assert.ok(!applies.includes(id(57)));
  allowAmbiguousChoice = true;
  failingSubmit = undefined;
  const almostDue = new Date(Date.now() - dayMs + 60_000);
  await repository.update({ jellyfinItemId: id(57) }, { lastAttemptAt: almostDue });
  const lastTaskBeforeCooldown = (await repository.findOneBy({ jellyfinItemId: id(57) })).lastTaskId;
  retryLookups.length = 0;
  const library = (await api('libraries')).data.items[0];
  const recognition = app.get(MediaRecognitionService);
  const client = await app.get(JellyfinService).connect();
  const completedJob = { id: randomUUID(), torrentHash: '2'.repeat(40), receivedAt: Date.now() - 45000,
    checkAfter: Date.now(), attempts: 0 };
  const focused = await recognition.checkCompleted(library, client, completedJob, [
    { id: id(57), addedAt: items[0].DateCreated, path: items[0].Path },
  ]);
  assert.deepEqual([focused.recognized, focused.retry], [0, 0]);
  assert.deepEqual(retryLookups, []);
  const stillCooling = await repository.findOneBy({ jellyfinItemId: id(57) });
  assert.equal(stillCooling.status, 'retry');
  assert.equal(stillCooling.lastAttemptAt.getTime(), almostDue.getTime());
  assert.equal(stillCooling.lastTaskId, lastTaskBeforeCooldown);

  await redis.delete(progressKey);
  await api(path, 'POST');
  const retried = await done();
  assert.equal(retried.registered, 0);
  assert.equal(retried.recognized, 0);
  const unchanged = await repository.findOneBy({ jellyfinItemId: id(1) });
  assert.equal(unchanged.status, 'confirming');
  assert.equal(unchanged.parsedName, '已确认片名');
  assert.equal(unchanged.lastTaskId, resumed.id);
  const submittedAfterRetry = await repository.findOneBy({ jellyfinItemId: id(54) });
  assert.equal(submittedAfterRetry.status, 'confirming');
  assert.equal(submittedAfterRetry.sourceName, sequelMovie);
  assert.equal(submittedAfterRetry.parsedYear, 1990);
  assert.equal(submittedAfterRetry.lastTaskId, retried.id);
  const retriedWithoutCooldown = await repository.findOneBy({ jellyfinItemId: id(57) });
  assert.equal(retriedWithoutCooldown.status, 'confirming');
  assert.equal(retriedWithoutCooldown.lastTaskId, retried.id);
  assert.equal(applies.filter(itemId => itemId === id(1)).length, 1);
  assert.equal(await repository.count(), 57);

  // A completed download can point to an old-dated file below the incremental boundary.
  const older = item(58, '2025-10-01T10:00:00.0000000Z');
  items.push(older);
  const olderJob = { ...completedJob, id: randomUUID(), torrentHash: '3'.repeat(40) };
  scans.length = 0;
  const completed = await recognition.checkCompleted(library, client, olderJob,
    [{ id: older.Id, addedAt: older.DateCreated, path: older.Path }]);
  assert.deepEqual([completed.trigger, completed.status, completed.registered, completed.recognized], ['completed', 'completed', 1, 0]);
  assert.deepEqual(scans, [0, 0]);
  const disconnected = await waitForRecord(58, row => row.message.includes('请求结果未确认'));
  assert.equal(disconnected.status, 'confirming');
  assert.equal(disconnected.lastTaskId, olderJob.id);

  const seriesPath = 'libraries/' + seriesLibraryId + '/check';
  assert.equal((await api(seriesPath, 'POST')).code, 200);
  assert.equal((await done(seriesPath)).recognized, 0);
  assert.equal((await repository.findOneBy({ jellyfinItemId: seriesItem.Id })).status, 'confirming');
  assert.equal((await repository.findOneBy({ jellyfinItemId: seriesItem.Id })).sourceName, '古乐风华录.2026');

  const createdAt = day => new Date(Date.UTC(2026, 0, day));
  await repository.update({ jellyfinLibraryId: movieLibraryId }, { createdAt: createdAt(1) });
  await repository.update({ jellyfinLibraryId: movieLibraryId, status: 'confirming' }, { status: 'recognized' });
  for (const [number, status, day] of [
    [2, 'retry', 2], [3, 'pending', 3], [4, 'processing', 4],
    [5, 'recognized', 5], [6, 'removed', 6], [7, 'recognized', 4], [8, 'confirming', 1],
  ]) {
    await repository.update({ jellyfinItemId: id(number) }, { status, createdAt: createdAt(day) });
  }
  const total = await repository.countBy({ jellyfinLibraryId: movieLibraryId });
  const recordIds = response => response.data.items.map(row => row.jellyfinItemId);
  const firstPage = await api(recordsPath + '?limit=4');
  assert.equal(firstPage.data.total, total);
  assert.deepEqual(recordIds(firstPage), [4, 3, 2, 8].map(id));
  assert.deepEqual(recordIds(await api(recordsPath + '?offset=4&limit=2')), [5, 7].map(id));
  assert.deepEqual(recordIds(await api(recordsPath + '?offset=' + (total - 2) + '&limit=2')), [6, 55].map(id));
  assert.deepEqual(recordIds(await api(recordsPath + '?status=recognized&limit=2')), [5, 7].map(id));
  for (const number of [2, 3, 4]) {
    await repository.update({ jellyfinItemId: id(number) }, { status: 'recognized' });
  }

  const firstBilingualId = 60;
  const fixtureDate = '2026-12-12T12:00:00Z';
  const bilingualItems = [...bilingualTitles.keys()].map((title, index) => ({
    ...item(firstBilingualId + index, fixtureDate), Path: `/movies/Bilingual/${title}.mkv`,
  }));
  items.unshift(...bilingualItems);
  failingSubmit = id(64);
  assert.equal((await api(path, 'POST')).code, 200);
  const bilingualTask = await done();
  assert.deepEqual([bilingualTask.registered, bilingualTask.recognized, bilingualTask.retry], [7, 0, 3]);
  const searched = number => searches.filter(([itemId]) => itemId === id(number)).map(([, name, year]) => [name, year]);
  assert.deepEqual(searched(60), [['海边影院', 2024]]);
  assert.deepEqual(searched(61), [['午夜剧场', 2024], ['Midnight Theater', 2024]]);
  assert.deepEqual(searched(62), [['雾中桥', 2024], ['Bridge in the Fog', 2024]]);
  assert.deepEqual(searched(63), [['远山', 2024], ['Distant Hills', 2024]]);
  assert.deepEqual(searched(64), [['归途', 2024]]);
  assert.deepEqual(searched(2), [[originalMovie, 1987]]);
  for (const [number, expectedName] of [[60, '海边影院'], [61, 'Midnight Theater'], [62, 'Bridge in the Fog']]) {
    const record = await repository.findOneBy({ jellyfinItemId: id(number) });
    assert.equal(record.status, 'confirming');
    assert.equal(record.parsedName, expectedName);
    assert.equal(applies.filter(itemId => itemId === id(number)).length, 1);
  }
  const unmatched = await repository.findOneBy({ jellyfinItemId: id(63) });
  assert.equal(unmatched.status, 'retry');
  assert.match(unmatched.message, /中文.*英文/u);
  assert.ok(!applies.includes(id(63)));
  const submissionFailure = await waitForRecord(64, row => row.status === 'retry');
  assert.equal(submissionFailure.status, 'retry');
  assert.match(submissionFailure.message, /403/);

  const ttl = 30 * 24 * 60 * 60;
  const cachedNameKey = titleCacheKey('远山 Distant Hills');
  const emptyNameKey = titleCacheKey('2160p.WEB-DL.H265');
  assert.deepEqual(JSON.parse(await redis.get(cachedNameKey)), { nameZh: '远山', nameEn: 'Distant Hills', year: 2024 });
  const remaining = await redis.evaluate("return redis.call('TTL', KEYS[1])", [cachedNameKey]);
  assert.ok(remaining > ttl - 10 && remaining <= ttl);
  assert.equal(await redis.get(emptyNameKey), null);
  assert.equal(await redis.get(titleCacheKey('Uncached Movie')), null);
  await redis.evaluate("return redis.call('EXPIRE', KEYS[1], 3600)", [cachedNameKey]);
  await redis.evaluate("return redis.call('EXPIRE', KEYS[1], 0)", [titleCacheKey('归途 Way Home')]);
  await repository.update([id(63), id(64), id(65), id(66)], { lastAttemptAt: new Date(Date.now() - dayMs) });
  parses.length = 0;
  searches.length = 0;
  failTitleRequest = false;
  failingSubmit = undefined;
  assert.equal((await api(path, 'POST')).code, 200);
  const cachedRetry = await done();
  assert.deepEqual([cachedRetry.recognized, cachedRetry.retry], [0, 2]);
  assert.deepEqual(parses, ['归途 Way Home', '2160p.WEB-DL.H265', 'Uncached Movie']);
  assert.deepEqual(searched(63), [['远山', 2024], ['Distant Hills', 2024]]);
  assert.equal(await redis.get(emptyNameKey), null);
  const remainingAfterRetry = await redis.evaluate("return redis.call('TTL', KEYS[1])", [cachedNameKey]);
  assert.ok(remainingAfterRetry > 3590 && remainingAfterRetry <= 3600);

  const movedMovie = { ...item(67, '2026-12-12T12:01:00Z'), Path: '/movies/Another Folder/远山 Distant Hills.mp4' };
  items.unshift(movedMovie);
  parses.length = 0;
  assert.equal((await api(path, 'POST')).code, 200);
  const movedCheck = await done();
  assert.deepEqual([movedCheck.registered, movedCheck.retry], [1, 1]);
  assert.deepEqual(parses, []);
  assert.deepEqual(searched(67), [['远山', 2024], ['Distant Hills', 2024]]);

  const matcher = app.get(MediaRecognitionMatcherService);
  await matcher.parse('远山 Distant Hills', 'series');
  assert.deepEqual(parses, ['远山 Distant Hills']);

  const identifyPath = number => `libraries/${movieLibraryId}/records/${id(number)}/identify`;
  const path63 = identifyPath(63);
  assert.equal((await api(path63, 'GET', null)).code, 1401);
  const fields = await api(path63);
  assert.equal(fields.code, 200);
  assert.deepEqual(fields.data, { name: '远山', nameEn: 'Distant Hills', year: 2024 });
  assert.equal((await api(path63 + '/search', 'POST', adminToken, { name: '', year: null })).code, 1400);
  assert.deepEqual((await api(path63 + '/search', 'POST', adminToken, { name: '远山', year: null })).data.items, []);
  const searchedCandidates = await api(path63 + '/search', 'POST', adminToken, { name: '手动搜索', year: 2024 });
  assert.equal(searchedCandidates.code, 200);
  const { searchId, items: candidates } = searchedCandidates.data;
  const searchKey = `media-recognition:manual:${movieLibraryId}:${id(63)}:${searchId}`;
  redisKeys.push(searchKey);
  assert.deepEqual(candidates.map(candidate => [candidate.name, candidate.year, candidate.providerIds.Tmdb, candidate.posterUrl]), [
    ['旧版候选', 1986, '111', null], ['正确候选', 2024, '222', 'https://image.tmdb.org/t/p/original/poster-222.jpg'],
  ]);
  assert.ok(candidates.every(candidate => !('raw' in candidate)));
  const confirmBody = { searchId, candidateIndex: 1 };
  assert.equal((await api(path63 + '/confirm', 'POST', adminToken, { ...confirmBody, candidateIndex: 2 })).code, 1400);
  assert.equal((await api(identifyPath(67) + '/confirm', 'POST', adminToken, confirmBody)).code, 1409);
  const libraryLockKey = 'media-recognition:lock:' + movieLibraryId;
  await redis.set(libraryLockKey, 'background-check', 60);
  assert.equal((await api(path63 + '/confirm', 'POST', adminToken, confirmBody)).code, 1409);
  assert.ok(!applies.includes(id(63)));
  await redis.delete(libraryLockKey);
  const manual = await api(path63 + '/confirm', 'POST', adminToken, confirmBody);
  assert.equal(manual.code, 200);
  assert.equal(manual.data.status, 'processing');
  assert.equal((await repository.findOneBy({ jellyfinItemId: id(63) })).status, 'processing');
  assert.ok(!applies.includes(id(63)));
  assert.equal((await api(path63 + '/confirm', 'POST', adminToken, confirmBody)).code, 1409);
  redisKeys.push(completionJobsKey, completionDueKey, manualDueKey, completionHistoryKey);
  let automaticRequests = 0;
  const queue = new MediaRecognitionCompletionService(redis, app.get(DatabaseService), { connect: async () => {
    automaticRequests++;
    return { torrents: async () => [] };
  } }, app.get(JellyfinService), recognition);
  const automaticHash = '9'.repeat(40);
  await redis.evaluate(scheduleMediaCompletion, [completionJobsKey, completionDueKey], [
    automaticHash, JSON.stringify({ id: randomUUID(), torrentHash: automaticHash, receivedAt: Date.now(), attempts: 0 }), '0',
  ]);
  assert.equal(await redis.evaluate("return redis.call('HLEN', KEYS[1])", [completionJobsKey]), 2);
  let entered;
  let release;
  const applying = new Promise(resolve => { entered = resolve; });
  const heldApply = new Promise(resolve => { release = resolve; });
  waitForApply = number => {
    assert.equal(number, id(63));
    entered();
    return heldApply;
  };
  const manualWorkerStartedAt = Date.now();
  const worker = queue.runOnce();
  try {
    assert.equal(await worker, true);
    await applying;
    assert.equal(automaticRequests, 0);
    assert.equal((await repository.findOneBy({ jellyfinItemId: id(63) })).status, 'confirming');
    assert.deepEqual((await queue.recent()).items, []);
    assert.equal(await queue.runOnce(), true);
    assert.equal(automaticRequests, 1);
  } finally {
    release();
    await worker;
    waitForApply = undefined;
  }
  const manuallyRecognized = await repository.findOneBy({ jellyfinItemId: id(63) });
  assert.equal(manuallyRecognized.status, 'confirming');
  assert.ok(manuallyRecognized.lastAttemptAt.getTime() >= manualWorkerStartedAt);
  assert.equal(manuallyRecognized.recognizedAt, null);
  assert.equal(manuallyRecognized.matchMethod, 'manual');
  assert.equal(manuallyRecognized.selectedCandidate.providerIds.Tmdb, '222');
  assert.equal(manuallyRecognized.parsedName, '手动搜索');
  assert.equal(manuallyRecognized.lastTaskId, cachedRetry.id);
  assert.equal((await api(path63 + '/confirm', 'POST', adminToken, confirmBody)).code, 1409);
  assert.equal(applies.filter(itemId => itemId === id(63)).length, 1);

  const path67 = identifyPath(67);
  const anotherSearch = (await api(path67 + '/search', 'POST', adminToken, { name: '手动搜索', year: 2024 })).data;
  const anotherKey = `media-recognition:manual:${movieLibraryId}:${id(67)}:${anotherSearch.searchId}`;
  redisKeys.push(anotherKey);
  await redis.delete(anotherKey);
  assert.equal((await api(path67 + '/confirm', 'POST', adminToken, { searchId: anotherSearch.searchId, candidateIndex: 0 })).code, 1409);
  const freshSearch = (await api(path67 + '/search', 'POST', adminToken, { name: '手动搜索', year: 2024 })).data;
  redisKeys.push(`media-recognition:manual:${movieLibraryId}:${id(67)}:${freshSearch.searchId}`);
  failingSubmit = id(67);
  const failedConfirmation = await api(path67 + '/confirm', 'POST', adminToken, { searchId: freshSearch.searchId, candidateIndex: 0 });
  assert.equal(failedConfirmation.code, 200);
  assert.equal(failedConfirmation.data.status, 'processing');
  await queue.runOnce();
  const stillRetry = await waitForRecord(67, row => row.status === 'retry');
  assert.equal(stillRetry.status, 'retry');
  assert.match(stillRetry.message, /403/);

  const lostSearch = (await api(path67 + '/search', 'POST', adminToken, { name: '手动搜索', year: 2024 })).data;
  assert.equal((await api(path67 + '/confirm', 'POST', adminToken, { searchId: lostSearch.searchId, candidateIndex: 0 })).data.status, 'processing');
  await redis.evaluate("return redis.call('HDEL', KEYS[1], ARGV[1])", [completionJobsKey], [manualRecognitionMember(movieLibraryId, id(67))]);
  assert.equal((await api(path, 'POST')).code, 200);
  await done();
  const recoveredManual = await repository.findOneBy({ jellyfinItemId: id(67) });
  assert.equal(recoveredManual.status, 'retry');
  assert.match(recoveredManual.message, /手动.*重新/);
  assert.equal(applies.filter(itemId => itemId === id(67)).length, 1);
  await queue.runOnce();

  const submittedRecently = new Date(Date.now() - 10 * 60_000);
  const submittedBeforeDeadline = new Date(Date.now() - 25 * 60_000);
  const expectedCandidate = { name: '正确候选', year: 2024, providerIds: { Tmdb: '222', Imdb: 'tt222' } };
  const cases = [
    [10, submittedBeforeDeadline, { TMDB: '222', Imdb: 'tt222' }],
    [11, submittedRecently, { Tmdb: 'different' }],
    [12, submittedBeforeDeadline, { Tmdb: '222', Imdb: 'ttOther' }],
    [13, submittedBeforeDeadline, { Tvdb: '777' }],
    [14, submittedRecently, { Tmdb: '222' }],
  ];
  for (const [number, lastAttemptAt, providerIds] of cases) {
    confirmationProviderIds.set(id(number), providerIds);
    await repository.update({ jellyfinItemId: id(number) }, {
      status: 'confirming', lastAttemptAt, selectedCandidate: expectedCandidate, recognizedAt: null,
    });
  }
  const countsBeforeConfirmation = [parses.length, searches.length, applies.length];
  await api(path, 'POST');
  const confirmedCheck = await done();
  assert.deepEqual([confirmedCheck.recognized, confirmedCheck.retry], [2, 2]);
  assert.deepEqual([parses.length, searches.length, applies.length], countsBeforeConfirmation);
  for (const [number, status] of [[10, 'recognized'], [11, 'confirming'], [12, 'retry'], [13, 'retry'], [14, 'recognized']]) {
    const row = await repository.findOneBy({ jellyfinItemId: id(number) });
    assert.equal(row.status, status);
    if (status === 'recognized') {
      assert.ok(row.recognizedAt.getTime() > row.lastAttemptAt.getTime());
      assert.equal(row.lastTaskId, confirmedCheck.id);
    } else {
      assert.equal(row.recognizedAt, null);
      if (status === 'retry') assert.match(row.message, /未匹配/);
    }
  }
  assert.ok(confirmationLookups.some(ids => [10, 11, 12, 13, 14].every(number => ids.includes(id(number)))));

  await repository.update({ jellyfinItemId: seriesItem.Id }, { lastAttemptAt: submittedBeforeDeadline });
  failConfirmationRead = true;
  try {
    const seriesLibrary = (await api('libraries')).data.items.find(entry => entry.id === seriesLibraryId);
    const unavailable = await recognition.checkCompleted(seriesLibrary, client, { ...completedJob, id: randomUUID() },
      [{ id: seriesItem.Id, addedAt: seriesItem.DateCreated, path: seriesItem.Path }]);
    assert.equal(unavailable.status, 'completed');
    assert.equal(unavailable.retry, 1);
    const row = await repository.findOneBy({ jellyfinItemId: seriesItem.Id });
    assert.equal(row.status, 'retry');
    assert.match(row.message, /暂无法读取/);
  } finally {
    failConfirmationRead = false;
  }

  confirmationProviderIds.set(id(11), { Tmdb: '222' });
  const nextCompletion = await recognition.checkCompleted(library, client, { ...completedJob, id: randomUUID() },
    [{ id: id(58), addedAt: older.DateCreated, path: older.Path }]);
  assert.equal(nextCompletion.recognized, 1);
  assert.equal((await repository.findOneBy({ jellyfinItemId: id(11) })).status, 'recognized');

  // An older submission can finish after timeout. Reuse it before either automatic or manual submission.
  confirmationProviderIds.set(id(13), { Tmdb: '222', Imdb: 'tt222' });
  await repository.update({ jellyfinItemId: id(13) }, { lastAttemptAt: new Date(Date.now() - dayMs) });
  await api(path, 'POST');
  assert.equal((await done()).recognized, 1);
  assert.equal((await repository.findOneBy({ jellyfinItemId: id(13) })).status, 'recognized');

  confirmationProviderIds.set(id(12), { Tmdb: '222', Imdb: 'tt222' });
  const path12 = identifyPath(12);
  const manualRetry = (await api(path12 + '/search', 'POST', adminToken, { name: '手动搜索', year: 2024 })).data;
  assert.equal((await api(path12 + '/confirm', 'POST', adminToken, { searchId: manualRetry.searchId, candidateIndex: 1 })).code, 200);
  assert.equal(await queue.runOnce(), true);
  assert.equal((await repository.findOneBy({ jellyfinItemId: id(12) })).status, 'recognized');
  assert.deepEqual([parses.length, applies.length], [countsBeforeConfirmation[0], countsBeforeConfirmation[2]]);

  const laterSeasonFixtures = [
    [101, '碰撞搜查线.Crash.S02.2026', { nameZh: '碰撞搜查线', nameEn: 'Crash', seasonNumber: '01' }, 'title'],
    [102, 'Crash.S02.2024', { nameZh: null, nameEn: 'Crash' }, null],
    [103, '冒险之旅.Adventure.S02.2026', { nameZh: '冒险之旅', nameEn: 'Adventure' }, 'title'],
    [104, '你好，星期六2026.H!6.S05.2022', { nameZh: '你好，星期六', nameEn: 'Hello Saturday' }, 'title'],
    [105, 'First Season S01', { nameZh: null, nameEn: 'First Season', seasonNumber: '05' }, 'exact'],
    [106, 'Initial.D.Fifth.Stage.2012.1080p.BluRay.DTS.x265-10bit-HDS',
      { nameZh: '头文字D', nameEn: 'Initial D', seasonNumber: '05' }, 'title'],
    [107, 'Conflicting Season S01-S02', { nameZh: null, nameEn: 'Conflicting Season', seasonNumber: '02' }, 'exact'],
    [108, 'Unknown Season Show', { nameZh: null, nameEn: 'Unknown Season Show' }, 'exact'],
  ];
  for (const [number, source, names] of laterSeasonFixtures) {
    bilingualTitles.set(source, names);
    series.unshift({ Id: id(number), DateCreated: '2026-12-13T00:00:00.0000000Z', Path: '/shows/' + source });
  }
  await api(seriesPath, 'POST');
  assert.equal((await done(seriesPath)).status, 'completed');
  for (const [number, , , method] of laterSeasonFixtures) {
    const row = await repository.findOneBy({ jellyfinItemId: id(number) });
    assert.equal(row.status, method ? 'confirming' : 'retry');
    const queries = searches.filter(([itemId]) => itemId === id(number));
    assert.ok(queries.length);
    assert.ok(queries.every(([, , , hasYear]) => hasYear === (method === 'exact')));
    if (method) assert.equal(row.matchMethod, method);
    else {
      assert.match(row.message, /多部同名/);
      assert.ok(!applies.includes(id(number)));
    }
  }
  assert.equal((await repository.findOneBy({ jellyfinItemId: id(103) })).parsedName, 'Adventure');
  const fifthStage = await repository.findOneBy({ jellyfinItemId: id(106) });
  assert.equal(fifthStage.parsedYear, 2012);
  assert.equal(fifthStage.selectedCandidate.year, 1998);
  assert.equal(parses.filter(source => source === laterSeasonFixtures[5][1]).length, 1);
});

test('clearRemoved physically deletes only removed records in the target library and respects the library lock', async () => {
  const libA = 'a'.repeat(32);
  const libB = 'b'.repeat(32);
  const rows = [
    { jellyfinItemId: '1'.repeat(32), jellyfinLibraryId: libA, status: 'removed', createdAt: new Date('2026-12-10T00:00:00Z') },
    { jellyfinItemId: '2'.repeat(32), jellyfinLibraryId: libA, status: 'removed', createdAt: new Date('2026-12-11T00:00:00Z') },
    { jellyfinItemId: '3'.repeat(32), jellyfinLibraryId: libA, status: 'recognized', createdAt: new Date('2026-12-12T00:00:00Z') },
    { jellyfinItemId: '4'.repeat(32), jellyfinLibraryId: libB, status: 'removed', createdAt: new Date('2026-12-13T00:00:00Z') },
  ];
  const locks = new Map();

  const repository = {
    createQueryBuilder: () => {
      const filters = {};
      const builder = {
        where: (_sql, params) => { Object.assign(filters, params); return builder; },
        andWhere: (_sql, params) => { Object.assign(filters, params); return builder; },
        orderBy: () => builder,
        addOrderBy: () => builder,
        skip: () => builder,
        take: () => builder,
        getManyAndCount: async () => {
          const matched = rows.filter(row => row.jellyfinLibraryId === filters.jellyfinLibraryId
            && (!filters.status || row.status === filters.status));
          return [matched, matched.length];
        },
      };
      return builder;
    },
    countBy: async criteria => rows.filter(row => row.jellyfinLibraryId === criteria.jellyfinLibraryId && row.status === criteria.status).length,
    delete: async criteria => {
      let affected = 0;
      for (let i = rows.length - 1; i >= 0; i--) {
        if (rows[i].jellyfinLibraryId === criteria.jellyfinLibraryId && rows[i].status === criteria.status) {
          rows.splice(i, 1);
          affected++;
        }
      }
      return { affected };
    },
  };

  const redis = {
    evaluate: async (script, [key], args) => {
      if (script.includes("'NX'")) {
        if (locks.has(key)) return null;
        locks.set(key, args[0]);
        return 'OK';
      }
      if (script.includes("'DEL'")) {
        if (locks.get(key) === args[0]) { locks.delete(key); return 1; }
        return 0;
      }
      return 0;
    },
  };

  const service = new MediaRecognitionService(
    {},
    { getRepository: async () => repository },
    redis,
    {},
    {},
  );
  const controller = new MediaRecognitionController(service, {});

  assert.throws(() => controller.clearRemoved('not-a-guid'), /无效/);

  const beforeAll = await service.records(libA, 0, 20);
  assert.equal(beforeAll.total, 3);
  assert.equal(beforeAll.removedTotal, 2);
  const beforeRemoved = await service.records(libA, 0, 20, 'removed');
  assert.equal(beforeRemoved.total, 2);
  assert.equal(beforeRemoved.removedTotal, 2);

  // 库级识别锁被占用时拒绝清理（1409 冲突）。
  locks.set('media-recognition:lock:' + libA, 'active-check-task');
  await assert.rejects(() => controller.clearRemoved(libA), /正在处理识别/);
  locks.delete('media-recognition:lock:' + libA);

  // 仅物理删除目标库的 removed 记录，不影响同库已识别记录及其他库。
  assert.deepEqual(await controller.clearRemoved(libA), { deleted: 2 });
  assert.equal(locks.has('media-recognition:lock:' + libA), false);
  assert.deepEqual(rows.map(row => [row.jellyfinLibraryId, row.status]), [
    [libA, 'recognized'],
    [libB, 'removed'],
  ]);

  const afterAll = await service.records(libA, 0, 20);
  assert.equal(afterAll.total, 1);
  assert.equal(afterAll.removedTotal, 0);

  // 再次清理保持幂等，返回 deleted: 0。
  assert.deepEqual(await controller.clearRemoved(libA), { deleted: 0 });
});

test('records search validates keyword, escapes LIKE wildcards, filters across fields, and preserves library removedTotal', async () => {
  const libA = 'c'.repeat(32);
  const captured = [];
  const rows = [
    {
      jellyfinItemId: '1'.repeat(32), jellyfinLibraryId: libA, status: 'recognized',
      sourceName: 'North.Shore.S01.2026', parsedName: '北海岸', selectedCandidate: { name: '北海岸', year: 2026, providerIds: {} },
    },
    {
      jellyfinItemId: '2'.repeat(32), jellyfinLibraryId: libA, status: 'removed',
      sourceName: '100%_Match\\Demo', parsedName: null, selectedCandidate: null,
    },
    {
      jellyfinItemId: '3'.repeat(32), jellyfinLibraryId: libA, status: 'removed',
      sourceName: 'Other.Show.S01.2025', parsedName: '其他剧', selectedCandidate: null,
    },
  ];

  const repository = {
    createQueryBuilder: () => {
      const filters = {};
      const builder = {
        where: (_sql, params) => { Object.assign(filters, params); return builder; },
        andWhere: (sql, params) => {
          Object.assign(filters, params);
          if (params?.pattern !== undefined) captured.push({ sql, pattern: params.pattern });
          return builder;
        },
        orderBy: () => builder,
        addOrderBy: () => builder,
        skip: () => builder,
        take: () => builder,
        getManyAndCount: async () => {
          let matched = rows.filter(row => row.jellyfinLibraryId === filters.jellyfinLibraryId
            && (!filters.status || row.status === filters.status));
          if (filters.pattern) {
            const raw = filters.pattern.slice(1, -1).replace(/\\([%_\\])/gu, '$1');
            matched = matched.filter(row =>
              (row.sourceName ?? '').toLowerCase().includes(raw)
              || (row.parsedName ?? '').toLowerCase().includes(raw)
              || JSON.stringify(row.selectedCandidate ?? '').toLowerCase().includes(raw));
          }
          return [matched, matched.length];
        },
      };
      return builder;
    },
    countBy: async criteria => rows.filter(row => row.jellyfinLibraryId === criteria.jellyfinLibraryId && row.status === criteria.status).length,
  };

  const service = new MediaRecognitionService({}, { getRepository: async () => repository }, {}, {}, {});
  const controller = new MediaRecognitionController(service, {});

  assert.throws(() => controller.records(libA, 0, 20, undefined, 'a'.repeat(201)), /200/);
  assert.throws(() => controller.records(libA, 0, 20, undefined, 123), /无效/);

  const wild = await controller.records(libA, 0, 20, 'removed', '  100%_Match\\  ');
  assert.equal(wild.total, 1);
  // 即使按关键词筛出 1 条 removed，removedTotal 仍反映当前库全部已移除记录总数（2 条）。
  assert.equal(wild.removedTotal, 2);
  assert.equal(captured.at(-1).pattern, '%100\\%\\_match\\\\%');
  assert.match(captured.at(-1).sql, /ESCAPE/);

  const zhHit = await controller.records(libA, 0, 20, undefined, '北海岸');
  assert.equal(zhHit.total, 1);
  assert.equal(zhHit.items[0].jellyfinItemId, '1'.repeat(32));
  assert.equal(zhHit.removedTotal, 2);
});

test('recognized poster endpoint proxies Jellyfin primary image, enforces library/status ownership, and maps 404/errors cleanly', async t => {
  const { JellyfinClient } = require('../src/service/jellyfin.service');
  const libA = 'a'.repeat(32);
  const libB = 'b'.repeat(32);
  const itemOk = '1'.repeat(32);
  const itemMissing = '2'.repeat(32);
  const itemSvg = '3'.repeat(32);
  const itemRetry = '4'.repeat(32);
  const itemBroken = '5'.repeat(32);
  const sampleJpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]);

  const mockServer = createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    assert.equal(req.headers['x-emby-token'], undefined);
    assert.equal(req.headers.authorization, jellyfinAuthHeader('jf-secret-key'));
    if (url.pathname === `/Items/${itemOk}/Images/Primary`) {
      assert.equal(url.searchParams.get('fillWidth'), '360');
      assert.equal(url.searchParams.get('quality'), '90');
      res.writeHead(200, { 'Content-Type': 'image/jpeg; charset=binary' }).end(sampleJpeg);
      return;
    }
    if (url.pathname === `/Items/${itemMissing}/Images/Primary`) {
      res.writeHead(404).end();
      return;
    }
    if (url.pathname === `/Items/${itemSvg}/Images/Primary`) {
      res.writeHead(200, { 'Content-Type': 'image/svg+xml' }).end('<svg/>');
      return;
    }
    if (url.pathname === `/Items/${itemBroken}/Images/Primary`) {
      res.writeHead(500).end();
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise(resolve => mockServer.listen(0, '127.0.0.1', resolve));
  t.after(() => mockServer.close());

  const client = new JellyfinClient(`http://127.0.0.1:${mockServer.address().port}`, 'jf-secret-key');
  const rows = [
    { jellyfinLibraryId: libA, jellyfinItemId: itemOk, status: 'recognized' },
    { jellyfinLibraryId: libA, jellyfinItemId: itemMissing, status: 'recognized' },
    { jellyfinLibraryId: libA, jellyfinItemId: itemSvg, status: 'recognized' },
    { jellyfinLibraryId: libA, jellyfinItemId: itemRetry, status: 'retry' },
    { jellyfinLibraryId: libA, jellyfinItemId: itemBroken, status: 'recognized' },
  ];
  const repository = {
    findOneBy: async where => rows.find(row =>
      row.jellyfinLibraryId === where.jellyfinLibraryId && row.jellyfinItemId === where.jellyfinItemId) ?? null,
  };
  const service = new MediaRecognitionService(
    { connect: async () => client },
    { getRepository: async () => repository },
    {}, {}, {},
  );
  const controller = new MediaRecognitionController(service, {});

  const makeRes = () => {
    const headers = new Map();
    return {
      statusCode: 0,
      body: null,
      headers,
      status(code) { this.statusCode = code; return this; },
      setHeader(name, value) { headers.set(name.toLowerCase(), value); return this; },
      send(payload) { this.body = payload; return this; },
      end() { return this; },
    };
  };

  // 1. 已识别且 Jellyfin 有主海报：返回 200 二进制与缓存/安全头。
  const okRes = makeRes();
  await controller.poster(libA, itemOk, okRes);
  assert.equal(okRes.statusCode, 200);
  assert.equal(okRes.headers.get('content-type'), 'image/jpeg');
  assert.equal(okRes.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(okRes.headers.get('cache-control'), 'private, max-age=300');
  assert.deepEqual(okRes.body, sampleJpeg);

  // 2. Jellyfin 无主海报返回 404，带 no-store。
  const missingRes = makeRes();
  await controller.poster(libA, itemMissing, missingRes);
  assert.equal(missingRes.statusCode, 404);
  assert.equal(missingRes.headers.get('cache-control'), 'no-store');

  // 3. 跨库或非已识别记录均拒绝返回 404。
  const crossLibRes = makeRes();
  await controller.poster(libB, itemOk, crossLibRes);
  assert.equal(crossLibRes.statusCode, 404);
  const retryRes = makeRes();
  await controller.poster(libA, itemRetry, retryRes);
  assert.equal(retryRes.statusCode, 404);

  // 4. 上游返回 SVG（安全拦截）或 500 均映射为 503 供前端显示加载失败。
  const svgRes = makeRes();
  await controller.poster(libA, itemSvg, svgRes);
  assert.equal(svgRes.statusCode, 503);
  const brokenRes = makeRes();
  await controller.poster(libA, itemBroken, brokenRes);
  assert.equal(brokenRes.statusCode, 503);
});

test('extractDescriptionPayload, SSRF guard, and downloadRemotePoster handle PT HTML and MIME validation', async t => {
  const html = `<fieldset><legend>引用</legend>声明：免责声明</fieldset><br />
    <img alt="image" src="https://img.hdsky.me/images/2026/12/25/TpYDrd.jpg" /><br />
    * 片 &nbsp; 名 &nbsp; 大盛来了个女法医<br />
    * 剧 &nbsp; 情 &nbsp; 青石县女仵作江棠断案。<br />
    <img alt="image" src="https://img.hdsky.me/images/2022/05/27/j60gH.png" /><br />
    <b>【影片参数】</b><img src="https://img.hdsky.me/images/screen1.jpg" />`;
  const payload = extractDescriptionPayload(html);
  assert.deepEqual(payload.imageUrls, [
    'https://img.hdsky.me/images/2026/12/25/TpYDrd.jpg',
    'https://img.hdsky.me/images/2022/05/27/j60gH.png',
  ]);
  assert.equal(payload.text.includes('免责声明'), false);
  assert.ok(payload.text.includes('大盛来了个女法医'));
  assert.ok(payload.text.includes('青石县女仵作江棠断案'));

  // SSRF 防护拒绝内网与非公网地址。
  assert.equal(isPublicHttpUrl('https://img.hdsky.me/images/TpYDrd.jpg'), true);
  for (const bad of [
    'http://127.0.0.1/a.jpg', 'http://localhost/a.jpg', 'http://10.0.0.1/a.jpg',
    'http://192.168.1.10/a.jpg', 'http://169.254.169.254/latest', 'http://[::1]/a.jpg',
    'file:///etc/passwd', 'https://user:pass@img.hdsky.me/a.jpg',
  ]) {
    assert.equal(isPublicHttpUrl(bad), false, bad);
  }
  await assert.rejects(() => downloadRemotePoster('http://127.0.0.1/a.jpg'), /内网地址/);

  // 正常直连下载与格式拦截。
  const samplePng = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const origin = createServer((req, res) => {
    if (req.url === '/poster.png') {
      res.writeHead(200, { 'Content-Type': 'image/png' }).end(samplePng);
      return;
    }
    if (req.url === '/bad.html') {
      res.writeHead(200, { 'Content-Type': 'text/html' }).end('<html>not image</html>');
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise(resolve => origin.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => origin.close(resolve)));
  const originPort = origin.address().port;

  const direct = await downloadRemotePoster(`http://127.0.0.1:${originPort}/poster.png`, { allowPrivate: true });
  assert.equal(direct.contentType, 'image/png');
  assert.deepEqual(direct.buffer, samplePng);
  await assert.rejects(() => downloadRemotePoster(`http://127.0.0.1:${originPort}/bad.html`, { allowPrivate: true }), /格式不受支持/);
  await assert.rejects(() => downloadRemotePoster(`http://127.0.0.1:${originPort}/missing`, { allowPrivate: true }), /HTTP 404/);
});

test('parseRssDescription validates DeepSeek JSON and drops hallucinated poster URLs', async () => {
  let answer = {
    name: '大盛来了个女法医',
    originalTitle: 'Da Sheng Lai Le Ge Nv Fa Yi',
    productionYear: 2026,
    premiereDate: '2026-12-25',
    genres: ['悬疑', '古装', '悬疑'],
    overview: '青石县女仵作江棠断案。',
    people: [{ name: '海歌', role: 'Director' }, { name: '江棠', role: 'Actor' }],
    posterUrl: 'https://img.hdsky.me/images/2026/12/25/TpYDrd.jpg',
  };
  const matcher = new MediaRecognitionMatcherService({ json: async () => answer });
  const desc = '<img src="https://img.hdsky.me/images/2026/12/25/TpYDrd.jpg" /><br />* 片名 大盛来了个女法医';
  const parsed = await matcher.parseRssDescription({ sourceName: '大盛来了个女法医.S01.2026.Mixed', mediaType: 'series', description: desc });
  assert.deepEqual(parsed, {
    name: '大盛来了个女法医',
    originalTitle: 'Da Sheng Lai Le Ge Nv Fa Yi',
    productionYear: 2026,
    premiereDate: '2026-12-25',
    genres: ['悬疑', '古装'],
    overview: '青石县女仵作江棠断案。',
    people: [{ name: '海歌', role: 'Director' }, { name: '江棠', role: 'Actor' }],
    posterUrl: 'https://img.hdsky.me/images/2026/12/25/TpYDrd.jpg',
  });

  // 编造不在输入 imageUrls 里的海报链接会被剥离为 null。
  answer = { ...answer, posterUrl: 'https://evil.example/fake.jpg' };
  const hallucinated = await matcher.parseRssDescription({ sourceName: 'x', mediaType: 'series', description: desc });
  assert.equal(hallucinated.posterUrl, null);

  // 无法确认片名时返回 null。
  answer = { ...answer, name: null };
  assert.equal(await matcher.parseRssDescription({ sourceName: 'x', mediaType: 'series', description: desc }), null);
});

test('JellyfinClient merges item metadata with LockData, unlocks on demand, and uploads Base64 primary poster', async t => {
  const requests = [];
  const adminId = 'f'.repeat(32);
  const itemId = 'a'.repeat(32);
  let storedItem = { Id: itemId, Name: 'raw-folder', Path: '/tv/raw-folder', Tags: ['keep-me'], LockData: false };
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = Buffer.concat(chunks).toString('utf8');
    requests.push({ method: req.method, url: req.url, contentType: req.headers['content-type'], body });
    if (req.method === 'GET' && req.url === '/Users') {
      res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify([
        { Id: adminId, Name: 'admin', Policy: { IsAdministrator: true, IsDisabled: false } },
      ]));
      return;
    }
    if (req.method === 'GET' && req.url === `/Items/${itemId}?userId=${adminId}`) {
      res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(storedItem));
      return;
    }
    if (req.method === 'POST' && req.url === `/Items/${itemId}`) {
      storedItem = JSON.parse(body);
      res.writeHead(204).end();
      return;
    }
    if (req.method === 'POST' && req.url === `/Items/${itemId}/Images/Primary`) {
      res.writeHead(204).end();
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));

  const client = new JellyfinClient(`http://127.0.0.1:${server.address().port}`, 'api-key');
  await client.updateItemMetadata(itemId, {
    name: '大盛来了个女法医',
    originalTitle: 'Da Sheng',
    productionYear: 2026,
    premiereDate: '2026-12-25',
    genres: ['悬疑'],
    overview: '剧情简介',
    people: [{ name: '海歌', role: 'Director' }],
  });
  assert.equal(storedItem.Name, '大盛来了个女法医');
  assert.equal(storedItem.LockData, true);
  assert.deepEqual(storedItem.Tags, ['keep-me']);
  assert.equal(storedItem.PremiereDate, '2026-12-25T00:00:00.0000000Z');
  assert.deepEqual(storedItem.People, [{ Name: '海歌', Type: 'Director' }]);

  await client.unlockItem(itemId);
  assert.equal(storedItem.LockData, false);
  assert.deepEqual(storedItem.LockedFields, []);

  const jpg = Buffer.from([0xff, 0xd8, 0xff, 0xd9]);
  await client.uploadPrimaryPoster(itemId, { contentType: 'image/jpeg', buffer: jpg });
  const uploadReq = requests.find(r => r.url.endsWith('/Images/Primary'));
  assert.equal(uploadReq.contentType, 'image/jpeg');
  assert.equal(uploadReq.body, jpg.toString('base64'));
});

test('RSS description fallback handles series and single movies, skips movie collections, downloads posters directly without subscription proxy, and supports retryPoster and manual unlock', async t => {
  // 本地 mock 图床服务，验证海报下载直连请求且不读取 Jellyfin 订阅代理配置。
  const imageServer = createServer((req, res) => {
    if (req.url === '/ok.jpg') {
      res.writeHead(200, { 'Content-Type': 'image/jpeg' }).end(Buffer.from([0xff, 0xd8, 0xff, 0xd9]));
      return;
    }
    res.writeHead(502).end();
  });
  await new Promise(resolve => imageServer.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => imageServer.close(resolve)));
  const imageOrigin = `http://127.0.0.1:${imageServer.address().port}`;

  const seriesLib = { id: seriesLibraryId, name: '短剧', mediaType: 'series', locations: ['/tv'] };
  const movieLib = { id: movieLibraryId, name: '电影', mediaType: 'movie', locations: ['/movies'] };
  const rssMediaRows = [
    {
      id: 'rss-short-1', type: 'series', nameZh: '大盛来了个女法医', name: null, releaseYear: '2026',
      mixedDir: '大盛来了个女法医.S01.2026.Mixed', rootDir: null,
      description: `<img src="${imageOrigin}/ok.jpg" /><br />* 片名 大盛来了个女法医`,
    },
    {
      id: 'rss-short-2', type: 'series', nameZh: '帝心难藏', name: null, releaseYear: '2026',
      mixedDir: null, rootDir: '帝心难藏.Di.Xin.Nan.Cang.S01.2026',
      description: `<img src="${imageOrigin}/fail.jpg" /><br />* 片名 帝心难藏`,
    },
    {
      id: 'rss-movie-1', type: 'movie', nameZh: '青蛇轮回', name: null, releaseYear: '2026',
      mixedDir: null, rootDir: 'Qing.She.Lun.Hui.2026.1080p-HHWEB',
      description: `<img src="${imageOrigin}/ok.jpg" /><br />◎片名 青蛇轮回`,
    },
    {
      id: 'rss-movie-pack', type: 'movie', nameZh: '电锯惊魂', name: 'SAW', releaseYear: '2004,2017',
      mixedDir: null, rootDir: 'SAW.1-8.2004-2017.BluRay',
      description: `<img src="${imageOrigin}/ok.jpg" /><br />◎片名 电锯惊魂全集`,
    },
  ];
  const recognitionRows = new Map();
  const metadataWrites = [];
  const posterUploads = [];
  const unlocks = [];
  const applied = [];

  const mockDb = {
    getRepository: async entity => {
      if (entity === RssMedia) {
        return {
          find: async ({ where }) => rssMediaRows.filter(row => where.some(cond =>
            row.type === cond.type
            && ((cond.mixedDir !== undefined && row.mixedDir === cond.mixedDir)
              || (cond.rootDir !== undefined && row.rootDir === cond.rootDir)),
          )),
        };
      }
      return {
        findOneBy: async where => recognitionRows.get(where.jellyfinItemId) ?? null,
        update: async (where, changes) => {
          const row = recognitionRows.get(where.jellyfinItemId);
          if (!row) return { affected: 0 };
          Object.assign(row, changes);
          return { affected: 1 };
        },
      };
    },
  };
  let lockHolder = null;
  const mockRedis = {
    evaluate: async (script, _keys, args) => {
      if (script.includes('NX')) {
        if (lockHolder) return null;
        lockHolder = args[0];
        return 'OK';
      }
      if (script.includes('DEL')) {
        if (lockHolder === args[0]) lockHolder = null;
        return 1;
      }
      if (script.includes('PEXPIRE')) return lockHolder === args[0] ? 1 : 0;
      return 1;
    },
  };
  const configReadKeys = [];
  const mockConfigs = {
    get: async key => {
      configReadKeys.push(key);
      return {
        proxy: { host: '127.0.0.1', port: 1, username: 'unused', password: 'unused' },
      };
    },
  };
  const aiParseCalls = [];
  const candidateQueries = [];
  const mockMatcher = {
    parse: async name => {
      aiParseCalls.push(name);
      return { nameZh: '其他来源影片', nameEn: null, year: 2025, seasonNumber: null };
    },
    match: async () => ({ candidate: null, message: '未找到匹配候选' }),
    matchSingleCandidate: () => null,
    parseRssDescription: async ({ description }) => description.includes('女法医')
      ? { name: '大盛来了个女法医', originalTitle: null, productionYear: 2026, premiereDate: '2026-12-25', genres: ['悬疑'], overview: '短剧简介', people: [], posterUrl: `${imageOrigin}/ok.jpg` }
      : description.includes('青蛇轮回')
        ? { name: '青蛇轮回', originalTitle: null, productionYear: 2026, premiereDate: '2026-12-26', genres: ['爱情', '奇幻'], overview: '青蛇青冥简介', people: [], posterUrl: `${imageOrigin}/ok.jpg` }
        : { name: '帝心难藏', originalTitle: null, productionYear: 2026, premiereDate: null, genres: ['古装'], overview: '全集短剧简介', people: [], posterUrl: `${imageOrigin}/fail.jpg` },
  };
  const mockClient = {
    candidates: async (_lib, _id, name, year) => {
      candidateQueries.push({ name, year });
      return name === '帝心难藏'
        ? [{ name: '同名旧剧', year: 1999, providerIds: { Tmdb: '1' }, raw: {} }]
        : [];
    },
    mediaPaths: async ids => new Map(ids.map(itemId => [itemId, recognitionRows.get(itemId)?.path ?? null])),
    mediaProviderIds: async () => new Map(),
    updateItemMetadata: async (itemId, data) => { metadataWrites.push({ itemId, data }); },
    uploadPrimaryPoster: async (itemId, image) => { posterUploads.push({ itemId, size: image.buffer.byteLength }); },
    unlockItem: async itemId => { unlocks.push(itemId); },
    apply: async (itemId, candidate) => { applied.push({ itemId, candidate }); },
  };
  const service = new MediaRecognitionService(
    { connect: async () => mockClient },
    mockDb,
    mockRedis,
    mockConfigs,
    mockMatcher,
  );
  service.saveTask = async () => {};
  service.fetchPoster = url => downloadRemotePoster(url, { allowPrivate: true });

  // 1. 分集短剧无候选 -> 通过 mixed_dir 命中 rss_media，元数据+海报全部写入成功。
  const shortId = id(301);
  const shortRes = await service.identify(
    seriesLib, mockClient, {}, shortId, '大盛来了个女法医.S01.2026.Mixed', '/tv/大盛来了个女法医.S01.2026.Mixed', { customTag: 'keep' },
  );
  assert.equal(shortRes.status, 'rss_desc');
  assert.equal(shortRes.parsedName, '大盛来了个女法医');
  assert.equal(shortRes.extra.customTag, 'keep');
  assert.equal(shortRes.extra.metadata.posterStatus, 'uploaded');
  assert.equal(shortRes.extra.metadata.rssMediaId, 'rss-short-1');
  assert.equal(metadataWrites.length, 1);
  assert.equal(posterUploads.length, 1);

  // 2. 全集短剧存在候选但 AI 无法确认匹配 -> 通过 root_dir 命中 rss_media，海报下载 502 失败但仍标为已识别。
  const seasonShortId = id(302);
  const seasonShortRes = await service.identify(
    seriesLib, mockClient, {}, seasonShortId, '帝心难藏.Di.Xin.Nan.Cang.S01.2026', '/tv/帝心难藏.Di.Xin.Nan.Cang.S01.2026', null,
  );
  assert.equal(seasonShortRes.status, 'rss_desc');
  assert.equal(seasonShortRes.extra.metadata.posterStatus, 'failed');
  assert.match(seasonShortRes.extra.metadata.posterError, /HTTP 502/);
  assert.match(seasonShortRes.message, /海报写入失败/);

  // 3. 单部拼音电影通过 root_dir 反查 rss_media 免调 AI 直接得到「青蛇轮回」与文件名年份 2026，且远程无候选时走 RSS 简介兜底成功。
  const movieId = id(303);
  const movieRes = await service.identify(
    movieLib, mockClient, {}, movieId, 'Qing.She.Lun.Hui.2026.1080p-HHWEB', '/movies/Qing.She.Lun.Hui.2026.1080p-HHWEB/Qing.She.Lun.Hui.2026.1080p-HHWEB.mkv', null,
  );
  assert.equal(aiParseCalls.length, 0);
  assert.equal(movieRes.status, 'rss_desc');
  assert.equal(movieRes.parsedName, '青蛇轮回');
  assert.equal(movieRes.parsedYear, 2026);
  assert.equal(movieRes.extra.metadata.posterStatus, 'uploaded');
  assert.equal(movieRes.extra.metadata.rssMediaId, 'rss-movie-1');
  assert.equal(metadataWrites.length, 3);
  assert.equal(posterUploads.length, 2);

  // 3b. 跨年电影合集反查 rss_media 免调 AI，优先从具体 mkv 文件名正则提取年份 2005，且合集跳过 RSS 简介兜底防止多部串名。
  candidateQueries.length = 0;
  const packMovieId = id(304);
  const packRes = await service.identify(
    movieLib, mockClient, {}, packMovieId, 'SAW.II.2005.1080p.BluRay', '/movies/SAW.1-8.2004-2017.BluRay/SAW.II.2005.1080p.BluRay.mkv', null,
  );
  assert.equal(aiParseCalls.length, 0);
  assert.deepEqual(candidateQueries, [{ name: '电锯惊魂', year: 2005 }, { name: 'SAW', year: 2005 }]);
  assert.equal(packRes.status, 'retry');
  assert.equal(metadataWrites.length, 3);

  // 3c. 未命中 rss_media 的其他来源电影回退调用 AI 识别。
  const externalMovieId = id(305);
  await service.identify(
    movieLib, mockClient, {}, externalMovieId, 'External.Film.2025.1080p', '/movies/External.Film.2025/External.Film.2025.1080p.mkv', null,
  );
  assert.deepEqual(aiParseCalls, ['External.Film.2025.1080p']);

  // 4. 详情页 retryPoster：失败仍保留 recognized 并记录最新错误；换为可用 URL 后重试成功。
  recognitionRows.set(seasonShortId, {
    jellyfinLibraryId: seriesLibraryId, jellyfinItemId: seasonShortId, status: 'recognized', matchMethod: 'rss_desc',
    path: '/tv/帝心难藏.Di.Xin.Nan.Cang.S01.2026',
    extra: seasonShortRes.extra, message: seasonShortRes.message, recognizedAt: new Date(), lastAttemptAt: new Date(),
  });
  await assert.rejects(() => service.retryPoster(seriesLibraryId, seasonShortId), /HTTP 502/);
  assert.equal(recognitionRows.get(seasonShortId).status, 'recognized');
  assert.equal(recognitionRows.get(seasonShortId).extra.metadata.posterStatus, 'failed');

  recognitionRows.get(seasonShortId).extra.metadata.posterUrl = `${imageOrigin}/ok.jpg`;
  const retried = await service.retryPoster(seriesLibraryId, seasonShortId);
  assert.equal(retried.extra.metadata.posterStatus, 'uploaded');
  assert.equal(retried.extra.metadata.posterError, null);
  assert.equal(retried.message, '已通过 RSS 简介写入元数据与海报');
  assert.equal(posterUploads.length, 3);
  assert.deepEqual(configReadKeys, []);

  // 5. 对 rss_desc 已识别条目手动改选 TMDB 候选时先解锁 LockData 并仅移除 extra.metadata，保留 extra 其他子键。
  recognitionRows.set(shortId, {
    jellyfinLibraryId: seriesLibraryId, jellyfinItemId: shortId, status: 'processing', matchMethod: 'manual',
    path: '/tv/大盛来了个女法医.S01.2026.Mixed',
    selectedCandidate: { name: '大盛来了个女法医', year: 2026, providerIds: {} },
    extra: shortRes.extra,
  });
  lockHolder = 'tok';
  await service.applyManualJob(seriesLibraryId, shortId, {
    name: '大盛来了个女法医', year: 2026, path: '/tv/大盛来了个女法医.S01.2026.Mixed',
    candidate: { name: '大盛来了个女法医', year: 2026, providerIds: { Tmdb: '999999' }, raw: { Name: '大盛来了个女法医' } },
  }, 'lock', 'tok');
  assert.deepEqual(unlocks, [shortId]);
  assert.deepEqual(recognitionRows.get(shortId).extra, { customTag: 'keep' });
  assert.equal(applied.length, 1);
});

test('media recognition settings normalize legacy config, validate bounds, and reschedule on controller update', async () => {
  let stored = { refreshWaitSeconds: 45 };
  const configs = {
    get: async () => stored,
    update: async (_name, updater) => {
      stored = updater(stored);
      return stored;
    },
  };
  const service = new MediaRecognitionService({}, {}, {}, configs, {});
  assert.deepEqual(await service.settings(), {
    refreshWaitSeconds: 45,
    scheduledCheckEnabled: false,
    scheduledCheckIntervalMinutes: 60,
  });

  // 省略新增字段时保留既有值。
  assert.deepEqual(await service.saveSettings({ refreshWaitSeconds: 20 }), {
    refreshWaitSeconds: 20,
    scheduledCheckEnabled: false,
    scheduledCheckIntervalMinutes: 60,
  });

  // 合法开启并更新边界间隔（5 与 1440）。
  assert.deepEqual(await service.saveSettings({
    refreshWaitSeconds: 30,
    scheduledCheckEnabled: true,
    scheduledCheckIntervalMinutes: 5,
  }), {
    refreshWaitSeconds: 30,
    scheduledCheckEnabled: true,
    scheduledCheckIntervalMinutes: 5,
  });
  assert.deepEqual(await service.saveSettings({
    refreshWaitSeconds: 30,
    scheduledCheckEnabled: false,
    scheduledCheckIntervalMinutes: 1440,
  }), {
    refreshWaitSeconds: 30,
    scheduledCheckEnabled: false,
    scheduledCheckIntervalMinutes: 1440,
  });

  // 校验非法参数。
  await assert.rejects(() => service.saveSettings({ refreshWaitSeconds: 3601 }), /0 至 3600/);
  await assert.rejects(() => service.saveSettings({ refreshWaitSeconds: 30, scheduledCheckEnabled: 'yes' }), /布尔值/);
  await assert.rejects(() => service.saveSettings({ refreshWaitSeconds: 30, scheduledCheckIntervalMinutes: 4 }), /5 至 1440/);
  await assert.rejects(() => service.saveSettings({ refreshWaitSeconds: 30, scheduledCheckIntervalMinutes: 1441 }), /5 至 1440/);
  await assert.rejects(() => service.saveSettings({ refreshWaitSeconds: 30, scheduledCheckIntervalMinutes: 15.5 }), /5 至 1440/);

  // Controller 仅在保存成功时触发 reschedule。
  let reschedules = 0;
  const controller = new MediaRecognitionController(service, {}, { reschedule: async () => { reschedules++; } });
  await assert.rejects(
    () => controller.saveSettings('application/json', { refreshWaitSeconds: 30, scheduledCheckIntervalMinutes: 1 }),
    /5 至 1440/,
  );
  assert.equal(reschedules, 0);
  const saved = await controller.saveSettings('application/json', {
    refreshWaitSeconds: 30,
    scheduledCheckEnabled: true,
    scheduledCheckIntervalMinutes: 30,
  });
  assert.equal(saved.scheduledCheckEnabled, true);
  assert.equal(saved.scheduledCheckIntervalMinutes, 30);
  assert.equal(reschedules, 1);
});

test('scheduled checks enforce 24-hour retry cooldown and safely skip locked libraries', async () => {
  const queries = [];
  let returnedPage = false;
  const repository = {
    find: async options => {
      if (!Array.isArray(options.where)) return [];
      queries.push(options.where);
      if (returnedPage) return [];
      returnedPage = true;
      return [];
    },
  };
  let lockBusy = false;
  let savedTaskPayload = null;
  const redis = {
    evaluate: async (script, _keys, args) => {
      if (script.includes('NX')) {
        if (lockBusy) return 0;
        savedTaskPayload = JSON.parse(args[1]);
        return 1;
      }
      if (script.includes('PEXPIRE')) {
        savedTaskPayload = JSON.parse(args[1]);
        return 1;
      }
      return 1;
    },
    get: async () => null,
  };
  const service = new MediaRecognitionService({}, { getRepository: async () => repository }, redis, {}, {});
  const library = { id: movieLibraryId, name: 'Movies', mediaType: 'movie', locations: ['/movies'] };
  const client = { page: async () => [] };

  // 1. 库锁被占用时安全跳过并返回 null，不覆盖原任务。
  lockBusy = true;
  assert.equal(await service.checkScheduled(library, client), null);
  assert.equal(savedTaskPayload, null);

  // 2. 未被占用时以 trigger = 'scheduled' 运行并遵守 retry 24 小时冷却条件。
  lockBusy = false;
  const outcome = await service.checkScheduled(library, client);
  assert.equal(outcome.trigger, 'scheduled');
  assert.equal(outcome.status, 'completed');
  const retryCriteria = queries[0].find(criteria => criteria.status === 'retry');
  assert.ok('lastAttemptAt' in retryCriteria);
});

test('MediaRecognitionScheduleService runs all libraries serially, skips errors, respects mid-run disable, and manages timers', async () => {
  const movieLib = { id: movieLibraryId, name: 'Movies', mediaType: 'movie', locations: ['/movies'] };
  const seriesLib = { id: seriesLibraryId, name: 'Shows', mediaType: 'series', locations: ['/shows'] };
  const thirdLib = { id: 'c'.repeat(32), name: 'Anime', mediaType: 'series', locations: ['/anime'] };

  let currentSettings = {
    refreshWaitSeconds: 30,
    scheduledCheckEnabled: false,
    scheduledCheckIntervalMinutes: 60,
  };
  let lockAvailable = true;
  let jellyfinConnects = 0;
  let refreshCalls = 0;
  const checkedOrder = [];
  let onCheckHook = null;

  const scheduler = new MediaRecognitionScheduleService(
    { withAdvisoryLock: async (_key, work) => (lockAvailable ? work() : undefined) },
    {
      connect: async () => {
        jellyfinConnects++;
        return {
          libraries: async () => [movieLib, seriesLib, thirdLib],
          refreshLibrary: async () => { refreshCalls++; },
        };
      },
    },
    {
      settings: async () => currentSettings,
      checkScheduled: async library => {
        checkedOrder.push(library.id);
        if (onCheckHook) await onCheckHook(library);
        return { id: 't', libraryId: library.id, trigger: 'scheduled', status: 'completed' };
      },
    },
  );

  // 1. 关闭状态下不执行、不连接 Jellyfin，且 reschedule 不挂定时器。
  assert.equal(await scheduler.runScheduledOnce(), false);
  assert.equal(jellyfinConnects, 0);
  await scheduler.reschedule();
  assert.equal(scheduler.timer, undefined);

  // 2. 开启但咨询锁不可用时不执行。
  currentSettings = { refreshWaitSeconds: 30, scheduledCheckEnabled: true, scheduledCheckIntervalMinutes: 15 };
  lockAvailable = false;
  assert.equal(await scheduler.runScheduledOnce(), false);
  assert.equal(jellyfinConnects, 0);

  // 3. 开启且拿到锁：逐库串行巡检全部库，单库报错跳过继续后续库，且不调用 refreshLibrary。
  lockAvailable = true;
  onCheckHook = async lib => {
    if (lib.id === seriesLib.id) throw new Error('single library temporary error');
  };
  assert.equal(await scheduler.runScheduledOnce(), true);
  assert.deepEqual(checkedOrder, [movieLib.id, seriesLib.id, thirdLib.id]);
  assert.equal(refreshCalls, 0);

  // 4. 巡检中途关闭开关：当前库完成后停止检查剩余库。
  checkedOrder.length = 0;
  onCheckHook = async lib => {
    if (lib.id === movieLib.id) {
      currentSettings = { ...currentSettings, scheduledCheckEnabled: false };
    }
  };
  assert.equal(await scheduler.runScheduledOnce(), true);
  assert.deepEqual(checkedOrder, [movieLib.id]);

  // 5. reschedule 开启时创建定时器，关闭或 shutdown 时清理定时器。
  currentSettings = { refreshWaitSeconds: 30, scheduledCheckEnabled: true, scheduledCheckIntervalMinutes: 30 };
  await scheduler.reschedule();
  assert.ok(scheduler.timer);
  currentSettings = { ...currentSettings, scheduledCheckEnabled: false };
  await scheduler.reschedule();
  assert.equal(scheduler.timer, undefined);

  currentSettings = { ...currentSettings, scheduledCheckEnabled: true };
  await scheduler.reschedule();
  assert.ok(scheduler.timer);
  scheduler.onApplicationShutdown();
  assert.equal(scheduler.timer, undefined);
});

test('parseEpisodeNumberFromPath extracts strict SxxExx and multi-episode spans while rejecting codecs and non-standard names', () => {
  assert.deepEqual(
    parseEpisodeNumberFromPath('/MediasVol3/episodes/隐瞒之事.True.Love.in.Disguise.S01.2026.Mixed/隐瞒之事.True.Love.in.Disguise.S01E12.2026.1080p.WEB-DL.AAC.H264-HDSWEB.mkv'),
    { season: 1, episode: 12, episodeEnd: null },
  );
  assert.deepEqual(
    parseEpisodeNumberFromPath('/tv/Show/Show.s07e03.2020.mkv'),
    { season: 7, episode: 3, episodeEnd: null },
  );
  assert.deepEqual(
    parseEpisodeNumberFromPath('/tv/Show/Show.S01E01-E02.2026.mkv'),
    { season: 1, episode: 1, episodeEnd: 2 },
  );
  assert.deepEqual(
    parseEpisodeNumberFromPath('/tv/Show/Show.S01E01E03.2026.mkv'),
    { season: 1, episode: 1, episodeEnd: 3 },
  );
  assert.deepEqual(
    parseEpisodeNumberFromPath('/tv/Show/Show.S01E04-06.2026.mkv'),
    { season: 1, episode: 4, episodeEnd: 6 },
  );
  // 编码/年份/超长跨度不被误判为多集结束集号。
  assert.deepEqual(
    parseEpisodeNumberFromPath('/tv/Show/Show.S01E05-2026.1080p.mkv'),
    { season: 1, episode: 5, episodeEnd: null },
  );
  assert.deepEqual(
    parseEpisodeNumberFromPath('/tv/Show/Show.S01E05-265.mkv'),
    { season: 1, episode: 5, episodeEnd: null },
  );
  assert.deepEqual(
    parseEpisodeNumberFromPath('/tv/Show/Show.S01E05-1080p.mkv'),
    { season: 1, episode: 5, episodeEnd: null },
  );
  // 无标准季集标记或空路径返回 null。
  assert.equal(parseEpisodeNumberFromPath('/tv/Show/Special.OVA.2026.mkv'), null);
  assert.equal(parseEpisodeNumberFromPath('/tv/Show/EP05.2026.mkv'), null);
  assert.equal(parseEpisodeNumberFromPath(null), null);
});

test('JellyfinClient episodePage, updateEpisodeNumbers, and refreshSeriesValidation preserve existing metadata without locking', async t => {
  const requests = [];
  const adminId = 'f'.repeat(32);
  const seriesId = id(401);
  const epId = id(402);
  let storedEp = {
    Id: epId,
    Name: 'True.Love.in.Disguise.S01E09',
    Overview: '保留简介',
    ParentIndexNumber: 1,
    IndexNumber: null,
    LockData: false,
    Path: '/tv/Show/True.Love.in.Disguise.S01E09.2026.mkv',
  };
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = Buffer.concat(chunks).toString('utf8');
    requests.push({ method: req.method, url: req.url, body });
    if (req.method === 'GET' && req.url === '/Users') {
      res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify([
        { Id: adminId, Name: 'admin', Policy: { IsAdministrator: true, IsDisabled: false } },
      ]));
      return;
    }
    if (req.method === 'GET' && req.url.startsWith('/Items?')) {
      res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({
        Items: [{
          Id: epId,
          SeriesId: seriesId,
          ParentIndexNumber: null,
          IndexNumber: null,
          Path: storedEp.Path,
          DateCreated: '2026-12-28T02:30:39.1280028Z',
        }],
      }));
      return;
    }
    if (req.method === 'GET' && req.url === `/Items/${epId}?userId=${adminId}`) {
      res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(storedEp));
      return;
    }
    if (req.method === 'POST' && req.url === `/Items/${epId}`) {
      storedEp = JSON.parse(body);
      res.writeHead(204).end();
      return;
    }
    if (req.method === 'POST' && req.url.startsWith(`/Items/${seriesId}/Refresh?`)) {
      res.writeHead(204).end();
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));

  const client = new JellyfinClient(`http://127.0.0.1:${server.address().port}`, 'api-key');
  const page = await client.episodePage(seriesLibraryId, 0, 200, true);
  assert.equal(page.length, 1);
  assert.equal(page[0].id, epId);
  assert.equal(page[0].seriesId, seriesId);
  assert.equal(page[0].parentIndexNumber, null);
  assert.equal(page[0].indexNumber, null);
  const queryUrl = requests.find(r => r.url.startsWith('/Items?')).url;
  assert.match(queryUrl, /IncludeItemTypes=Episode/);
  assert.match(queryUrl, /IsMissing=false/);
  assert.match(queryUrl, /SortBy=DateCreated%2CSortName/);

  await client.updateEpisodeNumbers(epId, { parentIndexNumber: 1, indexNumber: 9 });
  assert.equal(storedEp.ParentIndexNumber, 1);
  assert.equal(storedEp.IndexNumber, 9);
  assert.equal(storedEp.Overview, '保留简介');
  assert.equal(storedEp.LockData, false);

  await client.refreshSeriesValidation(seriesId);
  const refreshReq = requests.find(r => r.url.startsWith(`/Items/${seriesId}/Refresh?`));
  assert.ok(refreshReq);
  assert.match(refreshReq.url, /metadataRefreshMode=ValidationOnly/);
  assert.match(refreshReq.url, /replaceAllMetadata=false/);
});

test('repairMissingEpisodeNumbers combines confirmed-series check and DateCreated cursor with 5-minute buffer, retries on failure, and never overwrites non-null numbers', async () => {
  const seriesLib = { id: seriesLibraryId, name: '剧集', mediaType: 'series', locations: ['/tv'] };
  const confirmedSeriesId = id(501);
  const shortSeriesId = id(502);
  const olderSeriesId = id(503);

  const redisStore = new Map();
  const mockRedis = {
    get: async key => redisStore.get(key) ?? null,
    set: async (key, value) => { redisStore.set(key, value); return 'OK'; },
    evaluate: async () => 1,
  };

  const updates = [];
  const refreshedSeries = [];
  let failEpisodeId = null;
  let pagesByOffset = new Map([
    [0, [
      // 新入库分集：季号和集号均为空，应补齐并触发所属剧集 ValidationOnly 归季刷新。
      { id: id(511), seriesId: shortSeriesId, parentIndexNumber: null, indexNumber: null, indexNumberEnd: null,
        path: '/tv/短剧/Show.S01E16.2026.mkv', addedAt: '2026-12-28T02:30:39.0000000Z' },
      // 与确认剧集重复的分集：应去重，不重复写回。
      { id: id(510), seriesId: confirmedSeriesId, parentIndexNumber: 1, indexNumber: null, indexNumberEnd: null,
        path: '/tv/隐瞒之事/True.Love.S01E09.2026.mkv', addedAt: '2026-12-28T02:20:00.0000000Z' },
      // 已有非空季号与集号（即使和文件名数字不同），绝不覆写。
      { id: id(512), seriesId: olderSeriesId, parentIndexNumber: 2, indexNumber: 99, indexNumberEnd: null,
        path: '/tv/旧剧/Old.S01E05.2026.mkv', addedAt: '2026-12-28T02:10:00.0000000Z' },
    ]],
  ]);
  const episodePageCalls = [];
  const mockClient = {
    listSeriesEpisodes: async seriesId => seriesId === confirmedSeriesId ? [
      { id: id(510), seriesId: confirmedSeriesId, parentIndexNumber: 1, indexNumber: null, indexNumberEnd: null,
        path: '/tv/隐瞒之事/True.Love.S01E09.2026.mkv', addedAt: '2026-12-20T04:59:52.0000000Z' },
    ] : [],
    episodePage: async (_libId, offset) => {
      episodePageCalls.push(offset);
      return pagesByOffset.get(offset) ?? [];
    },
    updateEpisodeNumbers: async (epId, patch) => {
      if (epId === failEpisodeId) throw new Error('temporary jellyfin error');
      updates.push({ epId, patch });
    },
    refreshSeriesValidation: async seriesId => { refreshedSeries.push(seriesId); },
  };

  const service = new MediaRecognitionService({ connect: async () => mockClient }, {}, mockRedis, {}, {});
  service.saveTask = async () => {};

  // 第 1 轮（无游标）：先定向修刚确认的剧集，再扫全库并落盘游标。
  const task1 = { id: 't1', libraryId: seriesLibraryId, trigger: 'scheduled', status: 'checking', registered: 0, recognized: 1, retry: 0, removed: 0 };
  await service.repairMissingEpisodeNumbers(seriesLib, mockClient, task1, [confirmedSeriesId]);
  assert.equal(task1.repairedEpisodes, 2);
  assert.deepEqual(updates, [
    { epId: id(510), patch: { indexNumber: 9 } },
    { epId: id(511), patch: { parentIndexNumber: 1, indexNumber: 16 } },
  ]);
  assert.deepEqual(refreshedSeries, [shortSeriesId]);
  assert.equal(redisStore.get(`media-recognition:episode-cursor:${seriesLibraryId}`), '2026-12-28T02:30:39.0000000Z');

  // 第 2 轮（已有游标）：5 分钟缓冲内的分集会被扫到，早于 cursor - 5min 的立即止步且不再翻下一页；若写回失败则不推进游标。
  updates.length = 0;
  refreshedSeries.length = 0;
  episodePageCalls.length = 0;
  pagesByOffset = new Map([
    [0, [
      // 新集（02:35:00）
      { id: id(513), seriesId: shortSeriesId, parentIndexNumber: 1, indexNumber: null, indexNumberEnd: null,
        path: '/tv/短剧/Show.S01E17.2026.mkv', addedAt: '2026-12-28T02:35:00.0000000Z' },
      // 位于 5 分钟回看缓冲内（02:27:00 >= 02:25:39）
      { id: id(514), seriesId: shortSeriesId, parentIndexNumber: 1, indexNumber: null, indexNumberEnd: null,
        path: '/tv/短剧/Show.S01E15.2026.mkv', addedAt: '2026-12-28T02:27:00.0000000Z' },
      // 早于 5 分钟回看缓冲（02:20:00 < 02:25:39）-> 应在此止步不处理
      { id: id(515), seriesId: olderSeriesId, parentIndexNumber: 1, indexNumber: null, indexNumberEnd: null,
        path: '/tv/旧剧/Old.S01E01.2026.mkv', addedAt: '2026-12-28T02:20:00.0000000Z' },
    ]],
  ]);
  failEpisodeId = id(513);
  const task2 = { id: 't2', libraryId: seriesLibraryId, trigger: 'scheduled', status: 'checking', registered: 0, recognized: 0, retry: 0, removed: 0 };
  await service.repairMissingEpisodeNumbers(seriesLib, mockClient, task2, []);
  assert.equal(task2.repairedEpisodes, 1);
  assert.deepEqual(updates, [{ epId: id(514), patch: { indexNumber: 15 } }]);
  // 因 id(513) 写回失败，游标不得推进。
  assert.equal(redisStore.get(`media-recognition:episode-cursor:${seriesLibraryId}`), '2026-12-28T02:30:39.0000000Z');

  // 第 3 轮重试成功：推进游标到最新 02:35:00，且仍忽略 02:20:00 的超期旧条目。
  updates.length = 0;
  failEpisodeId = null;
  pagesByOffset.get(0)[1].indexNumber = 15;
  const task3 = { id: 't3', libraryId: seriesLibraryId, trigger: 'scheduled', status: 'checking', registered: 0, recognized: 0, retry: 0, removed: 0 };
  await service.repairMissingEpisodeNumbers(seriesLib, mockClient, task3, []);
  assert.equal(task3.repairedEpisodes, 1);
  assert.deepEqual(updates, [{ epId: id(513), patch: { indexNumber: 17 } }]);
  assert.equal(redisStore.get(`media-recognition:episode-cursor:${seriesLibraryId}`), '2026-12-28T02:35:00.0000000Z');
});

test('repairSeriesEpisodes validates media type and status, respects library lock, and returns exact repair counts', async () => {
  const seriesId = id(601);
  const movieId = id(602);
  const removedId = id(603);
  const records = new Map([
    [seriesId, { jellyfinLibraryId: seriesLibraryId, jellyfinItemId: seriesId, mediaType: 'series', status: 'recognized' }],
    [movieId, { jellyfinLibraryId: movieLibraryId, jellyfinItemId: movieId, mediaType: 'movie', status: 'recognized' }],
    [removedId, { jellyfinLibraryId: seriesLibraryId, jellyfinItemId: removedId, mediaType: 'series', status: 'removed' }],
  ]);
  const updated = [];
  const refreshed = [];
  let lockBusy = false;

  const service = new MediaRecognitionService(
    {
      connect: async () => ({
        mediaPaths: async ids => new Map(ids.map(itemId => [itemId, '/tv/隐瞒之事'])),
        listSeriesEpisodes: async () => [
          { id: id(610), seriesId, parentIndexNumber: 1, indexNumber: 1, indexNumberEnd: null, path: '/tv/隐瞒之事/S01E01.mkv', addedAt: null },
          { id: id(611), seriesId, parentIndexNumber: 1, indexNumber: null, indexNumberEnd: null, path: '/tv/隐瞒之事/S01E09.mkv', addedAt: null },
          { id: id(612), seriesId, parentIndexNumber: null, indexNumber: null, indexNumberEnd: null, path: '/tv/隐瞒之事/S01E13.mkv', addedAt: null },
          { id: id(613), seriesId, parentIndexNumber: 1, indexNumber: null, indexNumberEnd: null, path: '/tv/隐瞒之事/Special.OVA.mkv', addedAt: null },
        ],
        updateEpisodeNumbers: async (epId, patch) => { updated.push({ epId, patch }); },
        refreshSeriesValidation: async idVal => { refreshed.push(idVal); },
      }),
    },
    { getRepository: async () => ({ findOneBy: async where => records.get(where.jellyfinItemId) ?? null }) },
    {
      evaluate: async script => {
        if (script.includes('NX')) return lockBusy ? null : 'OK';
        return 1;
      },
    },
    {},
    {},
  );

  // 电影与已移除条目被拒绝。
  await assert.rejects(() => service.repairSeriesEpisodes(movieLibraryId, movieId), /仅剧集支持纠正集号/);
  await assert.rejects(() => service.repairSeriesEpisodes(seriesLibraryId, removedId), /已移除的剧集不支持纠正集号/);

  // 媒体库正忙时返回冲突。
  lockBusy = true;
  await assert.rejects(() => service.repairSeriesEpisodes(seriesLibraryId, seriesId), /正在处理识别/);
  lockBusy = false;

  // 正常执行单剧纠正：修 2 集（其中 1 集补季号触发归季刷新），跳过 1 集无标准编号文件。
  const result = await service.repairSeriesEpisodes(seriesLibraryId, seriesId);
  assert.deepEqual(result, { jellyfinItemId: seriesId, checked: 4, repaired: 2, skipped: 1, failed: 0 });
  assert.deepEqual(updated, [
    { epId: id(611), patch: { indexNumber: 9 } },
    { epId: id(612), patch: { parentIndexNumber: 1, indexNumber: 13 } },
  ]);
  assert.deepEqual(refreshed, [seriesId]);

  // Controller 路由参数校验与转发。
  const controllerCalls = [];
  const controller = new MediaRecognitionController(
    { repairSeriesEpisodes: async (lib, item) => { controllerCalls.push([lib, item]); return result; } },
    {},
  );
  const res = await controller.repairEpisodes(seriesLibraryId, seriesId, 'application/json');
  assert.deepEqual(res, result);
  assert.deepEqual(controllerCalls, [[seriesLibraryId, seriesId]]);
});

test('deleteRecord removes linked qBittorrent torrents, download records, Jellyfin item, and recognition row while protecting collections and active jobs', async () => {
  const seriesId = id(701);
  const singleMovieId = id(702);
  const packMovieId = id(703);
  const removedId = id(704);
  const processingId = id(705);
  const submittingSeriesId = id(706);

  const hashSeries = 'a'.repeat(40);
  const hashSingleMovie = 'b'.repeat(40);
  const hashPack = 'c'.repeat(40);
  const hashSubmitting = 'd'.repeat(40);

  const recRows = new Map([
    [seriesId, { jellyfinLibraryId: seriesLibraryId, jellyfinItemId: seriesId, mediaType: 'series', status: 'recognized' }],
    [singleMovieId, { jellyfinLibraryId: movieLibraryId, jellyfinItemId: singleMovieId, mediaType: 'movie', status: 'recognized' }],
    [packMovieId, { jellyfinLibraryId: movieLibraryId, jellyfinItemId: packMovieId, mediaType: 'movie', status: 'retry' }],
    [removedId, { jellyfinLibraryId: seriesLibraryId, jellyfinItemId: removedId, mediaType: 'series', status: 'removed' }],
    [processingId, { jellyfinLibraryId: seriesLibraryId, jellyfinItemId: processingId, mediaType: 'series', status: 'processing' }],
    [submittingSeriesId, { jellyfinLibraryId: seriesLibraryId, jellyfinItemId: submittingSeriesId, mediaType: 'series', status: 'recognized' }],
  ]);
  const mediaRows = new Map([
    ['m-series', { id: 'm-series', type: 'series', isEnded: true, endedAt: new Date('2026-12-20T00:00:00.000Z') }],
  ]);
  let downloadRows = [
    { id: 'dl-1', mediaId: 'm-series', type: 'season', status: 'completed', torrentHash: hashSeries, createdAt: new Date('2026-12-20T00:00:00.000Z') },
    { id: 'dl-sub', mediaId: 'm-sub', type: 'season', status: 'submitting', torrentHash: hashSubmitting, createdAt: new Date('2026-12-20T00:00:00.000Z') },
  ];
  let qbTorrents = [
    { hash: hashSeries, savePath: '/media/series', contentPath: '/media/series/待删剧.S01.2026', tags: ['FeedA'] },
    { hash: hashSingleMovie, savePath: '/media/movies', contentPath: '/media/movies/单部电影.2026', tags: ['FeedA'] },
    { hash: hashPack, savePath: '/media/movies', contentPath: '/media/movies/SAW.1-8.2004-2017', tags: ['FeedA'] },
    { hash: hashSubmitting, savePath: '/media/series', contentPath: '/media/series/提交中剧.S01.2026', tags: ['FeedA'] },
  ];
  const qbFilesByHash = new Map([
    [hashSingleMovie, [
      { index: 0, name: '单部电影.2026/Movie.2026.mkv', priority: 1 },
      { index: 1, name: '单部电影.2026/Movie.2026.ass', priority: 1 },
    ]],
    [hashPack, [
      { index: 0, name: 'SAW.1-8.2004-2017/Saw.2004.mkv', priority: 1 },
      { index: 1, name: 'SAW.1-8.2004-2017/Saw.2.2005.mkv', priority: 1 },
    ]],
  ]);
  const jfPaths = new Map([
    [seriesId, '/media/series/待删剧.S01.2026'],
    [singleMovieId, '/media/movies/单部电影.2026/Movie.2026.mkv'],
    [packMovieId, '/media/movies/SAW.1-8.2004-2017/Saw.2004.mkv'],
    [submittingSeriesId, '/media/series/提交中剧.S01.2026'],
  ]);

  const deletedJf = [];
  const deletedQb = [];
  const discardedQueue = [];
  const deletedReplacements = [];
  let lockBusy = false;
  let qbOffline = false;

  const database = {
    withAdvisoryLock: async (_lock, work) => work(),
    getRepository: async entity => {
      if (entity.name === 'MediaRecognitionRecord') {
        return {
          findOneBy: async ({ jellyfinLibraryId, jellyfinItemId }) => {
            const row = recRows.get(jellyfinItemId);
            return row && row.jellyfinLibraryId === jellyfinLibraryId ? row : null;
          },
          delete: async ({ jellyfinItemId }) => {
            const existed = recRows.delete(jellyfinItemId);
            return { affected: existed ? 1 : 0 };
          },
        };
      }
      if (entity.name === 'RssMediaRecord') {
        return {
          find: async ({ where } = {}) => {
            if (where?.torrentHash && typeof where.torrentHash === 'object' && '_value' in where.torrentHash) {
              const wanted = new Set(where.torrentHash._value);
              return downloadRows.filter(row => wanted.has(row.torrentHash));
            }
            return downloadRows;
          },
          findOne: async ({ where } = {}) => downloadRows.find(row => row.mediaId === where.mediaId && row.type === where.type) ?? null,
          delete: async ({ id: dlId }) => { downloadRows = downloadRows.filter(row => row.id !== dlId); },
        };
      }
      if (entity.name === 'RssMedia') {
        return {
          findOneBy: async ({ id: mId }) => mediaRows.get(mId) ?? null,
          update: async ({ id: mId }, patch) => { Object.assign(mediaRows.get(mId), patch); },
        };
      }
      throw new Error('Unexpected repo: ' + entity.name);
    },
  };

  const service = new MediaRecognitionService(
    {
      connect: async () => ({
        mediaPaths: async ids => {
          const out = new Map();
          for (const itemId of ids) if (jfPaths.has(itemId)) out.set(itemId, jfPaths.get(itemId));
          return out;
        },
        deleteItem: async itemId => { deletedJf.push(itemId); jfPaths.delete(itemId); },
      }),
    },
    database,
    {
      evaluate: async script => {
        if (script.includes('NX')) return lockBusy ? null : 'OK';
        return 1;
      },
    },
    {},
    {},
    undefined,
    {
      connect: async () => {
        if (qbOffline) throw new Error('qBittorrent 连接失败或超时');
        return {
          torrents: async (filter = {}) => filter.hashes
            ? qbTorrents.filter(t => t.hash === filter.hashes)
            : [...qbTorrents],
          files: async h => qbFilesByHash.get(h) ?? [],
          deleteTorrentWithFiles: async h => {
            deletedQb.push(h);
            qbTorrents = qbTorrents.filter(t => t.hash !== h);
          },
        };
      },
    },
    { queue: { discard: async idVal => { discardedQueue.push(idVal); } } },
    { delete: async idVal => { deletedReplacements.push(idVal); } },
  );

  // 1. 进行中状态与库级锁拦截。
  await assert.rejects(() => service.deleteRecord(seriesLibraryId, processingId), /正在识别处理中/);
  lockBusy = true;
  await assert.rejects(() => service.deleteRecord(seriesLibraryId, seriesId), /正在处理识别/);
  lockBusy = false;

  // 2. qBittorrent 不可用时阻断删除，保护 Jellyfin 与识别记录。
  qbOffline = true;
  await assert.rejects(() => service.deleteRecord(seriesLibraryId, seriesId), /qBittorrent 暂不可用/);
  assert.equal(recRows.has(seriesId), true);
  assert.equal(deletedJf.length, 0);
  qbOffline = false;

  // 3. 关联下载记录正处于 submitting 时拒绝删除。
  await assert.rejects(() => service.deleteRecord(seriesLibraryId, submittingSeriesId), /正在提交中/);
  assert.equal(recRows.has(submittingSeriesId), true);

  // 4. 剧集正常联动删除：删 qB 种子、删 rss_downloads 并重算 rss_media.isEnded、删 Jellyfin、删识别记录。
  const seriesRes = await service.deleteRecord(seriesLibraryId, seriesId);
  assert.deepEqual(seriesRes, {
    jellyfinItemId: seriesId, deletedJellyfin: true, deletedTorrents: 1, deletedDownloadRecords: 1, note: null,
  });
  assert.equal(recRows.has(seriesId), false);
  assert.equal(mediaRows.get('m-series').isEnded, false);
  assert.equal(mediaRows.get('m-series').endedAt, null);
  assert.deepEqual(deletedQb, [hashSeries]);
  assert.deepEqual(deletedJf, [seriesId]);
  assert.deepEqual(discardedQueue, ['dl-1']);
  assert.deepEqual(deletedReplacements, ['dl-1']);

  // 5. 单部电影位于独立电影目录种子内：联动删种子与 Jellyfin。
  const movieRes = await service.deleteRecord(movieLibraryId, singleMovieId);
  assert.deepEqual(movieRes, {
    jellyfinItemId: singleMovieId, deletedJellyfin: true, deletedTorrents: 1, deletedDownloadRecords: 0, note: null,
  });
  assert.equal(deletedQb.includes(hashSingleMovie), true);

  // 6. 多部电影合集中的单部电影：跳过删除整个合集种子并返回提示，仅删 Jellyfin 该条目与识别记录。
  const packRes = await service.deleteRecord(movieLibraryId, packMovieId);
  assert.equal(packRes.deletedJellyfin, true);
  assert.equal(packRes.deletedTorrents, 0);
  assert.match(packRes.note, /多影片合集种子/);
  assert.equal(deletedQb.includes(hashPack), false);
  assert.equal(recRows.has(packMovieId), false);

  // 7. 已移除记录直接删表，不触碰 Jellyfin/qB。
  const removedRes = await service.deleteRecord(seriesLibraryId, removedId);
  assert.deepEqual(removedRes, {
    jellyfinItemId: removedId, deletedJellyfin: false, deletedTorrents: 0, deletedDownloadRecords: 0, note: null,
  });
  assert.equal(recRows.has(removedId), false);

  // 8. Controller 路由转发核验。
  const controllerCalls = [];
  const controller = new MediaRecognitionController(
    { deleteRecord: async (lib, item) => { controllerCalls.push([lib, item]); return removedRes; } },
    {},
  );
  assert.deepEqual(await controller.deleteRecord(seriesLibraryId, removedId), removedRes);
  assert.deepEqual(controllerCalls, [[seriesLibraryId, removedId]]);
});

test('validateUploadedPoster enforces allowed bitmap MIME types, size bounds, and magic-byte matching', () => {
  const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]);
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00]);
  const webp = Buffer.concat([Buffer.from('RIFF'), Buffer.from([0x24, 0, 0, 0]), Buffer.from('WEBP'), Buffer.from('VP8 ')]);
  const gif = Buffer.from('GIF89a\x01\x00\x01\x00', 'binary');

  assert.equal(validateUploadedPoster('image/jpeg', jpeg).contentType, 'image/jpeg');
  assert.equal(validateUploadedPoster('image/jpg; charset=binary', jpeg).contentType, 'image/jpeg');
  assert.equal(validateUploadedPoster('image/png', png).contentType, 'image/png');
  assert.equal(validateUploadedPoster('image/webp', webp).contentType, 'image/webp');
  assert.equal(validateUploadedPoster('image/gif', gif).contentType, 'image/gif');

  assert.throws(() => validateUploadedPoster('image/svg+xml', Buffer.from('<svg></svg>')), /JPEG、PNG、WebP 或 GIF/);
  assert.throws(() => validateUploadedPoster('application/json', jpeg), /JPEG、PNG、WebP 或 GIF/);
  assert.throws(() => validateUploadedPoster('image/jpeg', Buffer.alloc(0)), /不能为空/);
  assert.throws(() => validateUploadedPoster('image/jpeg', Buffer.concat([jpeg, Buffer.alloc(maxPosterBytes)])), /不能超过 5 MB/);
  assert.throws(() => validateUploadedPoster('image/jpeg', Buffer.from('<svg>not a jpeg</svg>')), /图片内容无效/);
  assert.throws(() => validateUploadedPoster('image/jpeg', png), /声明类型不一致/);
});

test('MediaRecognitionService.uploadPoster handles RSS fallback records, regular records, locks, and failures', async () => {
  const fallbackMovieId = id(601);
  const regularMovieId = id(602);
  const retryItemId = id(603);
  const missingOnJfId = id(604);
  const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]);
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00]);

  const rows = new Map([
    [fallbackMovieId, {
      jellyfinLibraryId: movieLibraryId,
      jellyfinItemId: fallbackMovieId,
      mediaType: 'movie',
      status: 'recognized',
      matchMethod: 'rss_desc',
      message: '已通过 RSS 简介写入元数据，海报写入失败：海报下载失败（HTTP 403）',
      extra: {
        custom: 1,
        metadata: {
          posterUrl: 'https://img.hdsky.me/images/TpbRYY.jpg',
          posterStatus: 'failed',
          posterError: '海报下载失败（HTTP 403）',
          rssMediaId: 'rss-m-1',
        },
      },
      recognizedAt: new Date('2026-12-29T10:00:00.000Z'),
      lastAttemptAt: new Date('2026-12-29T10:00:00.000Z'),
    }],
    [regularMovieId, {
      jellyfinLibraryId: movieLibraryId,
      jellyfinItemId: regularMovieId,
      mediaType: 'movie',
      status: 'recognized',
      matchMethod: 'exact',
      message: 'Jellyfin 已应用所选候选',
      extra: null,
      recognizedAt: new Date('2026-12-29T09:00:00.000Z'),
      lastAttemptAt: new Date('2026-12-29T09:00:00.000Z'),
    }],
    [retryItemId, {
      jellyfinLibraryId: movieLibraryId,
      jellyfinItemId: retryItemId,
      mediaType: 'movie',
      status: 'retry',
      matchMethod: null,
      message: '候选不足',
      extra: null,
      recognizedAt: null,
      lastAttemptAt: new Date('2026-12-29T08:00:00.000Z'),
    }],
    [missingOnJfId, {
      jellyfinLibraryId: movieLibraryId,
      jellyfinItemId: missingOnJfId,
      mediaType: 'movie',
      status: 'recognized',
      matchMethod: 'exact',
      message: 'Jellyfin 已应用所选候选',
      extra: null,
      recognizedAt: new Date('2026-12-29T08:00:00.000Z'),
      lastAttemptAt: new Date('2026-12-29T08:00:00.000Z'),
    }],
  ]);

  const repository = {
    findOneBy: async criteria => {
      const row = rows.get(criteria.jellyfinItemId);
      return row && row.jellyfinLibraryId === criteria.jellyfinLibraryId ? { ...row } : null;
    },
    update: async (criteria, patch) => {
      const row = rows.get(criteria.jellyfinItemId);
      if (row) Object.assign(row, patch);
      return { affected: row ? 1 : 0 };
    },
  };

  let lockBusy = false;
  let uploadShouldFail = false;
  const uploaded = [];
  const service = new MediaRecognitionService(
    {
      connect: async () => ({
        mediaPaths: async ids => {
          const out = new Map();
          for (const itemId of ids) {
            if (itemId !== missingOnJfId) out.set(itemId, `/movies/${itemId}.mkv`);
          }
          return out;
        },
        uploadPrimaryPoster: async (itemId, image) => {
          if (uploadShouldFail) throw new Error('Jellyfin 写入海报失败（HTTP 502）');
          uploaded.push({ itemId, contentType: image.contentType, size: image.buffer.byteLength });
        },
      }),
    },
    { getRepository: async () => repository },
    {
      evaluate: async script => (script.includes('NX') ? (lockBusy ? null : 'OK') : 1),
    },
    {},
    {},
  );

  // 1. 锁冲突、非已识别、不存在记录、Jellyfin 已移除条目均按约定拦截。
  lockBusy = true;
  await assert.rejects(() => service.uploadPoster(movieLibraryId, fallbackMovieId, { contentType: 'image/jpeg', buffer: jpeg }), /正在处理识别/);
  lockBusy = false;
  await assert.rejects(() => service.uploadPoster(movieLibraryId, retryItemId, { contentType: 'image/jpeg', buffer: jpeg }), /仅支持对已识别条目/);
  await assert.rejects(() => service.uploadPoster(movieLibraryId, id(699), { contentType: 'image/jpeg', buffer: jpeg }), /记录不存在/);
  await assert.rejects(() => service.uploadPoster(movieLibraryId, missingOnJfId, { contentType: 'image/jpeg', buffer: jpeg }), /已移除此条目/);

  // 2. RSS 兜底海报失败状态再遇 Jellyfin 上传失败：不回退 recognized，并更新最新 posterError。
  uploadShouldFail = true;
  await assert.rejects(() => service.uploadPoster(movieLibraryId, fallbackMovieId, { contentType: 'image/jpeg', buffer: jpeg }), /HTTP 502/);
  assert.equal(rows.get(fallbackMovieId).status, 'recognized');
  assert.equal(rows.get(fallbackMovieId).extra.metadata.posterStatus, 'failed');
  assert.match(rows.get(fallbackMovieId).extra.metadata.posterError, /HTTP 502/);

  // 3. RSS 兜底记录手动上传成功：posterStatus 置为 uploaded，posterError 清空，保留 extra 其他键。
  uploadShouldFail = false;
  const fallbackResult = await service.uploadPoster(movieLibraryId, fallbackMovieId, { contentType: 'image/jpeg', buffer: jpeg });
  assert.equal(fallbackResult.extra.custom, 1);
  assert.equal(fallbackResult.extra.metadata.posterStatus, 'uploaded');
  assert.equal(fallbackResult.extra.metadata.posterError, null);
  assert.equal(fallbackResult.message, '已通过 RSS 简介写入元数据并手动上传海报');
  assert.equal(uploaded.length, 1);

  // 4. 已成功上传海报的 RSS 记录更换海报失败时，不破坏原有 posterStatus='uploaded'。
  uploadShouldFail = true;
  await assert.rejects(() => service.uploadPoster(movieLibraryId, fallbackMovieId, { contentType: 'image/png', buffer: png }), /HTTP 502/);
  assert.equal(rows.get(fallbackMovieId).extra.metadata.posterStatus, 'uploaded');

  // 5. 常规已识别记录手动上传/更换海报成功：不污染 extra 与原 message，刷新 lastAttemptAt。
  uploadShouldFail = false;
  const oldAttempt = rows.get(regularMovieId).lastAttemptAt.toISOString();
  const regularResult = await service.uploadPoster(movieLibraryId, regularMovieId, { contentType: 'image/png', buffer: png });
  assert.equal(regularResult.extra, null);
  assert.equal(regularResult.message, 'Jellyfin 已应用所选候选');
  assert.notEqual(regularResult.lastAttemptAt, oldAttempt);
  assert.equal(uploaded.length, 2);
  assert.equal(uploaded[1].contentType, 'image/png');
});

test('POST /api/media-recognition/libraries/:libraryId/records/:itemId/poster accepts raw image binary and enforces validation', async t => {
  const itemId = id(701);
  const received = [];
  const mockRecognition = {
    uploadPoster: async (libId, recItemId, image) => {
      received.push({ libId, recItemId, contentType: image.contentType, size: image.buffer.byteLength });
      return {
        jellyfinItemId: recItemId,
        status: 'recognized',
        matchMethod: 'rss_desc',
        extra: { metadata: { posterUrl: null, posterStatus: 'uploaded', posterError: null, rssMediaId: null } },
        message: '已通过 RSS 简介写入元数据并手动上传海报',
        lastAttemptAt: '2026-12-29T12:34:56.000Z',
        recognizedAt: '2026-12-29T10:00:00.000Z',
      };
    },
  };
  const mockSessions = {
    authenticate: async token => (token === adminToken ? { user: { username: 'admin' } } : null),
  };

  class PosterUploadTestModule {}
  Module({
    controllers: [MediaRecognitionController],
    providers: [
      { provide: MediaRecognitionService, useValue: mockRecognition },
      { provide: MediaRecognitionCompletionService, useValue: {} },
      { provide: SessionService, useValue: mockSessions },
      { provide: APP_GUARD, useClass: AuthGuard },
      { provide: APP_INTERCEPTOR, useClass: ApiResponseInterceptor },
      { provide: APP_FILTER, useClass: ApiExceptionFilter },
    ],
  })(PosterUploadTestModule);

  const app = await NestFactory.create(PosterUploadTestModule, new ApiHttpAdapter(), { logger: false });
  app.useBodyParser('json', { limit: '512kb' });
  app.setGlobalPrefix('api');
  await app.listen(0, '127.0.0.1');
  t.after(async () => { await app.close(); });

  const url = `${await app.getUrl()}/api/media-recognition/libraries/${movieLibraryId}/records/${itemId}/poster`;
  const authHeaders = {
    Cookie: `z_media_workflow_session=${adminToken}`,
    'X-Media-Workflow-Request': '1',
  };

  // 1. 合法 JPEG 原始二进制流上传成功（即便超过 512 KB 全局 JSON 上限，例如 600 KB）。
  const jpeg600k = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(600 * 1024)]);
  const okRes = await fetch(url, {
    method: 'POST',
    headers: { ...authHeaders, 'Content-Type': 'image/jpeg' },
    body: jpeg600k,
  });
  assert.equal(okRes.status, 200);
  const okBody = await okRes.json();
  assert.equal(okBody.code, 200);
  assert.equal(okBody.data.extra.metadata.posterStatus, 'uploaded');
  assert.equal(received.length, 1);
  assert.equal(received[0].size, jpeg600k.byteLength);

  // 2. 缺少 CSRF 校验头返回 1403。
  const noCsrfRes = await fetch(url, {
    method: 'POST',
    headers: { Cookie: authHeaders.Cookie, 'Content-Type': 'image/jpeg' },
    body: Buffer.from([0xff, 0xd8, 0xff, 0xe0]),
  });
  assert.equal((await noCsrfRes.json()).code, 1403);

  // 3. SVG 等非法类型返回 1400。
  const svgRes = await fetch(url, {
    method: 'POST',
    headers: { ...authHeaders, 'Content-Type': 'image/svg+xml' },
    body: '<svg></svg>',
  });
  assert.equal((await svgRes.json()).code, 1400);

  // 4. 魔数与声明 MIME 不匹配返回 1400。
  const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00]);
  const mismatchRes = await fetch(url, {
    method: 'POST',
    headers: { ...authHeaders, 'Content-Type': 'image/jpeg' },
    body: pngBytes,
  });
  const mismatchBody = await mismatchRes.json();
  assert.equal(mismatchBody.code, 1400);
  assert.match(mismatchBody.message, /声明类型不一致/);

  // 5. 超过 5 MB 限额返回 1400 且优雅响应不中断连接。
  const oversized = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(maxPosterBytes + 1024)]);
  const bigRes = await fetch(url, {
    method: 'POST',
    headers: { ...authHeaders, 'Content-Type': 'image/jpeg' },
    body: oversized,
  });
  assert.equal(bigRes.status, 200);
  const bigBody = await bigRes.json();
  assert.equal(bigBody.code, 1400);
  assert.match(bigBody.message, /5 MB/);
});

test('GET /api/media-recognition/libraries/:libraryId/records/:itemId/poster supports thumb/detail size and skips session renewal', async t => {
  const itemId = id(702);
  const jpegBytes = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]);

  // 1. 验证 JellyfinClient.primaryPoster 根据 size 传递不同缩略图尺寸参数。
  const jellyfinUrls = [];
  const server = createServer((req, res) => {
    jellyfinUrls.push(req.url);
    res.writeHead(200, { 'Content-Type': 'image/jpeg' });
    res.end(jpegBytes);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const jfAddr = server.address();
  const jfClient = new JellyfinClient(`http://127.0.0.1:${jfAddr.port}`, 'secret-key');
  assert.ok(await jfClient.primaryPoster(itemId));
  assert.ok(await jfClient.primaryPoster(itemId, 'thumb'));
  assert.deepEqual(jellyfinUrls, [
    `/Items/${itemId}/Images/Primary?fillWidth=360&quality=90`,
    `/Items/${itemId}/Images/Primary?fillWidth=240&quality=82`,
  ]);

  // 2. 验证 Controller 路由透传 size、拦截非法 size 返回 404，并向 AuthGuard 声明跳过会话续期。
  const posterCalls = [];
  const authRenewFlags = [];
  const mockRecognition = {
    poster: async (libId, recItemId, size) => {
      posterCalls.push({ libId, recItemId, size });
      return { contentType: 'image/jpeg', buffer: jpegBytes };
    },
  };
  const mockSessions = {
    authenticate: async (token, renew) => {
      authRenewFlags.push(renew);
      return token === adminToken ? { user: { username: 'admin' } } : null;
    },
  };

  class PosterSizeTestModule {}
  Module({
    controllers: [MediaRecognitionController],
    providers: [
      { provide: MediaRecognitionService, useValue: mockRecognition },
      { provide: MediaRecognitionCompletionService, useValue: {} },
      { provide: SessionService, useValue: mockSessions },
      { provide: APP_GUARD, useClass: AuthGuard },
      { provide: APP_INTERCEPTOR, useClass: ApiResponseInterceptor },
      { provide: APP_FILTER, useClass: ApiExceptionFilter },
    ],
  })(PosterSizeTestModule);

  const app = await NestFactory.create(PosterSizeTestModule, new ApiHttpAdapter(), { logger: false });
  app.setGlobalPrefix('api');
  await app.listen(0, '127.0.0.1');
  t.after(async () => { await app.close(); });

  const base = `${await app.getUrl()}/api/media-recognition/libraries/${movieLibraryId}/records/${itemId}/poster`;
  const headers = { Cookie: `z_media_workflow_session=${adminToken}` };

  const defaultRes = await fetch(base, { headers });
  assert.equal(defaultRes.status, 200);
  const thumbRes = await fetch(`${base}?size=thumb&v=1`, { headers });
  assert.equal(thumbRes.status, 200);
  assert.equal(thumbRes.headers.get('cache-control'), 'private, max-age=300');
  const invalidRes = await fetch(`${base}?size=huge`, { headers });
  assert.equal(invalidRes.status, 404);
  assert.equal(invalidRes.headers.get('cache-control'), 'no-store');

  assert.deepEqual(posterCalls, [
    { libId: movieLibraryId, recItemId: itemId, size: 'detail' },
    { libId: movieLibraryId, recItemId: itemId, size: 'thumb' },
  ]);
  assert.deepEqual(authRenewFlags, [false, false, false]);
});

test('v1.12 AV code-only deterministic recognition: isolates normal movies (U-571), passes through already-scraped MetaTube items, rejects mismatched single candidates with 0 AI calls and 0 rss_desc interference, and prefills manualFields', async () => {
  // 1. 番号等价归一化与 ProviderIds 提取（含 FANZA 超 3 位前导零对齐及 MIDA-008 3 位前导零保留）
  assert.equal(comparableAvCode('DLDSS-00597'), 'DLDSS-597');
  assert.equal(sameAvCode('DLDSS-00597', 'DLDSS-597'), true);
  assert.equal(sameAvCode('MIDA-00008', 'MIDA-008'), true);
  assert.equal(sameAvCode('MIDA-008', 'MIDA-088'), false);
  assert.deepEqual(extractAvCodesFromProviderIds({ MetaTube: 'JavBus:CJOD-553' }), ['CJOD-553']);
  assert.deepEqual(extractAvCodesFromProviderIds({ MetaTube: 'FANZA:1dldss00597' }), ['DLDSS-00597']);
  assert.equal(sameAvCode(extractAvCodesFromProviderIds({ MetaTube: 'FANZA:1dldss00597' })[0], 'DLDSS-597'), true);

  // 单候选但番号不匹配（如搜 CJOD-999 仅返回 1 条 DUGA DLDSS-506）必须严格返回 null
  assert.equal(
    selectAvCandidateByCode('CJOD-999', [
      {
        name: '[DUGA] DLDSS-506 34歳、離婚してもう独身3年…',
        year: 2026,
        providerIds: { MetaTube: 'DUGA:dahlia-0435' },
        raw: { Name: '[DUGA] DLDSS-506 34歳、離婚してもう独身3年…', ImageUrl: 'https://img.example/a.jpg' },
      },
    ]),
    null,
  );
  // 同番号多数据源候选：优先选有海报的首条候选
  const pickedMulti = selectAvCandidateByCode('CJOD-553', [
    {
      name: '[DUGA] DLDSS-506 干扰项',
      year: 2026,
      providerIds: { MetaTube: 'DUGA:dahlia-0435' },
      raw: { ImageUrl: 'https://img.example/noise.jpg' },
    },
    {
      name: '[JavDB] CJOD-553 无图源',
      year: 2026,
      providerIds: { MetaTube: 'JavDB:CJOD-553' },
      raw: {},
    },
    {
      name: '[JavBus] CJOD-553 乳首ビンビンどすけべ接客スナックママ 彩月七緒',
      year: 2026,
      providerIds: { MetaTube: 'JavBus:CJOD-553' },
      raw: { ImageUrl: 'https://img.example/cjod553.jpg' },
    },
  ]);
  assert.equal(pickedMulti?.providerIds.MetaTube, 'JavBus:CJOD-553');

  const avLibraryId = 'c'.repeat(32);
  const avLib = { id: avLibraryId, name: 'avs', title: '成人（AV）', mediaType: 'movie', locations: ['/MediasVol3/avs'] };
  const normalMovieLib = { id: movieLibraryId, name: 'movie', title: '电影', mediaType: 'movie', locations: ['/MediasVol3/movies'] };

  const itemAlreadyScraped = id(901);
  const itemNeedSearch = id(902);
  const itemMismatchSingle = id(903);
  const itemCodeless = id(904);
  const itemNormalU571 = id(905);

  const recognitionStore = new Map([
    [itemAlreadyScraped, {
      jellyfinItemId: itemAlreadyScraped, jellyfinLibraryId: avLibraryId, mediaType: 'movie',
      sourceName: 'DLDSS-597-UC', parsedName: null, parsedYear: null, selectedCandidate: null,
      matchMethod: null, status: 'retry', path: '/MediasVol3/avs/DLDSS-597-UC.mp4',
    }],
    [itemNeedSearch, {
      jellyfinItemId: itemNeedSearch, jellyfinLibraryId: avLibraryId, mediaType: 'movie',
      sourceName: 'CJOD-553-UC', parsedName: null, parsedYear: null, selectedCandidate: null,
      matchMethod: null, status: 'retry', path: '/MediasVol3/avs/CJOD-553-UC.mp4',
    }],
    [itemMismatchSingle, {
      jellyfinItemId: itemMismatchSingle, jellyfinLibraryId: avLibraryId, mediaType: 'movie',
      sourceName: 'SONE-999-UC', parsedName: null, parsedYear: null, selectedCandidate: null,
      matchMethod: null, status: 'pending', path: '/MediasVol3/avs/SONE-999-UC.mp4',
    }],
    [itemCodeless, {
      jellyfinItemId: itemCodeless, jellyfinLibraryId: avLibraryId, mediaType: 'movie',
      sourceName: '素人精选无番号合集_1080p', parsedName: null, parsedYear: null, selectedCandidate: null,
      matchMethod: null, status: 'pending', path: '/MediasVol3/avs/素人精选无番号合集_1080p.mp4',
    }],
  ]);

  const rssMediaRows = [
    {
      id: 'rss-av-1', type: 'av', name: 'SONE-999', nameZh: null, releaseYear: null,
      mixedDir: null, rootDir: 'SONE-999-UC.mp4',
      description: '<img src="https://img.example/sone999.jpg" /><br />中文简介存在但绝不能触发 rss_desc 覆盖 MetaTube',
    },
  ];
  const ruleRows = [
    { id: 'rule-av', jellyfinLibraryId: avLibraryId, resourceTypes: ['av'] },
    { id: 'rule-movie', jellyfinLibraryId: movieLibraryId, resourceTypes: ['movie'] },
  ];

  let aiCalls = 0;
  let rssDescCalls = 0;
  const remoteSearchQueries = [];
  const appliedCandidates = [];
  const metadataWrites = [];

  const mockDb = {
    getRepository: async entity => {
      if (entity === RssDownloadRule) {
        return { find: async ({ where }) => ruleRows.filter(r => r.jellyfinLibraryId === where.jellyfinLibraryId) };
      }
      if (entity === RssMedia) {
        return {
          find: async ({ where }) => rssMediaRows.filter(row => where.some(cond =>
            row.type === cond.type
            && ((cond.mixedDir !== undefined && row.mixedDir === cond.mixedDir)
              || (cond.rootDir !== undefined && row.rootDir === cond.rootDir)
              || (cond.name !== undefined && row.name === cond.name)),
          )),
        };
      }
      return {
        findOneBy: async where => {
          const row = recognitionStore.get(where.jellyfinItemId);
          return row && row.jellyfinLibraryId === where.jellyfinLibraryId ? row : null;
        },
        update: async (where, patch) => {
          const row = recognitionStore.get(where.jellyfinItemId);
          if (!row) return { affected: 0 };
          Object.assign(row, patch);
          return { affected: 1 };
        },
      };
    },
  };

  const mockMatcher = {
    cachedTitle: async () => undefined,
    parse: async name => {
      aiCalls++;
      if (name.includes('U-571')) return { nameZh: '猎杀U-571', nameEn: 'U-571', year: 2000 };
      throw new Error(`AV items must never call AI parse: ${name}`);
    },
    match: async (title, _type, candidates) => {
      aiCalls++;
      if (title.name.includes('U-571')) {
        return { candidate: candidates[0], method: 'exact', message: '片名和年份完全匹配' };
      }
      throw new Error(`AV items must never call AI candidate match: ${title.name}`);
    },
    matchSingleCandidate: () => { throw new Error('AV items must never fall back to matchSingleCandidate'); },
    parseRssDescription: async () => {
      rssDescCalls++;
      throw new Error('AV items must never trigger parseRssDescription');
    },
  };

  const mockClient = {
    mediaPaths: async ids => new Map(ids.filter(k => recognitionStore.has(k)).map(k => [k, recognitionStore.get(k).path])),
    mediaItemsSummary: async ids => {
      const map = new Map();
      for (const k of ids) {
        if (k === itemAlreadyScraped) {
          map.set(k, {
            name: 'DLDSS-597 休憩2時間、計5発… 小沢菜穂',
            year: 2027,
            providerIds: { MetaTube: 'JavBus:DLDSS-597' },
          });
        } else {
          map.set(k, { name: recognitionStore.get(k)?.sourceName ?? '', year: null, providerIds: {} });
        }
      }
      return map;
    },
    candidates: async (_lib, _itemId, name, year) => {
      remoteSearchQueries.push({ name, year });
      if (name === 'CJOD-553') {
        return [
          { name: '[DUGA] DLDSS-506 无关候选', year: 2026, providerIds: { MetaTube: 'DUGA:dahlia-0435' }, raw: { ImageUrl: 'https://img.example/1.jpg' } },
          { name: '[JavBus] CJOD-553 乳首ビンビン… 彩月七緒', year: 2026, providerIds: { MetaTube: 'JavBus:CJOD-553' }, raw: { ImageUrl: 'https://img.example/2.jpg' } },
        ];
      }
      if (name === 'SONE-999') {
        // 故意仅返回 1 条番号不匹配的候选，验证即使单候选也必须核对番号一致且绝不调 AI / rss_desc
        return [
          { name: '[DUGA] DLDSS-350 近所で会うジョギング中の人妻', year: 2024, providerIds: { MetaTube: 'DUGA:dahlia-0285' }, raw: { ImageUrl: 'https://img.example/3.jpg' } },
        ];
      }
      if (name === '猎杀U-571') {
        return [{ name: '猎杀U-571', year: 2000, providerIds: { Tmdb: '3536' }, raw: {} }];
      }
      return [];
    },
    apply: async (targetId, candidate) => { appliedCandidates.push({ targetId, candidate }); },
    updateItemMetadata: async (...args) => { metadataWrites.push(args); },
  };

  const service = new MediaRecognitionService(
    { connect: async () => mockClient },
    mockDb,
    { evaluate: async () => 1 },
    { get: async () => null },
    mockMatcher,
  );
  service.saveTask = async () => {};

  // 2. 手动识别抽屉回填：对历史未解析的 AV 待重试条目（如 CJOD-553-UC）自动预填标准番号 CJOD-553、年份留空
  const manualPrefill = await service.manualFields(avLibraryId, itemNeedSearch);
  assert.deepEqual(manualPrefill, { name: 'CJOD-553', nameEn: null, year: null });

  // 3. 批量识别 AV 库 4 种典型场景：已刮削直通、漏刮精确补刮、单候选番号不符拒绝、无番号直接待重试
  const avTask = { id: 'task-av-1', libraryId: avLibraryId, trigger: 'manual', status: 'checking', registered: 0, recognized: 0, retry: 0, removed: 0 };
  await service.recognizeBatch(avLib, mockClient, avTask, [...recognitionStore.values()]);

  // 全程 0 次 AI 调用、0 次 rss_desc 元数据覆盖！
  assert.equal(aiCalls, 0);
  assert.equal(rssDescCalls, 0);
  assert.equal(metadataWrites.length, 0);

  // (a) 已由 MetaTube 刮好的 DLDSS-597：不发 RemoteSearch、不发 Apply，直接标记 recognized (av_code) 并保留 MetaTube 标题与年份
  const rowScraped = recognitionStore.get(itemAlreadyScraped);
  assert.equal(rowScraped.status, 'recognized');
  assert.equal(rowScraped.matchMethod, 'av_code');
  assert.equal(rowScraped.parsedName, 'DLDSS-597');
  assert.equal(rowScraped.selectedCandidate.providerIds.MetaTube, 'JavBus:DLDSS-597');
  assert.equal(remoteSearchQueries.some(q => q.name === 'DLDSS-597'), false);

  // (b) 漏刮的 CJOD-553：以纯净番号（year: null）查询并精准提交 JavBus:CJOD-553
  const rowSearched = recognitionStore.get(itemNeedSearch);
  assert.equal(rowSearched.status, 'confirming');
  assert.equal(rowSearched.matchMethod, 'av_code');
  assert.equal(rowSearched.parsedName, 'CJOD-553');
  assert.equal(appliedCandidates.length, 1);
  assert.equal(appliedCandidates[0].targetId, itemNeedSearch);
  assert.equal(appliedCandidates[0].candidate.providerIds.MetaTube, 'JavBus:CJOD-553');

  // (c) 仅返回 1 条异番号候选的 SONE-999（即使关联了含简介的 rss_media）：严格拒绝进入 retry，不调 AI、不覆写 rss_desc
  const rowMismatch = recognitionStore.get(itemMismatchSingle);
  assert.equal(rowMismatch.status, 'retry');
  assert.equal(rowMismatch.parsedName, 'SONE-999');
  assert.match(rowMismatch.message, /无匹配番号 SONE-999/);

  // (d) 无明确番号的文件：直接进入 retry，不调 AI
  const rowCodeless = recognitionStore.get(itemCodeless);
  assert.equal(rowCodeless.status, 'retry');
  assert.match(rowCodeless.message, /未能从文件名或目录名提取到明确番号/);

  // 4. 作用范围隔离：普通电影库中的《U-571.2000.1080p.BluRay》完全走常规电影 AI 解析流程，绝不被误当成番号！
  const u571Res = await service.identify(
    normalMovieLib,
    mockClient,
    {},
    itemNormalU571,
    'U-571.2000.1080p.BluRay',
    '/MediasVol3/movies/U-571.2000.1080p.BluRay/U-571.2000.1080p.BluRay.mkv',
    null,
  );
  assert.equal(u571Res.status, 'submit');
  assert.equal(u571Res.matchMethod, 'exact');
  assert.equal(u571Res.candidate.providerIds.Tmdb, '3536');
  assert.equal(aiCalls, 2); // parse + match 正常调用常规电影流程
});

test('Jellyfin 12.4 compatibility: probe sends full MediaBrowser header and JellyfinClient recovers alternate-version items hidden from /Items?Ids=', async t => {
  const adminId = id(901);
  const primaryId = id(902);
  const alternateId = id(903);
  const deletedId = id(904);
  const apiKey = 'jf12-key/with+special=chars';
  const expectedHeader = jellyfinAuthHeader(apiKey);
  let failSingleLookup = false;
  const seenUrls = [];

  const server = createServer((req, res) => {
    assert.equal(req.headers['x-emby-token'], undefined);
    if (req.headers.authorization !== expectedHeader) {
      res.writeHead(401).end();
      return;
    }
    seenUrls.push(req.url);
    const url = new URL(req.url, 'http://127.0.0.1');
    if (req.method === 'GET' && url.pathname === '/System/Info') {
      res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ Version: '12.4.0' }));
      return;
    }
    if (req.method === 'GET' && url.pathname === '/Users') {
      res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify([
        { Id: adminId, Name: 'Admin', Policy: { IsAdministrator: true, IsDisabled: false } },
      ]));
      return;
    }
    if (req.method === 'GET' && url.pathname === '/Items') {
      // 模拟 Jellyfin 12.4 行为：/Items?Ids=... 仅返回主版本（OwnerId == null），隐藏同目录多版本从属条目。
      const requested = (url.searchParams.get('Ids') ?? '').split(',');
      const visible = requested.includes(primaryId)
        ? [{
          Id: primaryId,
          Name: 'Blade Runner',
          Path: '/movies/Blade Runner (1982)/Blade.Runner.1982.2160p.mkv',
          ProductionYear: 1982,
          ProviderIds: { Tmdb: '78' },
        }]
        : [];
      res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ Items: visible }));
      return;
    }
    if (req.method === 'GET' && url.pathname === `/Items/${alternateId}`) {
      assert.equal(url.searchParams.get('userId'), adminId);
      if (failSingleLookup) {
        res.writeHead(503).end();
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({
        Id: alternateId,
        Name: 'Blade Runner - Final Cut',
        Path: '/movies/Blade Runner (1982)/Blade.Runner.1982.Final.Cut.1080p.mkv',
        ProductionYear: 1982,
        ProviderIds: { Tmdb: '78', Imdb: 'tt0083658' },
      }));
      return;
    }
    if (req.method === 'GET' && url.pathname === `/Items/${deletedId}`) {
      assert.equal(url.searchParams.get('userId'), adminId);
      res.writeHead(404).end();
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  // 1. 系统配置探测发送完整 Client/Device/DeviceId/Version/Token 头并识别 12.4.0 版本。
  const probe = await probeConfiguredService(SystemConfigServiceName.Jellyfin, baseUrl, apiKey);
  assert.deepEqual(probe, { state: 'available', version: '12.4.0' });

  // 2. mediaPaths / mediaProviderIds / mediaItemsSummary 通过单条 /Items/{id}?userId={adminId} 找回多版本从属条目，真 404 保持缺失。
  const client = new JellyfinClient(baseUrl, apiKey);
  const paths = await client.mediaPaths([primaryId, alternateId, deletedId]);
  assert.equal(paths.get(primaryId), '/movies/Blade Runner (1982)/Blade.Runner.1982.2160p.mkv');
  assert.equal(paths.get(alternateId), '/movies/Blade Runner (1982)/Blade.Runner.1982.Final.Cut.1080p.mkv');
  assert.equal(paths.has(deletedId), false);
  // 管理员用户列表在同一 JellyfinClient 实例内仅查询 1 次。
  assert.equal(seenUrls.filter(u => u === '/Users').length, 1);

  const providers = await client.mediaProviderIds([alternateId, deletedId]);
  assert.deepEqual(providers.get(alternateId), { Tmdb: '78', Imdb: 'tt0083658' });
  assert.equal(providers.has(deletedId), false);

  const summaries = await client.mediaItemsSummary([alternateId]);
  assert.deepEqual(summaries.get(alternateId), {
    name: 'Blade Runner - Final Cut',
    year: 1982,
    providerIds: { Tmdb: '78', Imdb: 'tt0083658' },
  });

  // 3. 单条回查遇到 503 等瞬时故障时必须抛出异常，禁止误判为已移除。
  failSingleLookup = true;
  await assert.rejects(() => client.mediaPaths([alternateId]), /503/);
});
