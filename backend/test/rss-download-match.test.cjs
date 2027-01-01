const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { test } = require('node:test');
const { cleanRssDescription } = require('../src/util/rss-description.ts');
const {
  canonicalTorrentUrl,
  computeRuleSpecPriority,
  evaluateRssCandidateWithRules,
  matchesBlockedRssMedia,
  parseRssDownloadPreferences,
  planRssDownloads,
} = require('../src/util/rss-download-match.ts');
const { RssDownloadMatchService } = require('../src/service/rss-download-match.service.ts');
const { RssDownloadPreferencesService } = require('../src/service/rss-download-preferences.service.ts');

const preferences = {
  enabled: true,
  scanIntervalMinutes: 15,
  queueAddIntervalSeconds: 0,
  blockedWords: ' sample \n\nSample\na,b\nsample ',
};
const option = (category, value, aliases = []) => ({
  category,
  value,
  displayName: value,
  aliases,
  enabled: true,
});
const options = [
  option('resolution', '1080p'),
  option('resolution', '2160p', ['4K']),
  option('videoCodec', 'hevc', ['H.265', 'H265']),
  option('videoCodec', 'avc', ['H.264', 'H264']),
  option('dynamicRange', 'dv', ['杜比视界']),
  option('dynamicRange', 'hdr'),
  option('blockedWord', 'sample'),
];
const analysis = {
  mediaType: 'series',
  name: 'North Shore',
  nameZh: null,
  seasonNumber: '02',
  releaseYear: '2026',
  episodes: '04,05,06',
  parseStatus: 'parsed',
  parseError: null,
  resolution: '1080p',
  videoCodec: 'H265',
  audioCodec: 'AAC',
  releaseGroup: null,
  dynamicRanges: [],
  isSeasonPackCandidate: false,
};
const categories = ['tv', 'movies', 'adult'];

function makeRule(overrides = {}) {
  return {
    id: overrides.id ?? '11111111-1111-4111-8111-111111111111',
    name: overrides.name ?? '默认剧集规则',
    enabled: overrides.enabled ?? true,
    sortOrder: overrides.sortOrder ?? 10,
    jellyfinLibraryId: overrides.jellyfinLibraryId ?? 'a'.repeat(32),
    jellyfinLibraryName: overrides.jellyfinLibraryName ?? '电视剧',
    jellyfinLibraryType: overrides.jellyfinLibraryType ?? 'series',
    resourceTypes: overrides.resourceTypes ?? ['series', 'variety'],
    feeds: overrides.feeds ?? [{ uid: 'a', name: 'Feed a' }, { uid: 'b', name: 'Feed b' }],
    qbCategory: overrides.qbCategory ?? 'tv',
    selectedOptions: overrides.selectedOptions ?? { resolution: ['1080p', '2160p'], videoCodec: ['hevc'] },
    requiredKeywords: overrides.requiredKeywords ?? [],
    blockedWords: overrides.blockedWords ?? [],
    minReleaseYear: overrides.minReleaseYear === undefined ? null : overrides.minReleaseYear,
    varietyMode: overrides.varietyMode ?? 'candidate',
    retentionDays: overrides.retentionDays ?? 60,
  };
}

function entry(id, uid, specs = {}, title = id) {
  return {
    feed: { uid, name: 'Feed ' + uid },
    article: { id, title, torrentURL: 'https://example.invalid/' + id },
    analysis: { ...analysis, ...specs },
  };
}

test('global preferences validate converged fields, preserve case-sensitive blockedWords, and expose read-only options without priority', async () => {
  const result = parseRssDownloadPreferences(preferences);
  assert.equal(result.settings.enabled, true);
  assert.equal(result.settings.queueAddIntervalSeconds, 0);
  assert.equal(Object.hasOwn(result.settings, 'episodeCategory'), false);
  assert.equal('priorities' in result, false);
  assert.deepEqual(result.blockedWords, ['sample', 'Sample', 'a,b']);
  assert.equal(parseRssDownloadPreferences({ enabled: false, blockedWords: ['CAM', 'CAM'] }).settings.enabled, false);

  let saved = { enabled: false, revision: 'legacy' };
  const dictStore = [option('resolution', '1080p')];
  const dictionary = {
    find: async () => dictStore,
    save: async changed => {
      for (const item of changed) {
        const idx = dictStore.findIndex(d => d.category === item.category && d.value === item.value);
        if (idx >= 0) dictStore[idx] = item;
        else dictStore.push(item);
      }
    },
  };
  const manager = {
    getRepository: entity => (entity.name === 'SystemConfig' ? { findOne: async () => ({ value: saved }) } : dictionary),
  };
  const service = new RssDownloadPreferencesService(
    { update: async (_key, mutate) => { saved = await mutate(saved, manager); } },
    { transaction: async work => work(manager) },
    { listFeeds: async () => assert.fail('saving should not query RSS feeds') },
  );
  const initialRead = await service.read();
  assert.equal(initialRead.excludeExtraVideos, true);
  assert.equal(initialRead.retentionDays, 60);
  assert.equal('priority' in initialRead.options[0], false);

  const prevRevision = saved.revision;
  const updated = await service.save({
    enabled: true,
    queueAddIntervalSeconds: 5,
    excludeExtraVideos: false,
    retentionCleanupEnabled: true,
    retentionDays: 45,
    blockedWords: 'CAM\n水印',
  });
  assert.notEqual(saved.revision, prevRevision);
  assert.equal(updated.enabled, true);
  assert.equal(updated.excludeExtraVideos, false);
  assert.equal(updated.retentionDays, 45);
  assert.equal(updated.blockedWords, 'CAM\n水印');
  assert.equal('priority' in updated.options.find(item => item.value === '1080p'), false);
});

test('per-rule selectedOptions saved array order determines candidate ranking, ties on unrestricted categories, and switches order with library affinity', () => {
  const movieSpec = { mediaType: 'movie', name: 'Dune', nameZh: '沙丘', seasonNumber: null, releaseYear: '2026', episodes: '' };
  const rulePrefer4k = makeRule({
    id: 'rule-4k-first',
    jellyfinLibraryType: 'movie',
    resourceTypes: ['movie'],
    qbCategory: 'movies',
    selectedOptions: { resolution: ['2160p', '1080p'], dynamicRange: ['dv', 'hdr'] },
  });
  const rulePrefer1080 = makeRule({
    id: 'rule-1080-first',
    jellyfinLibraryType: 'movie',
    resourceTypes: ['movie'],
    qbCategory: 'movies',
    selectedOptions: { resolution: ['1080p', '2160p'] },
  });

  const item1080Hdr = {
    feed: { uid: 'a', name: 'Feed a' },
    article: { id: 'm-1080', title: 'Dune 1080p HDR', date: '2026-12-31T10:00:00Z', torrentURL: 'https://example.invalid/m-1080' },
    analysis: { ...analysis, ...movieSpec, resolution: '1080p', videoCodec: 'H265', dynamicRanges: ['HDR'] },
  };
  const item2160Hdr = {
    feed: { uid: 'a', name: 'Feed a' },
    article: { id: 'm-2160-hdr', title: 'Dune 2160p HDR', date: '2026-12-31T09:00:00Z', torrentURL: 'https://example.invalid/m-2160-hdr' },
    analysis: { ...analysis, ...movieSpec, resolution: '2160p', videoCodec: 'H264', dynamicRanges: ['HDR'] },
  };
  const item2160DvHdr = {
    feed: { uid: 'a', name: 'Feed a' },
    article: { id: 'm-2160-dv', title: 'Dune 2160p DV HDR', date: '2026-12-31T08:00:00Z', torrentURL: 'https://example.invalid/m-2160-dv' },
    analysis: { ...analysis, ...movieSpec, resolution: '2160p', videoCodec: 'H264', dynamicRanges: ['DV', 'HDR'] },
  };

  // 1. ['2160p', '1080p'] + ['dv', 'hdr']：未选的 videoCodec/audioCodec/releaseGroup 并列为 0，多动态范围取最小命中下标 0（DV 胜过更新发布的 HDR）
  assert.deepEqual(computeRuleSpecPriority(item2160DvHdr.analysis, rulePrefer4k.selectedOptions, options), [0, 0, 0, 0, 0]);
  assert.deepEqual(computeRuleSpecPriority(item2160Hdr.analysis, rulePrefer4k.selectedOptions, options), [0, 0, 0, 0, 1]);
  const plan4k = planRssDownloads(
    [item1080Hdr, item2160Hdr, item2160DvHdr].map(c => evaluateRssCandidateWithRules(c, [rulePrefer4k], options, categories)),
    [],
    [],
  );
  assert.equal(plan4k.pending.length, 1);
  assert.equal(plan4k.pending[0].title, 'Dune 2160p DV HDR');

  // 2. 相反保存顺序 ['1080p', '2160p']（未限制 dynamicRange 时动态范围并列为 0）：1080p 下标 0 优先于 2160p 下标 1
  const plan1080 = planRssDownloads(
    [item2160DvHdr, item1080Hdr].map(c => evaluateRssCandidateWithRules(c, [rulePrefer1080], options, categories)),
    [],
    [],
  );
  assert.equal(plan1080.pending.length, 1);
  assert.equal(plan1080.pending[0].title, 'Dune 1080p HDR');

  // 3. 媒体库亲和切换时，按实际生效的亲和规则 selectedOptions 顺序择优（库 B 偏好 ['1080p', '2160p']，覆盖更高排位库 A 的 ['2160p', '1080p']）
  const libA = 'a'.repeat(32);
  const libB = 'b'.repeat(32);
  const seriesRuleA = makeRule({
    id: 'series-a',
    sortOrder: 10,
    jellyfinLibraryId: libA,
    selectedOptions: { resolution: ['2160p', '1080p'] },
  });
  const seriesRuleB = makeRule({
    id: 'series-b',
    sortOrder: 20,
    jellyfinLibraryId: libB,
    selectedOptions: { resolution: ['1080p', '2160p'] },
  });
  const rulesById = new Map([[seriesRuleA.id, seriesRuleA], [seriesRuleB.id, seriesRuleB]]);
  const existingOnB = [{
    id: 'tracked-on-b',
    type: 'series',
    name: 'North Shore',
    nameZh: null,
    releaseYear: '2026',
    seasonNumber: '02',
    isEnded: false,
    createdAt: null,
    endedAt: null,
    status: 'active',
    statusUpdatedAt: null,
    cleanupNote: null,
    mixedDir: null,
    rootDir: null,
    description: null,
    ruleId: 'series-b',
  }];
  const ep8in4k = evaluateRssCandidateWithRules(entry('EP8-4K', 'a', { resolution: '2160p', episodes: '08' }), [seriesRuleA, seriesRuleB], options, categories);
  const ep8in1080 = evaluateRssCandidateWithRules(entry('EP8-1080', 'a', { resolution: '1080p', episodes: '08' }), [seriesRuleA, seriesRuleB], options, categories);
  const affinityPlan = planRssDownloads([ep8in4k, ep8in1080], existingOnB, [], [], undefined, rulesById);
  assert.equal(affinityPlan.pending.length, 1);
  assert.equal(affinityPlan.pending[0].title, 'EP8-1080');
});

test('multi-rule evaluation enforces OR within category, AND across categories, requiredKeywords, blockedWords, and priority order', () => {
  const tvRule = makeRule({
    id: 'r-tv',
    name: '主力剧集规则',
    sortOrder: 20,
    requiredKeywords: ['WEB-DL'],
    blockedWords: ['水印'],
  });
  const vipRule = makeRule({
    id: 'r-vip',
    name: '高优 4K 剧集规则',
    sortOrder: 10,
    qbCategory: 'tv',
    selectedOptions: { resolution: ['2160p'], videoCodec: ['hevc'] },
    requiredKeywords: ['WEB-DL'],
  });
  const rules = [vipRule, tvRule];

  // 全局公共屏蔽词（区分大小写）最先拦截
  assert.equal(evaluateRssCandidateWithRules(entry('A', 'a', {}, 'Show WEB-DL Sample'), rules, options, categories).status, 'matched');
  assert.equal(evaluateRssCandidateWithRules(entry('A', 'a', {}, 'Show WEB-DL sample'), rules, options, categories).status, 'blocked');

  // 2160p 命中优先级更高的 #1 规则（sortOrder=10），1080p 落入 #2 规则（sortOrder=20）
  const hitVip = evaluateRssCandidateWithRules(entry('A', 'a', { resolution: '2160p' }, 'Show 2160p WEB-DL'), rules, options, categories);
  assert.equal(hitVip.status, 'matched');
  assert.equal(hitVip.ruleId, 'r-vip');

  const hitNormal = evaluateRssCandidateWithRules(entry('B', 'a', { resolution: '1080p' }, 'Show 1080p WEB-DL'), rules, options, categories);
  assert.equal(hitNormal.status, 'matched');
  assert.equal(hitNormal.ruleId, 'r-tv');

  // 未命中必含关键词或命中规则屏蔽词则被过滤
  assert.equal(evaluateRssCandidateWithRules(entry('C', 'a', {}, 'Show 1080p BluRay'), rules, options, categories).status, 'filtered');
  assert.equal(evaluateRssCandidateWithRules(entry('D', 'a', { resolution: '1080p' }, 'Show 1080p WEB-DL 水印'), [tvRule], options, categories).status, 'filtered');

  // 未选中的订阅源直接过滤
  assert.equal(evaluateRssCandidateWithRules(entry('E', 'unsubscribed', {}, 'Show 1080p WEB-DL'), rules, options, categories).status, 'filtered');

  // 规格不匹配或分类在 qB 中不存在
  assert.equal(evaluateRssCandidateWithRules(entry('F', 'a', { videoCodec: 'AV1' }, 'Show 1080p WEB-DL'), rules, options, categories).status, 'filtered');
  assert.equal(evaluateRssCandidateWithRules(entry('G', 'a', {}, 'Show 1080p WEB-DL'), [tvRule], options, ['movies']).status, 'category_unavailable');
});

test('ranks across feeds, prioritizes season packs, enforces media library affinity, and deduplicates episodes', () => {
  const libA = 'a'.repeat(32);
  const libB = 'b'.repeat(32);
  const ruleLibA = makeRule({ id: 'rule-a', name: '剧集库A', sortOrder: 10, jellyfinLibraryId: libA, jellyfinLibraryName: '剧集库A', qbCategory: 'tv' });
  const ruleLibB = makeRule({ id: 'rule-b', name: '动漫库B', sortOrder: 20, jellyfinLibraryId: libB, jellyfinLibraryName: '动漫库B', qbCategory: 'tv' });

  const a = evaluateRssCandidateWithRules(entry('A', 'a'), [ruleLibA, ruleLibB], options, categories);
  const b = evaluateRssCandidateWithRules(entry('B', 'b', { resolution: '2160p', episodes: '05,06,07' }), [ruleLibA, ruleLibB], options, categories);
  const rulesMap = new Map([[ruleLibA.id, ruleLibA], [ruleLibB.id, ruleLibB]]);
  const high = planRssDownloads([b, a], [], [], [], undefined, rulesMap);
  assert.deepEqual(high.pending.map(row => [row.rssName, row.title, row.episodes, row.status]), [
    ['Feed a', 'A', '04,05,06', 'pending'],
    ['Feed b', 'B', '07', 'pending'],
  ]);
  assert.equal(high.pendingMedia[0].ruleId, 'rule-a');

  // 已入库并绑定动漫库 B 的作品：即便规则 A 优先级更高，续追分集也自动亲和归属到绑定动漫库 B 的规则 B，防跨库分裂！
  const existingOnLibB = [{
    ...high.pendingMedia[0],
    id: 'media-on-b',
    ruleId: 'rule-b',
  }];
  const ep8BothMatch = evaluateRssCandidateWithRules(entry('EP8', 'a', { episodes: '08' }), [ruleLibA, ruleLibB], options, categories);
  const affinityMatched = planRssDownloads([ep8BothMatch], existingOnLibB, [], [], undefined, rulesMap);
  assert.equal(affinityMatched.pending.length, 1);
  assert.equal(affinityMatched.decisions[0].ruleId, 'rule-b');

  // 若仅有规则 A（库 A）命中，无库 B 规则命中，则直接拦截跳过，绝不跨库写入库 A
  const ep9OnlyLibA = evaluateRssCandidateWithRules(entry('EP9', 'a', { episodes: '09' }), [ruleLibA], options, categories);
  const affinityBlocked = planRssDownloads([ep9OnlyLibA], existingOnLibB, [], [], undefined, rulesMap);
  assert.equal(affinityBlocked.pending.length, 0);
  assert.equal(affinityBlocked.decisions[0].status, 'filtered');
  assert.match(affinityBlocked.decisions[0].reason, /动漫库B/);
});

test('a retained season record blocks later candidates regardless of download outcome, and multi-season packs defer overlapping seasons', () => {
  const rule = makeRule();
  const episode = evaluateRssCandidateWithRules(entry('E', 'a'), [rule], options, categories);
  const season = evaluateRssCandidateWithRules(entry('S', 'b', { isSeasonPackCandidate: true, episodes: '' }), [rule], options, categories);
  const first = planRssDownloads([episode, season], [], []);
  assert.deepEqual(first.pending.map(row => row.type), ['season']);
  assert.equal(first.pendingMedia[0].isEnded, true);
  const failed = { ...first.pending[0], status: 'failed' };
  assert.equal(planRssDownloads([episode], first.pendingMedia, [failed]).pending.length, 0);

  const multi = evaluateRssCandidateWithRules(entry('MULTI', 'a', {
    name: null, nameZh: '贵妃生存法则', releaseYear: '2023', seasonNumber: '01,02', episodes: '', isSeasonPackCandidate: true,
  }), [rule], options, categories);
  const multiPlan = planRssDownloads([multi], [], []);
  const s1Ep = evaluateRssCandidateWithRules(entry('S1E01', 'a', {
    name: null, nameZh: '贵妃生存法则', releaseYear: '2023', seasonNumber: '01', episodes: '01', isSeasonPackCandidate: false,
  }), [rule], options, categories);
  const s3Ep = evaluateRssCandidateWithRules(entry('S3E01', 'a', {
    name: null, nameZh: '贵妃生存法则', releaseYear: '2023', seasonNumber: '03', episodes: '01', isSeasonPackCandidate: false,
  }), [rule], options, categories);
  const second = planRssDownloads([s1Ep, s3Ep], multiPlan.pendingMedia, multiPlan.pending);
  assert.deepEqual(second.decisions.map(item => [item.article.id, item.status]), [['S1E01', 'deferred'], ['S3E01', 'matched']]);
});

test('movies, cross-year collections, blocked media, variety modes, and description fallback work across rules', () => {
  const tvRule = makeRule({ id: 'r-tv', minReleaseYear: 1995, varietyMode: 'candidate' });
  const movieRule = makeRule({
    id: 'r-mv',
    name: '电影规则',
    sortOrder: 20,
    jellyfinLibraryId: 'c'.repeat(32),
    jellyfinLibraryName: '电影库',
    jellyfinLibraryType: 'movie',
    resourceTypes: ['movie'],
    qbCategory: 'movies',
    minReleaseYear: 1995,
  });
  const rules = [tvRule, movieRule];

  // 年份边界：早于 1995 过滤（含跨年电影合集起始年 < 1995）
  const oldSeries = entry('OLD-S', 'a', { releaseYear: '1986', seasonNumber: '01', episodes: '01' });
  assert.equal(evaluateRssCandidateWithRules(oldSeries, rules, options, categories).status, 'filtered');
  const oldCollection = entry('OLD-C', 'a', { mediaType: 'movie', name: 'Old Trilogy', seasonNumber: null, releaseYear: '1990,2005', episodes: '' });
  assert.equal(evaluateRssCandidateWithRules(oldCollection, rules, options, categories).status, 'filtered');
  const validCollection = entry('OK-C', 'a', { mediaType: 'movie', name: 'SAW', seasonNumber: null, releaseYear: '2004,2017', episodes: '' });
  assert.equal(evaluateRssCandidateWithRules(validCollection, rules, options, categories).status, 'matched');

  // 电影同批择优（1080p 优先级 5 优于 2160p 优先级 10）且与同名剧集隔离
  const movieBase = { mediaType: 'movie', name: null, nameZh: '幕后之眼', seasonNumber: null, releaseYear: '2026', episodes: '' };
  const m1080 = evaluateRssCandidateWithRules(entry('M-1080', 'a', { ...movieBase, resolution: '1080p' }), rules, options, categories);
  const m2160 = evaluateRssCandidateWithRules(entry('M-2160', 'b', { ...movieBase, resolution: '2160p' }), rules, options, categories);
  const moviePlan = planRssDownloads([m2160, m1080], [], []);
  assert.equal(moviePlan.pending.length, 1);
  assert.equal(moviePlan.pending[0].title, 'M-1080');
  assert.equal(moviePlan.pendingMedia[0].ruleId, 'r-mv');
  assert.equal(moviePlan.decisions.find(item => item.article.id === 'M-1080').category, 'movies');

  // 综艺按规则级 varietyMode（candidate / auto / ignore）分流
  const varietyEntry = entry('V1', 'a', { mediaType: 'variety', name: 'Hello Saturday', nameZh: '你好，星期六', seasonNumber: '01', releaseYear: '2026', episodes: '01' });
  const candDecision = evaluateRssCandidateWithRules(varietyEntry, [tvRule], options, categories);
  const candPlan = planRssDownloads([candDecision], [], []);
  assert.equal(candPlan.pending[0].status, 'candidate');
  assert.equal(candPlan.pendingMedia[0].status, 'candidate');

  const autoDecision = evaluateRssCandidateWithRules(varietyEntry, [makeRule({ varietyMode: 'auto' })], options, categories);
  assert.equal(planRssDownloads([autoDecision], [], []).pending[0].status, 'pending');

  const ignoreDecision = evaluateRssCandidateWithRules(varietyEntry, [makeRule({ varietyMode: 'ignore' })], options, categories);
  assert.equal(planRssDownloads([ignoreDecision], [], []).pending.length, 0);

  // 简介清洗与回填
  const hdskyRaw = '<img src="https://img.hdsky.me/TpYDrd.jpg" /><br />* 片名 大盛来了个女法医<br /><b>【影片参数】</b><br />General Information';
  const cleaned = cleanRssDescription(hdskyRaw);
  assert.ok(cleaned.includes('TpYDrd.jpg'));
  assert.equal(cleaned.includes('General Information'), false);

  // 屏蔽匹配支持 AV 番号、电影与跨年后续季剧集
  assert.equal(
    matchesBlockedRssMedia(
      { id: 'b-av', type: 'av', name: 'DSOD-151', nameZh: null, releaseYear: null, seasonNumber: '', status: 'blocked' },
      { mediaType: 'av', name: 'dsod-151', nameZh: null, releaseYear: null, seasonNumber: null },
    ),
    true,
  );
  assert.equal(
    canonicalTorrentUrl('https://rss.m-team.cc/api/rss/dlv2?sign=abc123&t=1798698055&tid=1325201&uid=264393'),
    'https://rss.m-team.cc/api/rss/dlv2?tid=1325201&uid=264393',
  );
});

function matchHarness(delivery = { deliver: async () => new Set() }) {
  const settings = { enabled: true, scanIntervalMinutes: 15, queueAddIntervalSeconds: 0, revision: 'rev-1' };
  const dictionary = options.map(item => ({ ...item }));
  const rulesStore = [makeRule()];
  const rows = [];
  const mediaRows = [];
  const cursor = new Map();
  const calls = [];
  const items = [
    { uid: 'a', name: 'Feed a', url: 'https://example.invalid/rss-a', articles: [entry('A', 'a').article] },
    { uid: 'b', name: 'Feed b', url: 'https://example.invalid/rss-b', articles: [entry('B', 'b').article] },
  ];
  const failures = { database: false, analysis: false };

  const ruleRepo = {
    find: async ({ where } = {}) => rulesStore
      .filter(rule => where?.enabled === undefined || rule.enabled === where.enabled)
      .sort((x, y) => x.sortOrder - y.sortOrder),
    findOneBy: async ({ id }) => rulesStore.find(rule => rule.id === id) ?? null,
  };
  const media = {
    findBy: async scopes => mediaRows.filter(row => scopes.some(scope =>
      (scope.type === undefined || (row.type ?? 'series') === scope.type)
      && (scope.seasonNumber === undefined || row.seasonNumber === scope.seasonNumber)
      && (scope.name ? row.name?.toLowerCase() === scope.name.toLowerCase() : row.nameZh === scope.nameZh)
      && (scope.releaseYear === undefined || (typeof scope.releaseYear === 'string'
        ? row.releaseYear === scope.releaseYear : row.releaseYear === null)))),
    insert: async entries => { mediaRows.push(...entries); },
    update: async ({ id }, changes) => { Object.assign(mediaRows.find(row => row.id === id), changes); },
  };
  const downloads = {
    find: async ({ where }) => {
      const clauses = Array.isArray(where) ? where : [where];
      return rows.filter(row => clauses.some(clause => {
        if (clause.torrentURL) {
          if (clause.torrentURL._type === 'in') return clause.torrentURL.value.includes(row.torrentURL);
          if (clause.torrentURL._type === 'like') {
            const prefix = String(clause.torrentURL.value).replace(/%$/u, '');
            return Boolean(row.torrentURL?.startsWith(prefix));
          }
        }
        if (clause.mediaId) {
          const mediaMatched = clause.mediaId._type === 'in'
            ? clause.mediaId.value.includes(row.mediaId)
            : row.mediaId === clause.mediaId;
          if (!mediaMatched) return false;
          if (!clause.type) return true;
          return clause.type._type === 'in' ? clause.type.value.includes(row.type) : row.type === clause.type;
        }
        return false;
      }));
    },
    insert: async entries => {
      if (failures.database) throw new Error('database insert failed');
      rows.push(...entries.map(item => ({ id: randomUUID(), ...item })));
    },
    update: async (criteria, patch) => {
      for (const row of rows) {
        if (row.id === criteria.id && (!criteria.status || row.status === criteria.status)) {
          Object.assign(row, patch);
        }
      }
    },
  };
  const getRepository = entity => {
    if (entity.name === 'SystemConfig') return { findOne: async () => ({ value: settings }) };
    if (entity.name === 'RssDownloadRule') return ruleRepo;
    if (entity.name === 'RssMedia') return media;
    return downloads;
  };
  let reads = 0;
  let syncs = 0;
  const service = new RssDownloadMatchService(
    { snapshot: async () => ({ settings: { ...settings }, options: dictionary.map(item => ({ ...item })) }) },
    {
      sync: async () => { syncs++; return { total: items.length, synced: items.length, skippedCooldown: 0, failed: 0, items: [] }; },
      readSnapshot: async () => { reads++; return { items }; },
    },
    {
      inspect: async (title, remember) => {
        calls.push([title, remember]);
        if (failures.analysis && title.startsWith('BAD')) throw new Error('upstream');
        if (title === 'S') return { ...analysis, isSeasonPackCandidate: true, episodes: '' };
        if (title === 'NEW') return { ...analysis, episodes: '08' };
        return title === 'B' ? { ...analysis, resolution: '2160p', episodes: '05,06,07' } : analysis;
      },
    },
    {
      getRepository: async entity => getRepository(entity),
      transaction: async work => {
        const before = [...mediaRows];
        try { return await work({ getRepository }); }
        catch (error) { mediaRows.splice(0, mediaRows.length, ...before); throw error; }
      },
    },
    { get: async key => cursor.get(key) ?? null, set: async (key, value) => { cursor.set(key, value); } },
    { getMany: async () => new Map() },
    delivery,
    undefined,
    { connect: async () => ({ categories: async () => categories }) },
  );
  return {
    service,
    rulesStore,
    rows,
    mediaRows,
    cursor,
    calls,
    failures,
    items,
    settings,
    dictionary,
    get reads() { return reads; },
    get syncs() { return syncs; },
  };
}

test('scan only pulls subscribed feeds of enabled rules, skips unsubscribed newly added feeds, and short-circuits keyword filters before AI', async () => {
  const h = matchHarness();
  // 新添加的未绑定订阅源不会被任何既有规则扫描（无 feed_scope 通配）
  h.items.push({
    id: 'unsub',
    uid: 'unsub',
    name: 'Unsubscribed Feed',
    url: 'https://example.invalid/unsub',
    enabled: true,
    articles: [entry('UNSUB', 'unsub').article],
  });
  // 公共屏蔽词与规则级必含关键词均在调用 AI 之前前置拦截
  h.items[0].articles.push(entry('BLK', 'a', {}, 'Blocked sample').article);

  const res = await h.service.scan(() => false);
  assert.equal(h.syncs, 1);
  assert.equal(res.queued, 2);
  assert.deepEqual(h.calls, [['A', true], ['B', true]]);
  assert.equal(h.rows.some(r => r.rssName === 'Unsubscribed Feed'), false);
});

test('preview supports global rules, single saved rule ({ ruleId }), and unsaved drawer draft ({ ruleDraft }) read-only', async () => {
  const h = matchHarness();
  const disabledRuleId = '22222222-2222-4222-8222-222222222222';
  h.rulesStore.push(makeRule({
    id: disabledRuleId,
    name: '停用待测规则',
    enabled: false,
    sortOrder: 30,
    feeds: [{ uid: 'b', name: 'Feed b' }],
    selectedOptions: { resolution: ['2160p'] },
  }));
  h.settings.enabled = false;

  // 1. 全局预览只评估已启用规则
  const globalPreview = await h.service.preview();
  assert.equal(globalPreview.items.length, 2);
  assert.ok(globalPreview.items.every(item => item.ruleName === '默认剧集规则'));

  // 2. 单规则预览允许评估处于停用态的指定规则
  const singlePreview = await h.service.preview({ ruleId: disabledRuleId });
  assert.equal(singlePreview.items.length, 1);
  assert.equal(singlePreview.items[0].feedUid, 'b');
  assert.equal(singlePreview.items[0].ruleName, '停用待测规则');

  // 3. 抽屉草稿预览直接校验未入库的草稿规则而不落库
  const draftPreview = await h.service.preview({
    ruleDraft: {
      name: '未保存草稿规则',
      enabled: true,
      jellyfinLibraryId: 'a'.repeat(32),
      jellyfinLibraryName: '电视剧',
      jellyfinLibraryType: 'series',
      resourceTypes: ['series'],
      feeds: [{ uid: 'a', name: 'Feed a' }],
      qbCategory: 'tv',
      selectedOptions: { resolution: ['1080p'] },
      requiredKeywords: [],
      blockedWords: [],
      minReleaseYear: 2020,
      retentionDays: 30,
    },
  });
  assert.equal(draftPreview.items.length, 1);
  assert.equal(draftPreview.items[0].ruleName, '未保存草稿规则');
  assert.equal(h.rows.length, 0);
  assert.equal(h.cursor.size, 0);
  // 全部三种预览模式均为纯本地读取，绝不触发 rss.sync() 拉取上游 XML
  assert.equal(h.syncs, 0);
});

test('cursor commit safety, lost delivery retention, and 3-consecutive-error circuit breaker remain intact', async () => {
  let failDelivery = true;
  const h = matchHarness({
    deliver: async () => (failDelivery ? new Set(['https://example.invalid/A']) : new Set()),
  });
  h.failures.database = true;
  await assert.rejects(() => h.service.scan(() => false), /database insert failed/);
  assert.equal(h.cursor.size, 0);

  h.failures.database = false;
  assert.equal((await h.service.scan(() => false)).queued, 2);
  assert.equal(h.cursor.size, 1);
  failDelivery = false;
  assert.equal((await h.service.scan(() => false)).queued, 0);
  assert.equal(h.cursor.size, 2);

  // 连续 3 篇识别失败触发本轮单源熔断
  h.items.splice(0, h.items.length, {
    uid: 'a',
    name: 'Feed a',
    url: 'https://example.invalid/rss-a',
    articles: ['BAD1', 'BAD2', 'BAD3', 'GOOD4'].map((id, idx) => ({
      ...entry(id, 'a').article,
      date: `2026-12-26T06:0${idx}:00Z`,
    })),
  });
  h.cursor.clear();
  h.calls.length = 0;
  h.failures.analysis = true;
  const broken = await h.service.scan(() => false);
  assert.deepEqual(h.calls.map(([t]) => t), ['BAD1', 'BAD2', 'BAD3']);
  assert.equal(broken.failed, 3);
});
