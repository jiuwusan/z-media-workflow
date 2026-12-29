const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { createServer } = require('node:http');
const { resolve } = require('node:path');
const { test } = require('node:test');
const { RssMediaDeepSeekService } = require('../src/service/rss-media-deepseek.service.ts');
const { DeepSeekService } = require('../src/service/deepseek.service.ts');
const { RssMediaCatalogService } = require('../src/service/rss-media-catalog.service.ts');
const { RssMediaRecognitionService } = require('../src/service/rss-media-recognition.service.ts');
const { RssDownloadScanService } = require('../src/service/rss-download-scan.service.ts');
const { rssMediaSystemPrompt } = require('../src/util/rss-media-prompt.ts');

const melody = '[电视剧]The Melody of Love S01 2026 2160p TX WEB-DL H.265 HDR HFR DDP5.1-HHWEB[古乐风华录 / 琴瑟缘 | 第22-23集 | 4K HDR 60FPS | 类型: 奇幻/古装][9.82 GB][anonymous]';
const artillery = '[TV Series/剧集(分集）]Pao Shen S01E17-E24 2015 2160p WEB-DL AAC H265-HDSWEB[炮神 / God of Artillery 第17-24集 | 主演: 于震 刘小锋 张光北]';
const seasonPack = '[电视剧]Still a Family S01 2026 2160p TX WEB-DL H.265 DV DDP5.1-HHWEB[多喜一家人 / 荷风吹 | 全34集 | 4K 杜比视界]';
const knownMedia = [
  { name: 'The Melody of Love', nameZh: '古乐风华录', releaseYear: '2026', seasonNumber: '01' },
  { name: 'God of Artillery', nameZh: '炮神', releaseYear: '2015', seasonNumber: '01' },
];
const options = [
  { category: 'resolution', value: '2160p', displayName: '2160p', aliases: ['4K'], enabled: true },
  { category: 'videoCodec', value: 'hevc', displayName: 'HEVC', aliases: ['H.265', 'H265'], enabled: false },
  { category: 'audioCodec', value: 'ddp', displayName: 'DDP', aliases: [], enabled: false },
  { category: 'audioCodec', value: 'aac', displayName: 'AAC', aliases: [], enabled: false },
  { category: 'releaseGroup', value: 'hhweb', displayName: 'HHWEB', aliases: [], enabled: false },
  { category: 'releaseGroup', value: 'hdsweb', displayName: 'HDSWEB', aliases: [], enabled: false },
  { category: 'dynamicRange', value: 'hdr', displayName: 'HDR', aliases: [], enabled: false },
  { category: 'dynamicRange', value: 'dv', displayName: 'DV', aliases: ['杜比视界'], enabled: false },
];
const recognized = {
  mediaType: 'series',
  name: 'The Melody of Love', nameZh: '古乐风华录', releaseYear: '2026', seasonNumber: '01', episodes: '22,23',
  resolution: '2160p', videoCodec: 'H265', audioCodec: 'DDP', releaseGroup: 'HHWEB',
  dynamicRanges: ['HDR'], isSeasonPackCandidate: false, parseStatus: 'parsed', parseError: null,
};

function setupRecognition({ media = knownMedia, entries = options, result = recognized } = {}) {
  const calls = [];
  const writes = [];
  const service = new RssMediaRecognitionService({
    listOptions: async () => entries,
    listKnownMedia: async () => media,
    remember: async analysis => writes.push(analysis),
  }, { analyze: async title => { calls.push(title); return result; } });
  return { service, calls, writes };
}

test('known titles use new episodes and actual dictionary matches, including disabled options', async () => {
  const { service, calls } = setupRecognition();
  const result = await service.inspect(melody);
  assert.deepEqual(result, { ...recognized, source: 'local' });
  assert.deepEqual(calls, []);
  const first = await service.inspect(artillery);
  assert.equal(first.episodes, '17,18,19,20,21,22,23,24');
  assert.equal(first.name, 'God of Artillery');
  assert.equal(first.nameZh, '炮神');
  assert.deepEqual(first.dynamicRanges, []);
  assert.deepEqual(calls, []);
});

test('fallback handles conflicts, packs, ambiguous identities and new specifications', async () => {
  const { service, calls, writes } = setupRecognition();
  const newResolution = melody.replaceAll('2160p', '1080p').replaceAll('4K', '1080p');
  for (const title of [newResolution, melody.replace('2026', '2027'), seasonPack,
    artillery.replace('第17-24集', '第19-24集'), melody.replace('H.265', 'VP9')]) {
    assert.equal((await service.inspect(title)).source, 'ai');
  }
  assert.equal(calls.length, 5);
  assert.equal(writes.length, 5);
  const ambiguous = setupRecognition({ media: [...knownMedia,
    { ...knownMedia[0], nameZh: '另一部剧' },
  ] });
  assert.equal((await ambiguous.service.inspect(melody)).source, 'ai');
});

test('a recognized HDR label cannot be inherited from HDR10+ or a DV substring', async () => {
  const { service, calls } = setupRecognition({ entries: [...options,
    { category: 'dynamicRange', value: 'hdr10+', displayName: 'HDR10+', aliases: [], enabled: false },
  ] });
  const changed = melody.replaceAll('HDR', 'HDR10+').replace('HFR', 'DVDRip');
  const result = await service.inspect(changed);
  assert.deepEqual(result.dynamicRanges, ['HDR10+']);
  assert.deepEqual(calls, []);
});

test('local recognition reuses English-only records without inventing a Chinese name', async () => {
  const title = 'The Melody of Love S01E22-E23 2026 2160p WEB-DL H.265 HDR DDP5.1-HHWEB';
  const englishOnly = { ...knownMedia[0], nameZh: null };
  for (const media of [[englishOnly], [knownMedia[0]], [englishOnly, knownMedia[0]]]) {
    const { service, calls } = setupRecognition({ media });
    assert.deepEqual(await service.inspect(title), { ...recognized, nameZh: null, source: 'local' });
    assert.deepEqual(calls, []);
  }
  const chineseTitle = '古乐风华录 S01E22-E23 2026 2160p WEB-DL H.265 HDR DDP5.1-HHWEB';
  const { service, calls } = setupRecognition();
  assert.deepEqual(await service.inspect(chineseTitle), { ...recognized, name: null, source: 'local' });
  assert.deepEqual(calls, []);
});

test('RSS samples support compound groups, audio labels and EDR without silently dropping new formats', async () => {
  const entries = [...options,
    { category: 'releaseGroup', value: 'pure@hdsweb', displayName: 'Pure@HDSWEB', aliases: [], enabled: false },
  ];
  const title = melody.replace('HDR HFR DDP5.1-HHWEB', 'EDR DDP5.1.Atmos-Pure@HDSWEB').replace('4K HDR 60FPS', '4K 高码');
  const withoutEdr = setupRecognition({ entries });
  assert.equal((await withoutEdr.service.inspect(title)).source, 'ai');
  const { service, calls } = setupRecognition({ entries: [...entries,
    { category: 'dynamicRange', value: 'edr', displayName: 'EDR', aliases: [], enabled: false },
  ] });
  const edr = await service.inspect(title);
  assert.equal(edr.source, 'local');
  assert.deepEqual(edr.dynamicRanges, ['EDR']);
  assert.equal(edr.audioCodec, 'DDP');
  assert.equal(edr.releaseGroup, 'Pure@HDSWEB');
  assert.equal((await service.inspect(title.replace('DDP5.1.Atmos', 'AAC2.0'))).audioCodec, 'AAC');
  assert.deepEqual(calls, []);

  let inserted;
  const query = { insert: () => query, values: options => { inserted = options; return query; },
    orIgnore: () => query, execute: async () => undefined };
  const catalog = new RssMediaCatalogService({ getRepository: async () => ({ createQueryBuilder: () => query }) });
  await catalog.remember(edr);
  assert.deepEqual(inserted.find(option => option.category === 'releaseGroup'), {
    category: 'releaseGroup', value: 'pure@hdsweb', displayName: 'Pure@HDSWEB', aliases: [],
  });
});

test('the documented RSS media prompt matches the system message', () => {
  const prd = readFileSync(resolve(__dirname, '../../prds/RSS 下载.html'), 'utf8');
  const [, documented] = /可复制提示词<\/h3>\s*<pre class="prompt-sample">([\s\S]*?)<\/pre>/.exec(prd);
  assert.equal(documented.replace(/\r\n/g, '\n'), rssMediaSystemPrompt.replace(/\r\n/g, '\n'));
});

test('DeepSeek receives only the title and validates structured output', async t => {
  const calls = [];
  let content = JSON.stringify({ ...recognized, episodes: '5,04,4,100' });
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    calls.push({ path: req.url, auth: req.headers.authorization, body: JSON.parse(Buffer.concat(chunks)) });
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ choices: [{ finish_reason: 'stop', message: { content } }] }));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const endpoint = `http://127.0.0.1:${server.address().port}/deepseek/v1`;
  const service = new RssMediaDeepSeekService(new DeepSeekService({ get: async () => ({ baseUrl: endpoint, apiKey: 'mock-key', defaultModel: 'mock' }) }));
  const result = await service.analyze(melody);
  assert.equal(result.episodes, '04,05,100');
  assert.equal(calls[0].path, '/deepseek/v1/chat/completions');
  assert.equal(calls[0].auth, 'Bearer mock-key');
  assert.deepEqual(calls[0].body.messages.map(message => message.role), ['system', 'user']);
  assert.equal(calls[0].body.messages[0].content, rssMediaSystemPrompt);
  assert.equal(calls[0].body.messages[1].content, melody);
  assert.deepEqual(calls[0].body.response_format, { type: 'json_object' });
  assert.deepEqual(calls[0].body.thinking, { type: 'disabled' });
  assert.equal(calls[0].body.max_tokens, 8192);
  for (const names of [{ name: null }, { nameZh: null }]) {
    const singleName = { ...recognized, ...names };
    content = JSON.stringify(singleName);
    assert.deepEqual(await service.analyze(melody), singleName);
  }
  const missingNames = { ...recognized, name: null, nameZh: null };
  content = JSON.stringify(missingNames);
  const downgradedMissingNames = await service.analyze(melody);
  assert.equal(downgradedMissingNames.parseStatus, 'needs_review');
  assert.match(downgradedMissingNames.parseError, /作品名称不明确/);
  const review = { ...missingNames, parseStatus: 'needs_review', parseError: '作品名称不明确' };
  content = JSON.stringify(review);
  assert.deepEqual(await service.analyze(melody), review);
  content = ' ';
  await assert.rejects(() => service.analyze(melody), /响应不符合预期/);
  content = JSON.stringify({ ...recognized, seasonNumber: 1 });
  assert.equal((await service.analyze(melody)).seasonNumber, '01');
  content = JSON.stringify({ ...recognized, name: null, nameZh: '贵妃生存法则', releaseYear: 2023, seasonNumber: 'S01-S02', episodes: '', isSeasonPackCandidate: true });
  const multi = await service.analyze('贵妃生存法则 Gui Fei Sheng Cun Fa Ze S01-S02 2023 2160p WEB-DL AAC H265-HDSWEB');
  assert.equal(multi.releaseYear, '2023');
  assert.equal(multi.seasonNumber, '01,02');
  assert.equal(multi.isSeasonPackCandidate, true);
  assert.equal(multi.episodes, '');
  // 业务完整性不足（多季非全集、无集号且非全集、缺年份、剧集跨年区间）降级为 needs_review 而非抛出服务故障。
  content = JSON.stringify({ ...recognized, seasonNumber: '01,02', isSeasonPackCandidate: false });
  assert.equal((await service.analyze(melody)).parseStatus, 'needs_review');
  content = JSON.stringify({ ...recognized, episodes: '', isSeasonPackCandidate: false });
  const missingEpisodes = await service.analyze('[TV Shows/综艺]LOL Last One Laughing Spain S03 1080p WEB-DL DDP 5.1 H.264-EDITH[最后笑出声的人 西班牙版 [第三季] | 2026]');
  assert.equal(missingEpisodes.parseStatus, 'needs_review');
  assert.match(missingEpisodes.parseError, /缺少分集号且未明确为全集/);
  content = JSON.stringify({ ...recognized, seasonNumber: 'invalid' });
  await assert.rejects(() => service.analyze(melody), /响应不符合预期/);
  content = JSON.stringify({ ...recognized, releaseYear: null });
  assert.equal((await service.analyze(melody)).parseStatus, 'needs_review');
  content = JSON.stringify({ ...recognized, releaseYear: '2024,2026' });
  assert.equal((await service.analyze(melody)).parseStatus, 'needs_review');

  // 校验电影结构化输出（兼容单部电影、带跨年起止年份的电影合集）以及非法格式拒绝与业务冲突降级。
  const movieSample = {
    mediaType: 'movie', name: 'Without Remorse', nameZh: '无名火之歃血同盟', releaseYear: '2026',
    seasonNumber: null, episodes: '', resolution: '2160p', videoCodec: 'H265', audioCodec: 'AAC',
    releaseGroup: 'HHWEB', dynamicRanges: ['HDR'], isSeasonPackCandidate: false, parseStatus: 'parsed', parseError: null,
  };
  content = JSON.stringify(movieSample);
  assert.deepEqual(await service.analyze('[电影]Without Remorse 2026 2160p WEB-DL H.265 HDR AAC2.0-HHWEB[无名火之歃血同盟 | 4K HDR]'), movieSample);
  const collectionSample = {
    mediaType: 'movie', name: 'SAW', nameZh: null, releaseYear: '2004,2017',
    seasonNumber: null, episodes: '', resolution: '1080p', videoCodec: 'H265', audioCodec: 'DTS-HD MA',
    releaseGroup: 'BeiTai', dynamicRanges: [], isSeasonPackCandidate: false, parseStatus: 'parsed', parseError: null,
  };
  content = JSON.stringify({ ...collectionSample, releaseYear: '2004-2017' });
  assert.deepEqual(
    await service.analyze('SAW.1-8.2004-2017.BluRay.1080p.DTS-HD.MA.7.1.x265.10bit-BeiTai'),
    collectionSample,
  );
  // 同年多部合集、倒序区间属于格式非法，仍抛异常；缺少明确年份或字段业务冲突降级为 needs_review。
  content = JSON.stringify({ ...collectionSample, releaseYear: '2024,2024' });
  await assert.rejects(() => service.analyze('Some.1-2.2024-2024.1080p'), /响应不符合预期/);
  content = JSON.stringify({ ...collectionSample, releaseYear: '2017,2004' });
  await assert.rejects(() => service.analyze('SAW.1-8.2017-2004.1080p'), /响应不符合预期/);
  content = JSON.stringify({ ...movieSample, releaseYear: null });
  assert.equal((await service.analyze('[电影]Without Remorse 2160p')).parseStatus, 'needs_review');
  const noYearReview = { ...movieSample, releaseYear: null, parseStatus: 'needs_review', parseError: '标题缺少明确的发行年份' };
  content = JSON.stringify(noYearReview);
  assert.deepEqual(await service.analyze('[电影]指环王三部曲 1080p BluRay x265-Group'), noYearReview);
  content = JSON.stringify({ ...movieSample, seasonNumber: '01' });
  assert.equal((await service.analyze('[电影]Without Remorse 2026')).parseStatus, 'needs_review');
  content = JSON.stringify({ ...movieSample, episodes: '01' });
  assert.equal((await service.analyze('[电影]Without Remorse 2026')).parseStatus, 'needs_review');
  content = JSON.stringify({ ...movieSample, isSeasonPackCandidate: true });
  assert.equal((await service.analyze('[电影]Without Remorse 2026')).parseStatus, 'needs_review');
  content = JSON.stringify({ ...movieSample, mediaType: null });
  assert.equal((await service.analyze('[电影]Without Remorse 2026')).parseStatus, 'needs_review');
});

test('local recognition supports known movies and cross-year movie collections across site prefixes and rejects conflicts', async () => {
  const movieMedia = [
    { type: 'movie', name: null, nameZh: '幕后之眼', releaseYear: '2026', seasonNumber: '' },
    { type: 'movie', name: 'Adhure Hum Adhure Tum', nameZh: '不完整的我们', releaseYear: '2026', seasonNumber: '' },
    { type: 'movie', name: 'Without Remorse', nameZh: '无名火之歃血同盟', releaseYear: '2026', seasonNumber: '' },
    { type: 'movie', name: 'SAW', nameZh: null, releaseYear: '2004,2017', seasonNumber: '' },
    { type: 'movie', name: 'SAW', nameZh: '电锯惊魂', releaseYear: '2004', seasonNumber: '' },
    { type: 'series', name: 'Without Remorse', nameZh: '无名火之歃血同盟', releaseYear: '2026', seasonNumber: '01' },
  ];
  const movieOptions = [
    ...options,
    { category: 'resolution', value: '1080p', displayName: '1080p', aliases: [], enabled: false },
    { category: 'videoCodec', value: 'avc', displayName: 'AVC', aliases: ['H.264', 'H264'], enabled: false },
    { category: 'audioCodec', value: 'dts-hd-ma', displayName: 'DTS-HD MA', aliases: ['DTS-HD.MA'], enabled: false },
    { category: 'releaseGroup', value: 'beitai', displayName: 'BeiTai', aliases: [], enabled: false },
  ];
  const { service, calls } = setupRecognition({ media: movieMedia, entries: movieOptions });

  // HDSky 复合前缀 [Movies/电影]
  const hdsky = await service.inspect(
    '[Movies/电影]Mu Hou Zhi Yan 2026 2160p WEB-DL AAC H265-HDSWEB[幕后之眼 / Mu Hou Zhi Yan | 主演: 杨盛业][399.31 MB][anonymous]',
  );
  assert.equal(hdsky.source, 'local');
  assert.equal(hdsky.mediaType, 'movie');
  assert.equal(hdsky.nameZh, '幕后之眼');
  assert.equal(hdsky.releaseYear, '2026');
  assert.equal(hdsky.seasonNumber, null);
  assert.equal(hdsky.episodes, '');
  assert.equal(hdsky.resolution, '2160p');

  // HHClub 纯中文前缀 [电影]
  const hhclub = await service.inspect(
    '[电影]Adhure Hum Adhure Tum 2026 2160p NF WEB-DL H.265 DV DDP5.1.Atmos-HHWEB[不完整的我们 / अधूरे हम अधूरे तुम | 4K 杜比视界][15.97 GB][anonymous]',
  );
  assert.equal(hhclub.source, 'local');
  assert.equal(hhclub.mediaType, 'movie');
  assert.equal(hhclub.nameZh, '不完整的我们');
  assert.deepEqual(hhclub.dynamicRanges, ['DV']);

  // 无前缀电影标题与细分前缀 [华语电影]
  const noPrefix = await service.inspect('Without Remorse 2026 1080p WEB-DL H.264 AAC2.0-HHWEB[无名火之歃血同盟]');
  assert.equal(noPrefix.source, 'local');
  assert.equal(noPrefix.mediaType, 'movie');
  const subPrefix = await service.inspect('[华语电影]Without Remorse 2026 2160p WEB-DL H.265 HDR AAC2.0-HHWEB[无名火之歃血同盟]');
  assert.equal(subPrefix.source, 'local');
  assert.equal(subPrefix.mediaType, 'movie');

  // 跨年电影合集本地快速识别（不与同片名单部电影 SAW 2004 混淆）
  const sawPack = await service.inspect('SAW.1-8.2004-2017.BluRay.1080p.DTS-HD.MA.7.1.x265.10bit-BeiTai');
  assert.equal(sawPack.source, 'local');
  assert.equal(sawPack.mediaType, 'movie');
  assert.equal(sawPack.name, 'SAW');
  assert.equal(sawPack.nameZh, null);
  assert.equal(sawPack.releaseYear, '2004,2017');
  assert.equal(calls.length, 0);

  // 非电影前缀 [电视剧] 但无季集、电影前缀却带季集号、同年区间 2024-2024 均回退 AI 核对。
  assert.equal((await service.inspect('[电视剧]Without Remorse 2026 2160p WEB-DL H.265 HDR AAC2.0-HHWEB[无名火之歃血同盟]')).source, 'ai');
  assert.equal((await service.inspect('[电影]Without Remorse S01E01 2026 2160p WEB-DL H.265 HDR AAC2.0-HHWEB[无名火之歃血同盟]')).source, 'ai');
  assert.equal((await service.inspect('SAW.1-2.2024-2024.BluRay.1080p.x265-BeiTai')).source, 'ai');
  assert.equal(calls.length, 3);
});

test('DeepSeekService disables thinking except for explicit reasoner models and reports length truncation clearly', async t => {
  const calls = [];
  let finishReason = 'stop';
  let content = JSON.stringify({ ok: true });
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    calls.push(JSON.parse(Buffer.concat(chunks)));
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ choices: [{ finish_reason: finishReason, message: { content } }] }));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  const flashClient = new DeepSeekService({ get: async () => ({ baseUrl, apiKey: 'k', defaultModel: 'deepseek-flash' }) });
  assert.deepEqual(await flashClient.json('sys', 'usr'), { ok: true });
  assert.deepEqual(calls[0].thinking, { type: 'disabled' });
  assert.equal(calls[0].max_tokens, 8192);

  const reasonerClient = new DeepSeekService({ get: async () => ({ baseUrl, apiKey: 'k', defaultModel: 'deepseek-reasoner' }) });
  assert.deepEqual(await reasonerClient.json('sys', 'usr'), { ok: true });
  assert.equal(Object.hasOwn(calls[1], 'thinking'), false);
  assert.equal(calls[1].max_tokens, 8192);

  finishReason = 'length';
  content = '';
  await assert.rejects(() => flashClient.json('sys', 'usr'), /长度上限被截断/);
});

test('DeepSeek validates variety mediaType and downgrades incomplete variety payloads', async t => {
  let content = '';
  const server = createServer(async (_req, res) => {
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ choices: [{ finish_reason: 'stop', message: { content } }] }));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const endpoint = `http://127.0.0.1:${server.address().port}/deepseek/v1`;
  const service = new RssMediaDeepSeekService(new DeepSeekService({ get: async () => ({ baseUrl: endpoint, apiKey: 'mock-key', defaultModel: 'mock' }) }));

  const varietySample = {
    mediaType: 'variety', name: 'Hello Saturday', nameZh: '你好，星期六', releaseYear: '2026',
    seasonNumber: '01', episodes: '12', resolution: '2160p', videoCodec: 'H265', audioCodec: 'AAC',
    releaseGroup: 'HDSWEB', dynamicRanges: [], isSeasonPackCandidate: false, parseStatus: 'parsed', parseError: null,
  };
  content = JSON.stringify(varietySample);
  assert.deepEqual(await service.analyze('[TV Shows/综艺]Hello Saturday S01E12 2026 2160p WEB-DL H.265 AAC-HDSWEB [你好，星期六 | 第12期]'), varietySample);

  const varietyPack = { ...varietySample, episodes: '', isSeasonPackCandidate: true };
  content = JSON.stringify(varietyPack);
  assert.deepEqual(await service.analyze('[综艺]Hello Saturday S01 2026 2160p WEB-DL H.265 AAC-HDSWEB [你好，星期六 | 全12期]'), varietyPack);

  content = JSON.stringify({ ...varietySample, seasonNumber: null });
  const noSeason = await service.analyze('[综艺]Hello Saturday 2026');
  assert.equal(noSeason.parseStatus, 'needs_review');
  assert.match(noSeason.parseError, /综艺缺少明确的季号/);

  content = JSON.stringify({ ...varietySample, releaseYear: '2020,2026' });
  const rangeYear = await service.analyze('[综艺]Hello Saturday 2020-2026');
  assert.equal(rangeYear.parseStatus, 'needs_review');
  assert.match(rangeYear.parseError, /综艺不支持跨年年份区间/);

  content = JSON.stringify({ ...varietySample, episodes: '', isSeasonPackCandidate: false });
  const noEpisodes = await service.analyze('[综艺]Hello Saturday S01 2026');
  assert.equal(noEpisodes.parseStatus, 'needs_review');
  assert.match(noEpisodes.parseError, /综艺缺少分集号且未明确为全集/);
});

test('local recognition supports variety titles with strict series/variety isolation', async () => {
  const varietyMedia = [
    { type: 'variety', name: 'Hello Saturday', nameZh: '你好，星期六', releaseYear: '2026', seasonNumber: '01' },
    { type: 'series', name: 'Same Title Show', nameZh: '同名节目', releaseYear: '2026', seasonNumber: '01' },
  ];
  const { service, calls } = setupRecognition({ media: varietyMedia });

  const byEpisode = await service.inspect('[TV Shows/综艺]Hello Saturday S01E12 2026 2160p WEB-DL H.265 AAC-HDSWEB[你好，星期六 | 第12期]');
  assert.equal(byEpisode.source, 'local');
  assert.equal(byEpisode.mediaType, 'variety');
  assert.equal(byEpisode.episodes, '12');

  const byIssueOnly = await service.inspect('[综艺]Hello Saturday S01 2026 2160p WEB-DL H.265 AAC-HDSWEB[你好，星期六 | 第09期]');
  assert.equal(byIssueOnly.source, 'local');
  assert.equal(byIssueOnly.mediaType, 'variety');
  assert.equal(byIssueOnly.episodes, '09');
  assert.equal(calls.length, 0);

  // 全12期 整季包回退 AI；series 与 variety 严格隔离，[综艺] 前缀不匹配 type='series'，[电视剧] 前缀不匹配 type='variety'。
  assert.equal((await service.inspect('[综艺]Hello Saturday S01 2026 2160p WEB-DL H.265 AAC-HDSWEB[你好，星期六 | 全12期]')).source, 'ai');
  assert.equal((await service.inspect('[综艺]Same Title Show S01E03 2026 2160p WEB-DL H.265 AAC-HDSWEB[同名节目]')).source, 'ai');
  assert.equal((await service.inspect('[电视剧]Hello Saturday S01E12 2026 2160p WEB-DL H.265 AAC-HDSWEB[你好，星期六]')).source, 'ai');
  assert.equal(calls.length, 3);
});

test('RSS scheduler shares a concurrent match run', async () => {
  let calls = 0;
  const scanner = new RssDownloadScanService({}, {
    scan: async stopped => {
      assert.equal(stopped(), false);
      calls++;
      return { processed: 0, failed: 0, queued: 0 };
    },
  });
  await Promise.all([scanner.scan(), scanner.scan()]);
  assert.equal(calls, 1);
});
