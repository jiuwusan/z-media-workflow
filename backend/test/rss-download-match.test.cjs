const assert = require('node:assert/strict');
const { test } = require('node:test');
const { cleanRssDescription } = require('../src/util/rss-description.ts');
const { parseRssDownloadPreferences, filterRssCandidate, matchesBlockedRssMedia, planRssDownloads } = require('../src/util/rss-download-match.ts');
const { RssDownloadMatchService } = require('../src/service/rss-download-match.service.ts');
const { RssDownloadPreferencesService } = require('../src/service/rss-download-preferences.service.ts');
const { readRssItems } = require('../src/util/rss-items.ts');

const preferences = {
  enabled: true, scanIntervalMinutes: 15, queueAddIntervalSeconds: 0,
  episodeCategory: 'episodes', seasonCategory: 'seasons',
  selected: { resolution: ['1080p', '2160p'], videoCodec: ['hevc'] }, blockedWords: ' sample \n\nSample\na,b\nsample ',
};
const option = (category, value, priority = 100) => ({ category, value, priority, displayName: value, aliases: [], enabled: true });
const options = [option('resolution', '1080p', 5), option('resolution', '2160p', 10),
  option('videoCodec', 'hevc'), option('blockedWord', 'sample')];
const analysis = {
  name: 'North Shore', nameZh: null, seasonNumber: '02', releaseYear: '2026', episodes: '04,05,06',
  parseStatus: 'parsed', parseError: null, resolution: '1080p', videoCodec: 'H265', audioCodec: 'AAC',
  releaseGroup: null, dynamicRanges: [], isSeasonPackCandidate: false,
};
const categories = ['episodes', 'seasons'];

function entry(id, uid, specs = {}, title = id) {
  return {
    feed: { uid, name: 'Feed ' + uid }, article: { id, title, torrentURL: 'https://example.invalid/' + id },
    analysis: { ...analysis, ...specs },
  };
}

test('preferences validate the enable switch and preserve case-sensitive, newline-separated words', () => {
  const result = parseRssDownloadPreferences(preferences);
  assert.equal(result.settings.enabled, true);
  assert.equal(result.settings.queueAddIntervalSeconds, 0);
  assert.equal(Object.hasOwn(parseRssDownloadPreferences({ ...preferences, feedUids: ['a'] }).settings, 'feedUids'), false);
  assert.deepEqual(result.blockedWords, ['sample', 'Sample', 'a,b']);
  const priorities = [{ category: 'resolution', value: '1080p', priority: 3 }];
  assert.deepEqual(parseRssDownloadPreferences({ ...preferences, priorities }).priorities, priorities);
  assert.throws(() => parseRssDownloadPreferences({ ...preferences, priorities: [...priorities, ...priorities] }), /重复/);
  const unconfigured = parseRssDownloadPreferences({ ...preferences, selected: {}, episodeCategory: null, seasonCategory: null });
  assert.equal(unconfigured.settings.enabled, true);
  assert.equal(unconfigured.settings.episodeCategory, null);
  assert.equal(parseRssDownloadPreferences({ ...preferences, enabled: false, selected: {} }).settings.enabled, false);
});

test('preferences enable scanning without requiring a dictionary, categories or an upstream request', async () => {
  let saved = { enabled: false, feedUids: ['deleted'], revision: 'legacy' };
  const dictionary = { find: async () => [], save: async () => {} };
  const manager = { getRepository: entity => entity.name === 'SystemConfig'
    ? { findOne: async () => ({ value: saved }) } : dictionary };
  const service = new RssDownloadPreferencesService(
    { update: async (_key, mutate) => { saved = await mutate(saved, manager); } },
    { transaction: async work => work(manager) },
    { readDownloadSnapshot: async () => assert.fail('saving should not query qBittorrent') },
  );
  assert.equal(Object.hasOwn(await service.read(), 'feedUids'), false);
  const initial = { ...preferences, selected: {}, blockedWords: '', episodeCategory: null, seasonCategory: null };
  assert.equal((await service.save(initial)).enabled, true);
  assert.equal(Object.hasOwn(saved, 'feedUids'), false);
  const initialRevision = saved.revision;
  await service.save({ ...initial, episodeCategory: 'unavailable' });
  assert.notEqual(saved.revision, initialRevision);
});

test('filters OR within a category, AND across categories, and applies literal case-sensitive exclusions', () => {
  const settings = parseRssDownloadPreferences(preferences).settings;
  assert.equal(filterRssCandidate(entry('A', 'a', {}, 'Movie Sample'), options, settings, categories).status, 'matched');
  assert.equal(filterRssCandidate(entry('A', 'a', {}, 'Movie sample'), options, settings, categories).status, 'blocked');
  assert.equal(filterRssCandidate(entry('A', 'a', {resolution: '2160p'}), options, settings, categories).status, 'matched');
  assert.equal(filterRssCandidate(entry('A', 'a', {videoCodec: 'AV1'}), options, settings, categories).status, 'filtered');
  assert.equal(filterRssCandidate(entry('A', 'a', {videoCodec: null}), options, settings, categories).status, 'filtered');
  assert.equal(filterRssCandidate(entry('A', 'a'), [], settings, categories).status, 'filtered');
  assert.equal(filterRssCandidate(entry('A', 'a'), options, settings, ['seasons']).status, 'category_unavailable');
});

test('ranks across feeds and only records unoccupied episodes with a null qBittorrent hash', () => {
  const settings = parseRssDownloadPreferences(preferences).settings;
  const a = filterRssCandidate(entry('A', 'a'), options, settings, categories);
  const b = filterRssCandidate(entry('B', 'b', {resolution:'2160p',episodes:'05,06,07'}), options, settings, categories);
  const high = planRssDownloads([b, a], [], []);
  assert.deepEqual(high.pending.map(row => [row.rssName,row.title,row.episodes,row.torrentHash,row.status]), [
    ['Feed a','A','04,05,06',null,'pending'], ['Feed b','B','07',null,'pending'],
  ]);
  assert.equal(high.pendingMedia.length, 1);
  assert.ok(high.pending.every(row => row.mediaId === high.pendingMedia[0].id && row.type === 'episode'));
  assert.ok(high.pending.every(row => ['name','nameZh','releaseYear','seasonNumber','isEnded'].every(key=>!Object.hasOwn(row,key))));
  const repeated = planRssDownloads([b, a], high.pendingMedia, high.pending);
  assert.equal(repeated.pending.length, 0);
  assert.deepEqual(repeated.decisions.map(item => item.status), ['duplicate', 'duplicate']);
});

test('a retained season record blocks later candidates regardless of download outcome', () => {
  const settings = parseRssDownloadPreferences(preferences).settings;
  const episode = filterRssCandidate(entry('E', 'a'), options, settings, categories);
  const season = filterRssCandidate(entry('S', 'b', {isSeasonPackCandidate:true,episodes:''}), options, settings, categories);
  const first = planRssDownloads([episode, season], [], []);
  assert.deepEqual(first.pending.map(row => row.type), ['season']);
  assert.equal(first.pendingMedia[0].isEnded, true);
  const failed = {...first.pending[0],status:'failed'};
  const later = planRssDownloads([episode], first.pendingMedia, [failed]);
  assert.equal(later.pending.length, 0);
  const deleted = planRssDownloads([episode], [{...first.pendingMedia[0],isEnded:false}], []);
  assert.equal(deleted.pending[0].type, 'episode');
});

function matchHarness(delivery = { deliver: async () => new Set() }) {
  const { settings } = parseRssDownloadPreferences(preferences);
  const dictionary = options.map(option => ({ ...option }));
  const rows = [];
  const mediaRows = [];
  const cursor = new Map();
  const calls = [];
  const queries = [];
  const items = [
    { uid: 'a', name: 'Feed a', articles: [entry('A', 'a').article] },
    { uid: 'b', name: 'Feed b', articles: [entry('B', 'b').article] },
  ];
  const failures = { database: false, analysis: false };
  const media = { findBy: async scopes => mediaRows.filter(row => scopes.some(scope =>
    (scope.seasonNumber === undefined || row.seasonNumber === scope.seasonNumber)
      && (scope.name ? row.name?.toLowerCase() === scope.name.toLowerCase() : row.nameZh === scope.nameZh)
      && (scope.releaseYear === undefined || (typeof scope.releaseYear === 'string'
        ? row.releaseYear === scope.releaseYear : row.releaseYear === null)))),
    insert: async entries => { mediaRows.push(...entries); },
    update: async ({id},changes) => { Object.assign(mediaRows.find(row=>row.id===id),changes); },
  };
  const downloads = { find: async ({where}) => {
    queries.push(where);
    if (where.torrentURL) return rows.filter(row=>where.torrentURL.value.includes(row.torrentURL));
    return rows.filter(row=>where.mediaId.value.includes(row.mediaId) && row.type === where.type);
  }, insert: async entries => {
    if (failures.database) throw new Error('database insert failed');
    rows.push(...entries);
  } };
  const getRepository = entity => entity.name === 'SystemConfig' ? { findOne: async () => ({ value: settings }) }
    : entity.name === 'RssMedia' ? media : downloads;
  let reads = 0;
  const service = new RssDownloadMatchService(
    { snapshot: async () => ({ settings: { ...settings }, options: dictionary.map(option => ({ ...option })) }) },
    { readDownloadSnapshot: async () => { reads++; return { clientKey: 'qbt-home', items, categories }; } },
    { inspect: async (title, remember) => {
      calls.push([title, remember]);
      if (failures.analysis && title === 'C') throw new Error('upstream');
      if (title === 'S') return { ...analysis, isSeasonPackCandidate:true, episodes:'' };
      if (title === 'NEW') return { ...analysis, episodes:'08' };
      return title === 'B' ? { ...analysis, resolution: '2160p', episodes: '05,06,07' } : analysis;
    } },
    { getRepository, transaction: async work => {
      const before = [...mediaRows];
      try {return await work({getRepository});}
      catch (error) {mediaRows.splice(0,mediaRows.length,...before);throw error;}
    } },
    { get: async key => cursor.get(key) ?? null, set: async (key, value) => { cursor.set(key, value); } },
    { getMany: async () => new Map() },
    delivery,
  );
  return { service, rows, mediaRows, queries, cursor, calls, failures, items, settings, dictionary, get reads() { return reads; } };
}

test('an empty dictionary still scans unblocked titles and short-circuits keyword-blocked titles before AI recognition', async () => {
  const h = matchHarness({ deliver: async urls => {
    assert.deepEqual(urls, []);
    return new Set();
  } });
  h.dictionary.splice(0, h.dictionary.length, option('blockedWord', 'sample'));
  h.settings.episodeCategory = null;
  h.settings.seasonCategory = null;
  h.items[0].articles.push(entry('C', 'a', {}, 'C sample').article, { id: 'D', title: 'D' });

  assert.deepEqual(await h.service.scan(() => false), { processed: 4, failed: 0, queued: 0 });
  // 命中关键词屏蔽的 'C sample' 直接跳过识别与后续全部步骤，但同样推进游标计入已处理。
  assert.deepEqual(h.calls, [['A', true], ['D', true], ['B', true]]);
  await h.service.scan(() => false);
  assert.equal(h.calls.length, 3);
  assert.deepEqual(h.rows, []);
});

test('a new preference revision only re-matches the articles retained in the current snapshot', async () => {
  const h = matchHarness();
  h.items[0].articles.push({ ...entry('NEW', 'a').article });
  h.dictionary.forEach(option => { option.enabled = false; });
  assert.equal((await h.service.scan(() => false)).queued, 0);
  assert.deepEqual(h.calls.map(([title]) => title), ['A', 'NEW', 'B']);

  h.items[0].articles.shift();
  h.dictionary.find(option => option.value === '1080p').enabled = true;
  h.settings.revision = 'parameters-updated';
  h.calls.length = 0;
  assert.equal((await h.service.scan(() => false)).queued, 1);
  assert.deepEqual(h.calls.map(([title]) => title), ['NEW', 'B']);
  assert.deepEqual(h.rows.map(row => row.torrentURL), ['https://example.invalid/NEW']);

  h.settings.revision = 'parameters-saved-again';
  assert.equal((await h.service.scan(() => false)).queued, 0);
  assert.equal(h.rows.length, 1);
});

test('queue delivery runs after commit and a lost response retains the affected cursor', async () => {
  const deliveries = [];
  let fail = true;
  const h = matchHarness({
    enabled: true,
    deliver: async urls => {
      assert.equal(h.rows.length, 2);
      deliveries.push(urls);
      return fail ? new Set(['https://example.invalid/A']) : new Set();
    },
  });
  h.failures.database = true;
  await assert.rejects(() => h.service.scan(() => false), /database insert failed/);
  assert.equal(deliveries.length, 0);
  h.failures.database = false;
  assert.equal((await h.service.scan(() => false)).queued, 2);
  assert.equal(h.cursor.size, 1);
  fail = false;
  assert.equal((await h.service.scan(() => false)).queued, 0);
  assert.deepEqual(deliveries, [
    ['https://example.invalid/A', 'https://example.invalid/B'], ['https://example.invalid/A'],
  ]);
  assert.equal(h.cursor.size, 2);
});

test('preview reads episode records only for matched media and checks candidate URLs separately', async () => {
  const h = matchHarness();
  h.mediaRows.push(
    {id:'relevant',name:'North Shore',nameZh:null,seasonNumber:'02',releaseYear:'2026',isEnded:false},
    {id:'unrelated',name:'North Shore',nameZh:null,seasonNumber:'03',releaseYear:'2026',isEnded:false},
  );
  h.rows.push(
    {id:'matched-record',mediaId:'relevant',type:'episode',episodes:'05,06',torrentURL:'https://example.invalid/old'},
    {id:'unrelated-record',mediaId:'unrelated',type:'episode',episodes:'04,07',torrentURL:'https://example.invalid/other'},
  );
  const preview = await h.service.preview();
  assert.deepEqual(h.queries.map(where=>[where.torrentURL?.value, where.mediaId?.value]),[
    [['https://example.invalid/A','https://example.invalid/B'],undefined],
    [undefined,['relevant']],
  ]);
  assert.deepEqual(preview.items.map(row=>row.episodes),['04','07']);
});

test('removing a season lets deferred episodes match without requeuing the processed season article', async () => {
  const h = matchHarness();
  h.items.splice(0,h.items.length,{uid:'a',name:'Feed a',articles:[entry('E','a').article,entry('S','a').article]});
  assert.equal((await h.service.scan(() => false)).queued,1);
  assert.equal(h.rows[0].type,'season');
  assert.equal(h.mediaRows[0].createdAt.getTime(), h.rows[0].createdAt.getTime());
  assert.equal(h.mediaRows[0].endedAt.getTime(), h.rows[0].createdAt.getTime());
  h.rows[0].status = 'failed';
  assert.equal((await h.service.scan(() => false)).queued,0);
  h.rows.pop();
  h.mediaRows[0].isEnded = false;
  h.calls.length = 0;
  assert.equal((await h.service.scan(() => false)).queued,1);
  assert.equal(h.rows[0].type,'episode');
  assert.deepEqual(h.calls,[['E',true]]);
});

test('preview calculates outcomes with saved preferences even when auto-download is off and remains read-only', async () => {
  const h = matchHarness();
  h.settings.enabled = false;
  assert.equal((await h.service.scan(() => false)).queued, 0);
  assert.equal(h.reads, 0);
  const preview = await h.service.preview();
  assert.deepEqual(preview.items.map(row => [row.displayName,row.episodes,row.fileStatus]), [
    ['North Shore','04,05,06','pending_verification'], ['North Shore','07','pending_verification'],
  ]);
  assert.deepEqual(h.calls, [['A', false], ['B', false]]);
  assert.deepEqual(h.rows, []);
  assert.equal(h.cursor.size, 0);
  assert.equal(Object.hasOwn(preview.items[0], 'torrentURL'), false);
});

test('preview and scanning include current and newly added root feeds even without a UID', async () => {
  const h = matchHarness();
  h.settings.feedUids = ['a'];
  assert.deepEqual((await h.service.preview()).items.map(row => row.feedName), ['Feed a', 'Feed b']);
  assert.equal((await h.service.scan(() => false)).queued, 2);
  h.items.push(...readRssItems({
    'New feed': { url: 'https://example.invalid/new-feed', articles: [entry('NEW', 'new').article] },
    Folder: { Nested: { url: 'https://example.invalid/nested-feed', articles: [entry('NESTED', 'nested').article] } },
  }));
  const preview = (await h.service.preview()).items;
  assert.deepEqual(preview.map(row => row.feedName), ['Feed a', 'Feed b', 'New feed']);
  const added = preview.at(-1);
  assert.ok(added?.feedUid);
  assert.equal(added.episodes, '08');
  assert.equal((await h.service.scan(() => false)).queued, 1);
  assert.equal(h.rows.at(-1).rssName, 'New feed');
  assert.equal(h.cursor.size, 3);
  assert.equal((await h.service.scan(() => false)).queued, 0);
});

test('only advances download cursors after commit, then retries failed or newly arrived articles', async () => {
  const h = matchHarness();
  h.failures.database = true;
  await assert.rejects(() => h.service.scan(() => false), /database insert failed/);
  assert.equal(h.cursor.size, 0);
  assert.equal(h.rows.length, 0);
  h.failures.database = false;
  assert.equal((await h.service.scan(() => false)).queued, 2);
  assert.equal(h.cursor.size, 2);
  assert.ok([...h.cursor.keys()].every(key => key.startsWith('rss-download:match-cursor:')));
  h.calls.length = 0;
  assert.equal((await h.service.scan(() => false)).processed, 0);
  assert.deepEqual(h.calls, []);
  h.items[0].articles.push(entry('C', 'a').article);
  h.failures.analysis = true;
  assert.equal((await h.service.scan(() => false)).failed, 1);
  assert.equal(h.rows.length, 2);
  h.failures.analysis = false;
  assert.equal((await h.service.scan(() => false)).processed, 1);
  assert.equal(h.rows.length, 2);
  assert.deepEqual(h.calls, [['C',true], ['C',true]]);
});

test('retention and extra-video filter settings validate bounds and default cleanly on legacy configurations', async () => {
  assert.equal(parseRssDownloadPreferences(preferences).settings.excludeExtraVideos, true);
  assert.equal(parseRssDownloadPreferences({ ...preferences, excludeExtraVideos: false }).settings.excludeExtraVideos, false);
  assert.throws(() => parseRssDownloadPreferences({ ...preferences, excludeExtraVideos: 'no' }), /过滤非正片视频开关/);
  assert.equal(parseRssDownloadPreferences(preferences).settings.retentionCleanupEnabled, false);
  assert.equal(parseRssDownloadPreferences(preferences).settings.retentionDays, 60);
  const custom = parseRssDownloadPreferences({ ...preferences, retentionCleanupEnabled: true, retentionDays: 90 }).settings;
  assert.equal(custom.retentionCleanupEnabled, true);
  assert.equal(custom.retentionDays, 90);
  assert.throws(() => parseRssDownloadPreferences({ ...preferences, retentionCleanupEnabled: 'yes' }), /开关/);
  assert.throws(() => parseRssDownloadPreferences({ ...preferences, retentionDays: 0 }), /完结保留天数/);
  assert.throws(() => parseRssDownloadPreferences({ ...preferences, retentionDays: 3651 }), /完结保留天数/);
  assert.throws(() => parseRssDownloadPreferences({ ...preferences, retentionDays: 12.5 }), /完结保留天数/);

  let saved = { enabled: false };
  const manager = { getRepository: entity => entity.name === 'SystemConfig'
    ? { findOne: async () => ({ value: saved }) } : { find: async () => [], save: async () => {} } };
  const service = new RssDownloadPreferencesService(
    { update: async (_key, mutate) => { saved = await mutate(saved, manager); } },
    { transaction: async work => work(manager) },
    { readDownloadSnapshot: async () => assert.fail('saving should not query qBittorrent') },
  );
  const initial = await service.read();
  assert.equal(initial.excludeExtraVideos, true);
  assert.equal(initial.retentionCleanupEnabled, false);
  assert.equal(initial.retentionDays, 60);
  const updated = await service.save({ ...preferences, selected: {}, blockedWords: '', excludeExtraVideos: false, retentionCleanupEnabled: true, retentionDays: 45 });
  assert.equal(updated.excludeExtraVideos, false);
  assert.equal(updated.retentionCleanupEnabled, true);
  assert.equal(updated.retentionDays, 45);
});

test('blocked media prevents re-ingestion by matching either English or Chinese name with season and compatible year (later seasons ignore year)', () => {
  const settings = parseRssDownloadPreferences(preferences).settings;
  const blockedS1 = {
    id: 'blocked-s1', name: 'North Shore', nameZh: '北海岸', releaseYear: '2026', seasonNumber: '01',
    isEnded: false, createdAt: null, endedAt: null, status: 'blocked', statusUpdatedAt: new Date(), cleanupNote: null,
  };
  const blockedS2 = {
    id: 'blocked-s2', name: 'Good Partner', nameZh: '好搭档2', releaseYear: '2026', seasonNumber: '02',
    isEnded: false, createdAt: null, endedAt: null, status: 'blocked', statusUpdatedAt: new Date(), cleanupNote: null,
  };
  // S01 仍严格核对双方非空年份
  assert.equal(matchesBlockedRssMedia(blockedS1, { name: 'north shore', nameZh: '另一译名', releaseYear: '2026', seasonNumber: '01' }), true);
  assert.equal(matchesBlockedRssMedia(blockedS1, { name: 'Other Name', nameZh: '北海岸', releaseYear: '2026', seasonNumber: '01' }), true);
  assert.equal(matchesBlockedRssMedia(blockedS1, { name: 'North Shore', nameZh: null, releaseYear: null, seasonNumber: '01' }), true);
  assert.equal(matchesBlockedRssMedia({ ...blockedS1, releaseYear: null }, { name: 'North Shore', nameZh: null, releaseYear: '2026', seasonNumber: '01' }), true);
  assert.equal(matchesBlockedRssMedia(blockedS1, { name: 'North Shore', nameZh: '北海岸', releaseYear: '2025', seasonNumber: '01' }), false);
  assert.equal(matchesBlockedRssMedia(blockedS1, { name: 'North Shore', nameZh: '北海岸', releaseYear: '2026', seasonNumber: '02' }), false);
  assert.equal(matchesBlockedRssMedia({ ...blockedS1, status: 'active' }, { name: 'North Shore', nameZh: '北海岸', releaseYear: '2026', seasonNumber: '01' }), false);
  assert.equal(matchesBlockedRssMedia({ ...blockedS1, seasonNumber: '01,02' }, { name: 'North Shore', nameZh: null, releaseYear: '2026', seasonNumber: '01' }), true);
  assert.equal(matchesBlockedRssMedia({ ...blockedS1, seasonNumber: '01,02' }, { name: 'North Shore', nameZh: null, releaseYear: '2025', seasonNumber: '01' }), false);
  assert.equal(matchesBlockedRssMedia({ ...blockedS1, seasonNumber: '01,02' }, { name: 'North Shore', nameZh: null, releaseYear: '2025', seasonNumber: '01,02' }), false);

  // 重叠季号全部 > 01 时忽略年份差异（如屏蔽 好搭档2 2026 S02 后同步拦截 Good Partner 2024 S02）
  assert.equal(matchesBlockedRssMedia(blockedS2, { name: 'Good Partner', nameZh: '好搭档', releaseYear: '2024', seasonNumber: '02' }), true);
  assert.equal(matchesBlockedRssMedia(blockedS2, { name: 'Good Partner', nameZh: '好搭档', releaseYear: '2024', seasonNumber: '01,02' }), true);
  assert.equal(matchesBlockedRssMedia({ ...blockedS1, seasonNumber: '01,02' }, { name: 'North Shore', nameZh: null, releaseYear: '2024', seasonNumber: '02' }), true);

  const altZh = filterRssCandidate(entry('ALT', 'a', { name: 'north shore', nameZh: '北岸风云', releaseYear: '2026', seasonNumber: '01' }), options, settings, categories);
  const noYear = filterRssCandidate(entry('NOYR', 'a', { name: null, nameZh: '北海岸', releaseYear: null, seasonNumber: '01' }), options, settings, categories);
  assert.equal(noYear.status, 'needs_review');
  const diffYearS1 = filterRssCandidate(entry('DIFF-S1', 'a', { name: 'North Shore', nameZh: '北海岸', releaseYear: '2024', seasonNumber: '01' }), options, settings, categories);
  const diffYearS2 = filterRssCandidate(entry('DIFF-S2', 'a', { name: 'Good Partner', nameZh: '好搭档', releaseYear: '2024', seasonNumber: '02' }), options, settings, categories);
  const plan = planRssDownloads([altZh, noYear, diffYearS1, diffYearS2], [blockedS1, blockedS2], []);
  assert.deepEqual(plan.decisions.map(item => [item.article.id, item.status, item.reason]), [
    ['ALT', 'blocked', '媒体已屏蔽，禁止再入库'],
    ['NOYR', 'needs_review', '标题缺少明确的发行年份'],
    ['DIFF-S1', 'matched', plan.decisions[2].reason],
    ['DIFF-S2', 'blocked', '媒体已屏蔽，禁止再入库'],
  ]);
  assert.equal(plan.pending.length, 1);
  assert.equal(plan.pendingMedia[0].releaseYear, '2024');
  assert.equal(plan.pendingMedia[0].seasonNumber, '01');
  assert.equal(plan.pendingMedia[0].status, 'active');
});

test('match service loads cross-year blocked records when scanning later-season candidates', async () => {
  const h = matchHarness();
  // 默认 analysis 为 North Shore S02 2026；库中存在不同年份（2024）的同剧 S02 已屏蔽记录
  h.mediaRows.push({
    id: 'blocked-cross-year', name: 'North Shore', nameZh: '北海岸', releaseYear: '2024', seasonNumber: '02',
    isEnded: false, status: 'blocked', statusUpdatedAt: new Date(), cleanupNote: null,
  });
  const preview = await h.service.preview();
  assert.deepEqual(preview.items.map(item => [item.status, item.reason]), [
    ['blocked', '媒体已屏蔽，禁止再入库'],
    ['blocked', '媒体已屏蔽，禁止再入库'],
  ]);
  assert.equal((await h.service.scan(() => false)).queued, 0);
  assert.equal(h.rows.length, 0);
});

test('multi-season pack plans as ended season record and defers overlapping single-season episodes', () => {
  const settings = parseRssDownloadPreferences(preferences).settings;
  const multi = filterRssCandidate(entry('MULTI', 'a', {
    name: null, nameZh: '贵妃生存法则', releaseYear: '2023', seasonNumber: '01,02', episodes: '', isSeasonPackCandidate: true,
  }), options, settings, categories);
  const first = planRssDownloads([multi], [], []);
  assert.equal(first.pending.length, 1);
  assert.equal(first.pending[0].type, 'season');
  assert.equal(first.pendingMedia[0].seasonNumber, '01,02');
  assert.equal(first.pendingMedia[0].isEnded, true);

  const s1Ep = filterRssCandidate(entry('S1E01', 'a', {
    name: null, nameZh: '贵妃生存法则', releaseYear: '2023', seasonNumber: '01', episodes: '01', isSeasonPackCandidate: false,
  }), options, settings, categories);
  const s2Pack = filterRssCandidate(entry('S2ALL', 'b', {
    name: null, nameZh: '贵妃生存法则', releaseYear: '2023', seasonNumber: '02', episodes: '', isSeasonPackCandidate: true,
  }), options, settings, categories);
  const s3Ep = filterRssCandidate(entry('S3E01', 'a', {
    name: null, nameZh: '贵妃生存法则', releaseYear: '2023', seasonNumber: '03', episodes: '01', isSeasonPackCandidate: false,
  }), options, settings, categories);
  const second = planRssDownloads([s1Ep, s2Pack, s3Ep], first.pendingMedia, first.pending);
  assert.deepEqual(second.decisions.map(item => [item.article.id, item.status]), [
    ['S1E01', 'deferred'],
    ['S2ALL', 'deferred'],
    ['S3E01', 'matched'],
  ]);
  assert.equal(second.pending.length, 1);
  assert.equal(second.pendingMedia[0].seasonNumber, '03');
});

test('movies use movieCategory safety switch, pick highest-priority version per batch, deduplicate across batches, and isolate from same-name series', () => {
  const movieSettings = parseRssDownloadPreferences({ ...preferences, movieCategory: 'movies' }).settings;
  const noMovieSettings = parseRssDownloadPreferences(preferences).settings;
  assert.equal(noMovieSettings.movieCategory, null);
  assert.equal(movieSettings.movieCategory, 'movies');

  const movieAnalysis = {
    mediaType: 'movie', name: null, nameZh: '幕后之眼', seasonNumber: null, releaseYear: '2026',
    episodes: '', resolution: '1080p', videoCodec: 'H265', audioCodec: 'AAC',
    releaseGroup: 'HDSWEB', dynamicRanges: [], isSeasonPackCandidate: false, parseStatus: 'parsed', parseError: null,
  };
  const allCategories = ['episodes', 'seasons', 'movies'];

  // 未配置 movieCategory 时电影返回 category_unavailable，不误入队。
  const mNoCat = filterRssCandidate(entry('M-1080', 'a', movieAnalysis), options, noMovieSettings, allCategories);
  assert.equal(mNoCat.status, 'category_unavailable');
  assert.equal(mNoCat.reason, '电影分类不可用');

  // 电影提取不到年份时丢弃（needs_review），不入队。
  const mNoYear = filterRssCandidate(entry('M-NOYEAR', 'a', { ...movieAnalysis, releaseYear: null }), options, movieSettings, allCategories);
  assert.equal(mNoYear.status, 'needs_review');

  // 同批出现同电影 2160p（优先级 10）与 1080p（优先级 5），择优只入队 1080p，另一条标为 duplicate。
  const m1080 = filterRssCandidate(entry('M-1080', 'a', { ...movieAnalysis, resolution: '1080p' }), options, movieSettings, allCategories);
  const m2160 = filterRssCandidate(entry('M-2160', 'b', { ...movieAnalysis, resolution: '2160p' }), options, movieSettings, allCategories);
  assert.equal(m1080.status, 'matched');
  assert.equal(m1080.category, 'movies');
  const first = planRssDownloads([m2160, m1080], [], []);
  assert.equal(first.pending.length, 1);
  assert.equal(first.pending[0].type, 'movie');
  assert.equal(first.pending[0].title, 'M-1080');
  assert.equal(first.pending[0].episodes, '');
  assert.equal(first.pendingMedia.length, 1);
  assert.equal(first.pendingMedia[0].type, 'movie');
  assert.equal(first.pendingMedia[0].releaseYear, '2026');
  assert.equal(first.pendingMedia[0].seasonNumber, '');
  assert.equal(first.pendingMedia[0].isEnded, true);
  assert.deepEqual(first.decisions.map(item => [item.article.id, item.status]), [
    ['M-2160', 'duplicate'],
    ['M-1080', 'matched'],
  ]);

  // 跨批再出现同片名其他版本不洗版；但同名剧集仍可独立入库，互不干扰。
  const mLater = filterRssCandidate(entry('M-LATER', 'b', { ...movieAnalysis, resolution: '2160p' }), options, movieSettings, allCategories);
  const sameNameSeries = filterRssCandidate(entry('S-EP1', 'a', {
    mediaType: 'series', name: null, nameZh: '幕后之眼', seasonNumber: '01', releaseYear: '2026', episodes: '01',
  }), options, movieSettings, allCategories);
  const second = planRssDownloads([mLater, sameNameSeries], first.pendingMedia, first.pending);
  assert.deepEqual(second.decisions.map(item => [item.article.id, item.status]), [
    ['M-LATER', 'duplicate'],
    ['S-EP1', 'matched'],
  ]);
  assert.equal(second.pending.length, 1);
  assert.equal(second.pending[0].type, 'episode');

  // 屏蔽电影仅阻断同片名电影，不阻断同名剧集，且严格隔离单部与合集。
  const blockedMovie = {
    id: 'blocked-movie', type: 'movie', name: 'Without Remorse', nameZh: '无名火之歃血同盟',
    releaseYear: '2026', seasonNumber: '', isEnded: true, createdAt: null, endedAt: null,
    status: 'blocked', statusUpdatedAt: new Date(), cleanupNote: null, mixedDir: null,
  };
  assert.equal(matchesBlockedRssMedia(blockedMovie, { mediaType: 'movie', name: 'without remorse', nameZh: null, releaseYear: '2026', seasonNumber: null }), true);
  assert.equal(matchesBlockedRssMedia(blockedMovie, { mediaType: 'movie', name: null, nameZh: '无名火之歃血同盟', releaseYear: null, seasonNumber: null }), true);
  assert.equal(matchesBlockedRssMedia(blockedMovie, { mediaType: 'movie', name: 'Without Remorse', nameZh: null, releaseYear: '2021', seasonNumber: null }), false);
  assert.equal(matchesBlockedRssMedia(blockedMovie, { mediaType: 'movie', name: 'Without Remorse', nameZh: null, releaseYear: '2021,2026', seasonNumber: null }), false);
  assert.equal(matchesBlockedRssMedia(blockedMovie, { mediaType: 'series', name: 'Without Remorse', nameZh: '无名火之歃血同盟', releaseYear: '2026', seasonNumber: '01' }), false);

  // 跨年电影合集（如 SAW 2004,2017）独立成条，不与单部 Saw 2004 合并/去重/误屏蔽，但同区间合集正常去重。
  const sawSingle = {
    id: 'saw-single', type: 'movie', name: 'SAW', nameZh: '电锯惊魂', releaseYear: '2004',
    seasonNumber: '', isEnded: true, createdAt: null, endedAt: null, status: 'blocked', statusUpdatedAt: new Date(), cleanupNote: null, mixedDir: null,
  };
  const sawLegacyNull = {
    id: 'saw-legacy-null', type: 'movie', name: 'SAW', nameZh: null, releaseYear: null,
    seasonNumber: '', isEnded: true, createdAt: null, endedAt: null, status: 'active', statusUpdatedAt: null, cleanupNote: null, mixedDir: null,
  };
  const sawPack1080 = filterRssCandidate(entry('SAW-1080', 'a', {
    mediaType: 'movie', name: 'SAW', nameZh: null, seasonNumber: null, releaseYear: '2004,2017',
    episodes: '', resolution: '1080p', videoCodec: 'H265', audioCodec: 'DTS-HD MA', releaseGroup: 'BeiTai',
  }), options, movieSettings, allCategories);
  const sawPack2160 = filterRssCandidate(entry('SAW-2160', 'b', {
    mediaType: 'movie', name: 'SAW', nameZh: null, seasonNumber: null, releaseYear: '2004,2017',
    episodes: '', resolution: '2160p', videoCodec: 'H265', audioCodec: 'DTS-HD MA', releaseGroup: 'BeiTai',
  }), options, movieSettings, allCategories);
  assert.equal(sawPack1080.status, 'matched');
  const packPlan = planRssDownloads([sawPack2160, sawPack1080], [sawSingle, sawLegacyNull], []);
  assert.equal(packPlan.pending.length, 1);
  assert.equal(packPlan.pending[0].title, 'SAW-1080');
  assert.equal(packPlan.pendingMedia.length, 1);
  assert.equal(packPlan.pendingMedia[0].releaseYear, '2004,2017');
  assert.deepEqual(packPlan.decisions.map(item => [item.article.id, item.status]), [
    ['SAW-2160', 'duplicate'],
    ['SAW-1080', 'matched'],
  ]);
  // 已屏蔽合集仅阻断同区间合集，不阻断单部 Saw 2004。
  const blockedPack = { ...packPlan.pendingMedia[0], status: 'blocked' };
  assert.equal(matchesBlockedRssMedia(blockedPack, { mediaType: 'movie', name: 'SAW', nameZh: null, releaseYear: '2004,2017', seasonNumber: null }), true);
  assert.equal(matchesBlockedRssMedia(blockedPack, { mediaType: 'movie', name: 'SAW', nameZh: null, releaseYear: '2004', seasonNumber: null }), false);
  // 同年区间或剧集年份区间在 filterRssCandidate 层兜底丢弃。
  const sameYearPack = filterRssCandidate(entry('SAME-YR', 'a', {
    mediaType: 'movie', name: 'Dual', nameZh: null, seasonNumber: null, releaseYear: '2024,2024', episodes: '',
  }), options, movieSettings, allCategories);
  assert.equal(sameYearPack.status, 'needs_review');
  const seriesRange = filterRssCandidate(entry('SERIES-RNG', 'a', {
    mediaType: 'series', name: 'North Shore', nameZh: null, seasonNumber: '01', releaseYear: '2024,2026', episodes: '01',
  }), options, movieSettings, allCategories);
  assert.equal(seriesRange.status, 'needs_review');
});

test('cleanRssDescription strips MediaInfo/screenshot tails and planRssDownloads persists description without clobbering existing values', () => {
  const hdskyRaw = '<img alt="image" src="https://img.hdsky.me/images/2026/12/25/TpYDrd.jpg" /><br />* 片名 大盛来了个女法医<br />* 剧情 悬疑故事<br /><b>【影片参数】</b><br />General Information:<br />File Name: xxx';
  const cleaned = cleanRssDescription(hdskyRaw);
  assert.ok(cleaned.includes('TpYDrd.jpg'));
  assert.ok(cleaned.includes('大盛来了个女法医'));
  assert.equal(cleaned.includes('影片参数'), false);
  assert.equal(cleaned.includes('General Information'), false);
  assert.equal(cleanRssDescription('<br />\r\n &nbsp; <br />'), null);
  assert.equal(cleanRssDescription('   '), null);

  const settings = parseRssDownloadPreferences(preferences).settings;
  const firstCandidate = filterRssCandidate({
    ...entry('EP1', 'a', { name: null, nameZh: '大盛来了个女法医', seasonNumber: '01', releaseYear: '2026', episodes: '01' }),
    article: { id: 'EP1', title: 'EP1', torrentURL: 'https://example.invalid/ep1', description: '<br /><br />' },
  }, options, settings, categories);
  const firstPlan = planRssDownloads([firstCandidate], [], []);
  assert.equal(firstPlan.pendingMedia[0].description, null);

  // 后续分集带来非空简介时自动补全已有 rss_media.description。
  const secondCandidate = filterRssCandidate({
    ...entry('EP2', 'a', { name: null, nameZh: '大盛来了个女法医', seasonNumber: '01', releaseYear: '2026', episodes: '02' }),
    article: { id: 'EP2', title: 'EP2', torrentURL: 'https://example.invalid/ep2', description: hdskyRaw },
  }, options, settings, categories);
  const secondPlan = planRssDownloads([secondCandidate], firstPlan.pendingMedia, firstPlan.pending);
  assert.equal(secondPlan.updatedMedia.length, 1);
  assert.equal(secondPlan.updatedMedia[0].description, cleaned);

  // 已有非空 description 时不被后续空简介覆盖。
  const thirdCandidate = filterRssCandidate({
    ...entry('EP3', 'a', { name: null, nameZh: '大盛来了个女法医', seasonNumber: '01', releaseYear: '2026', episodes: '03' }),
    article: { id: 'EP3', title: 'EP3', torrentURL: 'https://example.invalid/ep3', description: '<br />' },
  }, options, settings, categories);
  const thirdPlan = planRssDownloads([thirdCandidate], secondPlan.updatedMedia, [...firstPlan.pending, ...secondPlan.pending]);
  assert.equal(thirdPlan.updatedMedia.length, 0);

  // 电影入库同样清洗并保存 rss_media.description，供媒体识别简介兜底使用。
  const movieSettings = parseRssDownloadPreferences({ ...preferences, movieCategory: 'movies' }).settings;
  const movieCandidate = filterRssCandidate({
    ...entry('MOV1', 'a', { mediaType: 'movie', name: null, nameZh: '青蛇轮回', seasonNumber: null, releaseYear: '2026', episodes: '' }),
    article: { id: 'MOV1', title: 'MOV1', torrentURL: 'https://example.invalid/mov1', description: hdskyRaw },
  }, options, movieSettings, [...categories, 'movies']);
  const moviePlan = planRssDownloads([movieCandidate], [], []);
  assert.equal(moviePlan.pendingMedia[0].type, 'movie');
  assert.equal(moviePlan.pendingMedia[0].description, cleaned);
});

test('single analysis_error does not head-of-line block later articles while 3 consecutive errors circuit-break the feed', async () => {
  const h = matchHarness();
  h.items.splice(0, h.items.length, {
    uid: 'a',
    name: 'Feed a',
    articles: [
      { ...entry('C', 'a').article, date: '2026-12-26T05:00:00Z' },
      { ...entry('A', 'a').article, date: '2026-12-26T05:10:00Z' },
    ],
  });
  h.failures.analysis = true;
  // 第 1 篇 C 失败后不应阻断排在后面的正常剧集 A，A 正常入队并写入游标，C 计入 failed 下轮重试。
  const firstRound = await h.service.scan(() => false);
  assert.equal(firstRound.failed, 1);
  assert.equal(firstRound.queued, 1);
  assert.equal(h.rows.length, 1);
  assert.equal(h.rows[0].title, 'A');

  // 连续 3 篇均抛出识别异常时触发本轮熔断，不再调用第 4 篇。
  const calls = [];
  const circuitService = new RssDownloadMatchService(
    { snapshot: async () => ({ settings: h.settings, options: h.dictionary }) },
    {
      readDownloadSnapshot: async () => ({
        clientKey: 'qbt-home',
        items: [{
          uid: 'a',
          name: 'Feed a',
          articles: ['BAD1', 'BAD2', 'BAD3', 'GOOD4'].map((id, idx) => ({
            ...entry(id, 'a').article,
            date: `2026-12-26T06:0${idx}:00Z`,
          })),
        }],
        categories,
      }),
    },
    {
      inspect: async title => {
        calls.push(title);
        if (title.startsWith('BAD')) throw new Error('upstream down');
        return analysis;
      },
    },
    {
      getRepository: async () => ({ find: async () => [], findBy: async () => [], insert: async () => {} }),
      transaction: async work => work({ getRepository: () => ({ findOne: async () => ({ value: h.settings }), find: async () => [], findBy: async () => [], insert: async () => {} }) }),
    },
    { get: async () => null, set: async () => {} },
    { getMany: async () => new Map() },
    { deliver: async () => new Set() },
  );
  const broken = await circuitService.scan(() => false);
  assert.deepEqual(calls, ['BAD1', 'BAD2', 'BAD3']);
  assert.equal(broken.failed, 3);
  assert.equal(broken.queued, 0);
});

test('minReleaseYear preference defaults, explicit null preservation, validation, and candidate filtering', async () => {
  const defaultParsed = parseRssDownloadPreferences(preferences).settings;
  assert.equal(defaultParsed.minReleaseYear, 1995);
  assert.equal(defaultParsed.minReleaseYearApplyToMovies, false);

  const clearedParsed = parseRssDownloadPreferences({ ...preferences, minReleaseYear: null, minReleaseYearApplyToMovies: true }).settings;
  assert.equal(clearedParsed.minReleaseYear, null);
  assert.equal(clearedParsed.minReleaseYearApplyToMovies, true);

  assert.throws(() => parseRssDownloadPreferences({ ...preferences, minReleaseYear: 1899 }), /最低发行年份/);
  assert.throws(() => parseRssDownloadPreferences({ ...preferences, minReleaseYear: 2101 }), /最低发行年份/);
  assert.throws(() => parseRssDownloadPreferences({ ...preferences, minReleaseYear: 1995.5 }), /最低发行年份/);
  assert.throws(() => parseRssDownloadPreferences({ ...preferences, minReleaseYearApplyToMovies: 'yes' }), /最低发行年份作用于电影开关/);

  // 历史配置缺省该键时回退 1995；显式清空保存为 null 后读取仍保留 null。
  let saved = { enabled: false };
  const manager = {
    getRepository: entity => entity.name === 'SystemConfig'
      ? { findOne: async () => ({ value: saved }) }
      : { find: async () => [], save: async () => {} },
  };
  const service = new RssDownloadPreferencesService(
    { update: async (_key, mutate) => { saved = await mutate(saved, manager); } },
    { transaction: async work => work(manager) },
    { readDownloadSnapshot: async () => assert.fail('saving should not query qBittorrent') },
  );
  const legacy = await service.read();
  assert.equal(legacy.minReleaseYear, 1995);
  assert.equal(legacy.minReleaseYearApplyToMovies, false);

  const savedCleared = await service.save({ ...preferences, selected: {}, blockedWords: '', minReleaseYear: null, minReleaseYearApplyToMovies: false });
  assert.equal(savedCleared.minReleaseYear, null);
  const rereadCleared = await service.read();
  assert.equal(rereadCleared.minReleaseYear, null);

  const savedCustom = await service.save({ ...preferences, selected: {}, blockedWords: '', minReleaseYear: 2000, minReleaseYearApplyToMovies: true });
  assert.equal(savedCustom.minReleaseYear, 2000);
  assert.equal(savedCustom.minReleaseYearApplyToMovies, true);

  // 剧集与电影候选过滤行为（含跨年电影合集与置空不限制）
  const allCategories = [...categories, 'movies'];
  const seriesOnlySettings = parseRssDownloadPreferences({
    ...preferences, movieCategory: 'movies', minReleaseYear: 1995, minReleaseYearApplyToMovies: false,
  }).settings;
  const withMoviesSettings = parseRssDownloadPreferences({
    ...preferences, movieCategory: 'movies', minReleaseYear: 1995, minReleaseYearApplyToMovies: true,
  }).settings;
  const unlimitedSettings = parseRssDownloadPreferences({
    ...preferences, movieCategory: 'movies', minReleaseYear: null, minReleaseYearApplyToMovies: true,
  }).settings;

  const oldSeries = entry('OLD-S', 'a', { name: 'Heaven Sword', nameZh: '倚天屠龙记', releaseYear: '1986', seasonNumber: '01', episodes: '01' });
  const boundarySeries = entry('BND-S', 'a', { name: 'Boundary', nameZh: '边界剧', releaseYear: '1995', seasonNumber: '01', episodes: '01' });
  const oldMovie = entry('OLD-M', 'a', { mediaType: 'movie', name: 'Classic Film', nameZh: '老电影', releaseYear: '1987', seasonNumber: null, episodes: '' });
  const oldCollection = entry('OLD-C', 'a', { mediaType: 'movie', name: 'Old Trilogy', nameZh: null, releaseYear: '1990,2005', seasonNumber: null, episodes: '' });
  const boundaryCollection = entry('BND-C', 'a', { mediaType: 'movie', name: 'New Trilogy', nameZh: null, releaseYear: '1995,2005', seasonNumber: null, episodes: '' });

  const oldSeriesRes = filterRssCandidate(oldSeries, options, seriesOnlySettings, allCategories);
  assert.equal(oldSeriesRes.status, 'filtered');
  assert.equal(oldSeriesRes.reason, '发行年份 1986 早于最低发行年份 1995');

  assert.equal(filterRssCandidate(boundarySeries, options, seriesOnlySettings, allCategories).status, 'matched');
  assert.equal(filterRssCandidate(oldMovie, options, seriesOnlySettings, allCategories).status, 'matched');

  const oldMovieRes = filterRssCandidate(oldMovie, options, withMoviesSettings, allCategories);
  assert.equal(oldMovieRes.status, 'filtered');
  assert.equal(oldMovieRes.reason, '发行年份 1987 早于最低发行年份 1995');

  const oldCollectionRes = filterRssCandidate(oldCollection, options, withMoviesSettings, allCategories);
  assert.equal(oldCollectionRes.status, 'filtered');
  assert.equal(oldCollectionRes.reason, '发行年份 1990–2005 早于最低发行年份 1995');

  assert.equal(filterRssCandidate(boundaryCollection, options, withMoviesSettings, allCategories).status, 'matched');

  assert.equal(filterRssCandidate(oldSeries, options, unlimitedSettings, allCategories).status, 'matched');
  assert.equal(filterRssCandidate(oldMovie, options, unlimitedSettings, allCategories).status, 'matched');
});

test('varietyMode preferences default to candidate, validate enum values, and isolate variety from series in matching/planning', async () => {
  assert.equal(parseRssDownloadPreferences(preferences).settings.varietyMode, 'candidate');
  assert.equal(parseRssDownloadPreferences({ ...preferences, varietyMode: 'auto' }).settings.varietyMode, 'auto');
  assert.equal(parseRssDownloadPreferences({ ...preferences, varietyMode: 'ignore' }).settings.varietyMode, 'ignore');
  assert.throws(() => parseRssDownloadPreferences({ ...preferences, varietyMode: 'invalid' }), /新综艺处理策略无效/);

  let saved = { enabled: false, episodeCategory: 'episodes', seasonCategory: 'seasons' };
  const manager = {
    getRepository: entity => entity.name === 'SystemConfig'
      ? { findOne: async () => ({ value: saved }) }
      : { find: async () => [], save: async () => {} },
  };
  const service = new RssDownloadPreferencesService(
    { update: async (_key, mutate) => { saved = await mutate(saved, manager); } },
    { transaction: async work => work(manager) },
    { readDownloadSnapshot: async () => assert.fail('saving should not query qBittorrent') },
  );
  assert.equal((await service.read()).varietyMode, 'candidate');
  assert.equal((await service.save({ ...preferences, selected: {}, blockedWords: '', varietyMode: 'ignore' })).varietyMode, 'ignore');
  assert.equal((await service.read()).varietyMode, 'ignore');

  // 综艺遵循最低发行年份，且在屏蔽、完结与规划中与剧集严格按 type 隔离。
  const settings = parseRssDownloadPreferences({ ...preferences, minReleaseYear: 1995 }).settings;
  const oldVariety = entry('OLD-V', 'a', {
    mediaType: 'variety', name: 'Old Show', nameZh: '老综艺', releaseYear: '1990', seasonNumber: '01', episodes: '01',
  });
  const oldVarietyRes = filterRssCandidate(oldVariety, options, settings, categories);
  assert.equal(oldVarietyRes.status, 'filtered');
  assert.equal(oldVarietyRes.reason, '发行年份 1990 早于最低发行年份 1995');

  const varietyCandidate = entry('V1', 'a', {
    mediaType: 'variety', name: 'Hello Saturday', nameZh: '你好，星期六', releaseYear: '2026', seasonNumber: '01', episodes: '01',
  });
  const varietyDecision = filterRssCandidate(varietyCandidate, options, settings, categories);
  assert.equal(varietyDecision.status, 'matched');

  const blockedSeries = {
    id: 'series-blocked', type: 'series', status: 'blocked',
    name: 'Hello Saturday', nameZh: '你好，星期六', releaseYear: '2026', seasonNumber: '01', isEnded: false,
  };
  assert.equal(matchesBlockedRssMedia(blockedSeries, varietyCandidate.analysis), false);
  assert.equal(matchesBlockedRssMedia({ ...blockedSeries, type: 'variety' }, varietyCandidate.analysis), true);

  const endedSeries = {
    id: 'series-ended', type: 'series', status: 'active',
    name: 'Hello Saturday', nameZh: '你好，星期六', releaseYear: '2026', seasonNumber: '01', isEnded: true,
  };
  // 默认 candidate 模式下，新综艺收录为 candidate 媒体与 candidate 记录，且与同片名已完结剧集隔离。
  const plannedCandidate = planRssDownloads([varietyDecision], [endedSeries], []);
  assert.equal(plannedCandidate.pending.length, 1);
  assert.equal(plannedCandidate.pending[0].status, 'candidate');
  assert.equal(plannedCandidate.pendingMedia.length, 1);
  assert.equal(plannedCandidate.pendingMedia[0].type, 'variety');
  assert.equal(plannedCandidate.pendingMedia[0].status, 'candidate');
  assert.equal(plannedCandidate.pendingMedia[0].isEnded, false);
  assert.equal(plannedCandidate.decisions[0].status, 'candidate');

  // auto 模式下，新综艺直接创建 active 媒体并按 pending 入队。
  const plannedAuto = planRssDownloads([varietyDecision], [endedSeries], [], [], 'auto');
  assert.equal(plannedAuto.pending[0].status, 'pending');
  assert.equal(plannedAuto.pendingMedia[0].type, 'variety');
  assert.equal(plannedAuto.pendingMedia[0].status, 'active');
  assert.equal(plannedAuto.decisions[0].status, 'matched');

  // ignore 模式下，未追更综艺被直接过滤；但已追更（active）综艺继续自动下载。
  const plannedIgnore = planRssDownloads([varietyDecision], [], [], [], 'ignore');
  assert.equal(plannedIgnore.pending.length, 0);
  assert.equal(plannedIgnore.decisions[0].status, 'filtered');
  assert.match(plannedIgnore.decisions[0].reason, /忽略未追更综艺/);

  const activeVariety = {
    id: 'variety-active', type: 'variety', status: 'active',
    name: 'Hello Saturday', nameZh: '你好，星期六', releaseYear: '2026', seasonNumber: '01', isEnded: false,
  };
  const plannedFollowed = planRssDownloads([varietyDecision], [activeVariety], [], [], 'ignore');
  assert.equal(plannedFollowed.pending.length, 1);
  assert.equal(plannedFollowed.pending[0].status, 'pending');
  assert.equal(plannedFollowed.decisions[0].status, 'matched');

  // 已收录整季候选的待追更综艺，不再重复收录后续单期；且整季候选不提前置 isEnded=true。
  const seasonVarietyDecision = filterRssCandidate(entry('V-SEASON', 'a', {
    mediaType: 'variety', name: 'Hello Saturday', nameZh: '你好，星期六', releaseYear: '2026', seasonNumber: '01', episodes: '', isSeasonPackCandidate: true,
  }), options, settings, categories);
  const candidateSeasonPlan = planRssDownloads([varietyDecision, seasonVarietyDecision], [], [], [], 'candidate');
  assert.equal(candidateSeasonPlan.pending.length, 1);
  assert.equal(candidateSeasonPlan.pending[0].type, 'season');
  assert.equal(candidateSeasonPlan.pending[0].status, 'candidate');
  assert.equal(candidateSeasonPlan.pendingMedia[0].isEnded, false);
  assert.equal(candidateSeasonPlan.decisions[0].status, 'deferred');
  assert.equal(candidateSeasonPlan.decisions[1].status, 'candidate');
});

test('RssDownloadMatchService stores variety candidates without delivering to Redis and previews them read-only', async () => {
  const delivered = [];
  const h = matchHarness({ deliver: async urls => { delivered.push(...urls); return new Set(); } });
  h.settings.varietyMode = 'candidate';
  const varietyArt = { id: 'V1', title: 'VARIETY_EP1', torrentURL: 'https://example.invalid/V1', description: '<p>嘉宾：张三</p>' };
  h.items.splice(0, h.items.length, { uid: 'a', name: 'Feed a', articles: [varietyArt] });
  const originalInspect = h.service.recognition.inspect;
  h.service.recognition.inspect = async title => title === 'VARIETY_EP1'
    ? { ...analysis, mediaType: 'variety', name: 'Hello Saturday', nameZh: '你好，星期六', seasonNumber: '01', releaseYear: '2026', episodes: '01' }
    : originalInspect(title);

  // 1. 只读预览返回 candidate 状态且不落库。
  const previewRes = await h.service.preview();
  assert.equal(previewRes.items.length, 1);
  assert.equal(previewRes.items[0].status, 'candidate');
  assert.equal(previewRes.items[0].fileStatus, undefined);
  assert.equal(h.mediaRows.length, 0);
  assert.equal(h.rows.length, 0);

  // 2. 后台扫描写入 rss_media(status='candidate') 与 rss_downloads(status='candidate')，queued=0 且不投递 Redis。
  const scanRes = await h.service.scan(() => false);
  assert.equal(scanRes.queued, 0);
  assert.equal(scanRes.processed, 1);
  assert.equal(delivered.length, 0);
  assert.equal(h.mediaRows.length, 1);
  assert.equal(h.mediaRows[0].type, 'variety');
  assert.equal(h.mediaRows[0].status, 'candidate');
  assert.equal(h.mediaRows[0].isEnded, false);
  assert.equal(h.rows.length, 1);
  assert.equal(h.rows[0].status, 'candidate');
  assert.equal(h.rows[0].episodes, '01');
});
