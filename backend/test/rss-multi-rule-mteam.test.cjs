const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { readFileSync } = require('node:fs');
const { resolve } = require('node:path');
const { test } = require('node:test');
const { RssDownloadMatchService } = require('../src/service/rss-download-match.service.ts');
const { RssDownloadQueueService } = require('../src/service/rss-download-queue.service.ts');
const { RssDownloadSyncService } = require('../src/service/rss-download-sync.service.ts');
const { RssMediaRecognitionService } = require('../src/service/rss-media-recognition.service.ts');
const { RssMediaRetentionService } = require('../src/service/rss-media-retention.service.ts');
const { parseEpisodeNumberFromPath } = require('../src/util/episode-number.ts');
const { pathMatchesAvCode } = require('../src/util/jellyfin-media-match.ts');
const { fileSeasonEpisodes, planTorrentFiles } = require('../src/util/rss-download-files.ts');
const { canonicalTorrentUrl, dynamicTorrentUrlPrefix, isDynamicTorrentUrlExpired } = require('../src/util/rss-download-match.ts');
const {
  canonicalSpec,
  cleanChineseMediaName,
  extractAvCode,
  isAdultRssItem,
  isPureSeasonPackTitle,
  normalizeEpisodes,
  readRssTitleIdentity,
} = require('../src/util/rss-media-title.ts');

/** 从 RSS 2.0 XML 文件提取模拟 qBittorrent RSS 订阅快照的文章数组。 */
function parseRssXmlSample(relativePath) {
  const xml = readFileSync(resolve(__dirname, relativePath), 'utf8');
  const decode = raw => raw
    .replace(/^<!\[CDATA\[([\s\S]*?)\]\]>$/u, '$1')
    .replaceAll('&amp;', '&')
    .replaceAll('&lt;', '<')
    .replaceAll('&gt;', '>')
    .replaceAll('&quot;', '"')
    .replaceAll('&#39;', "'")
    .trim();
  const tagText = (block, tag) => {
    const match = new RegExp(`<${tag}(?:\\s[^>]*)?>([\\s\\S]*?)</${tag}>`, 'iu').exec(block);
    return match ? decode(match[1].trim()) : undefined;
  };
  const items = [];
  for (const match of xml.matchAll(/<item>([\s\S]*?)<\/item>/giu)) {
    const block = match[1];
    const guid = tagText(block, 'guid');
    const title = tagText(block, 'title') ?? '';
    const link = tagText(block, 'link');
    const description = tagText(block, 'description');
    const date = tagText(block, 'pubDate');
    const category = tagText(block, 'category');
    const enclosure = /<enclosure\b[^>]*?\burl="([^"]+)"/iu.exec(block);
    const torrentURL = enclosure ? decode(enclosure[1]) : undefined;
    items.push({
      id: guid || link || title,
      title,
      link,
      description,
      date,
      category,
      torrentURL,
    });
  }
  return items;
}

const dictionaryOptions = [
  { category: 'resolution', value: '2160p', displayName: '2160p', aliases: ['4K'], enabled: true },
  { category: 'resolution', value: '1080p', displayName: '1080p', aliases: [], enabled: true },
  { category: 'videoCodec', value: 'hevc', displayName: 'HEVC', aliases: ['H.265', 'H265', 'x265'], enabled: true },
  { category: 'videoCodec', value: 'avc', displayName: 'AVC', aliases: ['H.264', 'H264', 'x264'], enabled: true },
  { category: 'audioCodec', value: 'truehd', displayName: 'TRUEHD', aliases: ['TrueHD'], enabled: true },
  { category: 'audioCodec', value: 'flac', displayName: 'FLAC', aliases: [], enabled: true },
  { category: 'audioCodec', value: 'dts', displayName: 'DTS', aliases: [], enabled: true },
  { category: 'audioCodec', value: 'ddp', displayName: 'DDP', aliases: ['DD+'], enabled: true },
  { category: 'audioCodec', value: 'aac', displayName: 'AAC', aliases: [], enabled: true },
  { category: 'dynamicRange', value: 'dv', displayName: 'DV', aliases: ['杜比视界'], enabled: true },
  { category: 'dynamicRange', value: 'hdr', displayName: 'HDR', aliases: ['HDRVi'], enabled: true },
  { category: 'dynamicRange', value: 'hlg', displayName: 'HLG', aliases: [], enabled: true },
  { category: 'dynamicRange', value: 'sdr', displayName: 'SDR', aliases: [], enabled: true },
  { category: 'releaseGroup', value: 'mweb', displayName: 'MWeb', aliases: [], enabled: true },
  { category: 'releaseGroup', value: 'ubweb', displayName: 'UBWEB', aliases: [], enabled: true },
  { category: 'releaseGroup', value: 'longweb', displayName: 'LongWeb', aliases: [], enabled: true },
  { category: 'releaseGroup', value: 'depweb', displayName: 'DepWeb', aliases: [], enabled: true },
  { category: 'releaseGroup', value: 'chdweb', displayName: 'CHDWEB', aliases: [], enabled: true },
  { category: 'releaseGroup', value: 'cczweb', displayName: 'CCZWEB', aliases: [], enabled: true },
  { category: 'releaseGroup', value: 'colaweb', displayName: 'COLAWEB', aliases: [], enabled: true },
  { category: 'releaseGroup', value: 'adweb', displayName: 'ADWeb', aliases: [], enabled: true },
  { category: 'releaseGroup', value: 'frds', displayName: 'FRDS', aliases: [], enabled: true },
  { category: 'releaseGroup', value: 'hdsweb', displayName: 'HDSWEB', aliases: [], enabled: true },
  { category: 'releaseGroup', value: 'hhweb', displayName: 'HHWEB', aliases: [], enabled: true },
];

/** 为测试中非 AV 的 16 条 M-Team 影视标题提供结构化 AI 返回桩（严禁任何成人标题命中此桩）。 */
function mockMTeamFilmTvAiAnalyze(title) {
  if (isAdultRssItem(title)) {
    assert.fail(`成人(AV)标题严禁调用或回退 DeepSeek AI: ${title}`);
  }
  if (title.includes('Solo Warrior')) {
    return { mediaType: 'series', name: 'Solo Warrior', nameZh: '孤勇者', seasonNumber: '01', releaseYear: '2026', episodes: '', resolution: '1080p', videoCodec: null, audioCodec: 'AAC', releaseGroup: 'HDSWEB', dynamicRanges: [], isSeasonPackCandidate: true, parseStatus: 'parsed', parseError: null };
  }
  if (title.includes('Hide and See')) {
    // 故意模拟旧习惯返回 isSeasonPackCandidate: false 的 needs_review，验证纯 S01 整季包确定性晋升逻辑
    return { mediaType: 'series', name: 'Hide and See', nameZh: '谜藏真相 第1季', seasonNumber: '01', releaseYear: '2026', episodes: '', resolution: '2160p', videoCodec: 'H265', audioCodec: 'DDP', releaseGroup: 'DepWeb', dynamicRanges: ['DV'], isSeasonPackCandidate: false, parseStatus: 'needs_review', parseError: '剧集缺少分集号且未明确为全集' };
  }
  if (title.includes('Love is Leaving')) {
    return { mediaType: 'series', name: 'Love is Leaving', nameZh: '安娜的爱人', seasonNumber: '01', releaseYear: '2022', episodes: '', resolution: '1080p', videoCodec: 'H264', audioCodec: 'AAC', releaseGroup: 'UBWEB', dynamicRanges: [], isSeasonPackCandidate: true, parseStatus: 'parsed', parseError: null };
  }
  if (title.includes('Euphoria')) {
    return { mediaType: 'series', name: 'Euphoria', nameZh: '亢奋 第三季', seasonNumber: '03', releaseYear: '2026', episodes: '', resolution: '1080p', videoCodec: 'H264', audioCodec: 'DDP', releaseGroup: 'UBWEB', dynamicRanges: [], isSeasonPackCandidate: true, parseStatus: 'parsed', parseError: null };
  }
  if (title.includes('The Nurse X')) {
    return { mediaType: 'series', name: 'The Nurse X', nameZh: '经验派护士～数字化到底是什么啊！？～', seasonNumber: '01', releaseYear: '2026', episodes: '', resolution: '1080p', videoCodec: 'H264', audioCodec: 'AAC', releaseGroup: 'UBWEB', dynamicRanges: [], isSeasonPackCandidate: true, parseStatus: 'parsed', parseError: null };
  }
  if (title.includes('Qing Zai Hao Hao Huo 1 Ci S01 2026')) {
    return { mediaType: 'series', name: null, nameZh: '请再好好活1次', seasonNumber: '01', releaseYear: '2026', episodes: '', resolution: '2160p', videoCodec: 'H265', audioCodec: 'DDP', releaseGroup: 'LongWeb', dynamicRanges: ['HDR'], isSeasonPackCandidate: true, parseStatus: 'parsed', parseError: null };
  }
  if (title.includes('Qing Zai Hao Hao Huo 1 Ci S01E30')) {
    return { mediaType: 'series', name: null, nameZh: '请再好好活1次', seasonNumber: '01', releaseYear: '2026', episodes: '30', resolution: '2160p', videoCodec: 'H265', audioCodec: 'DDP', releaseGroup: 'LongWeb', dynamicRanges: ['HDR'], isSeasonPackCandidate: false, parseStatus: 'parsed', parseError: null };
  }
  if (title.includes('Ting Yin')) {
    return { mediaType: 'series', name: null, nameZh: '听银', seasonNumber: '01', releaseYear: '2026', episodes: '07,08', resolution: '1080p', videoCodec: 'H264', audioCodec: 'AAC', releaseGroup: 'LongWeb', dynamicRanges: ['SDR'], isSeasonPackCandidate: false, parseStatus: 'parsed', parseError: null };
  }
  if (title.includes('OVERDO')) {
    return { mediaType: 'series', name: 'OVERDO', nameZh: '这一秒过火 全33集', seasonNumber: '01', releaseYear: '2026', episodes: '', resolution: '1080p', videoCodec: 'H264', audioCodec: 'AAC', releaseGroup: 'CHDWEB', dynamicRanges: [], isSeasonPackCandidate: true, parseStatus: 'parsed', parseError: null };
  }
  if (title.includes('Task 2025')) {
    return { mediaType: 'series', name: 'Task', nameZh: '特别小组', seasonNumber: '01', releaseYear: '2025', episodes: '', resolution: '2160p', videoCodec: 'H265', audioCodec: 'DDP', releaseGroup: 'UBWEB', dynamicRanges: ['HLG'], isSeasonPackCandidate: true, parseStatus: 'parsed', parseError: null };
  }
  if (title.includes('Three Kingdoms The Beginning')) {
    return { mediaType: 'movie', name: 'Three Kingdoms: The Beginning', nameZh: '三国第一部：争洛阳', seasonNumber: null, releaseYear: '2026', episodes: '', resolution: '2160p', videoCodec: 'H265', audioCodec: 'DTS', releaseGroup: 'CCZWEB', dynamicRanges: [], isSeasonPackCandidate: false, parseStatus: 'parsed', parseError: null };
  }
  if (title.includes('The Spy Who Dumped Me')) {
    return { mediaType: 'movie', name: 'The Spy Who Dumped Me', nameZh: 'The Spy Who Dumped Me/我的间谍前男友 (2018)', seasonNumber: null, releaseYear: '2018', episodes: '', resolution: '2160p', videoCodec: 'H265', audioCodec: 'TRUEHD', releaseGroup: 'COLAWEB', dynamicRanges: ['DV', 'HDR'], isSeasonPackCandidate: false, parseStatus: 'parsed', parseError: null };
  }
  if (title.includes('Carnal Knowledge')) {
    return { mediaType: 'movie', name: 'Carnal Knowledge', nameZh: '猎爱的人', seasonNumber: null, releaseYear: '1971', episodes: '', resolution: '2160p', videoCodec: 'H265', audioCodec: 'FLAC', releaseGroup: 'FRDS', dynamicRanges: ['DV', 'HDR'], isSeasonPackCandidate: false, parseStatus: 'parsed', parseError: null };
  }
  if (title.includes('The Day of the Jackal')) {
    return { mediaType: 'series', name: 'The Day of the Jackal', nameZh: '豺狼的日子 第一季', seasonNumber: '01', releaseYear: '2024', episodes: '', resolution: '2160p', videoCodec: 'H265', audioCodec: 'DDP', releaseGroup: 'UBWEB', dynamicRanges: [], isSeasonPackCandidate: true, parseStatus: 'parsed', parseError: null };
  }
  if (title.includes('Lanterns')) {
    return { mediaType: 'series', name: 'Lanterns', nameZh: '绿灯军团', seasonNumber: '01', releaseYear: '2026', episodes: '', resolution: '2160p', videoCodec: 'H265', audioCodec: 'DDP', releaseGroup: 'UBWEB', dynamicRanges: [], isSeasonPackCandidate: true, parseStatus: 'parsed', parseError: null };
  }
  if (title.includes('Us in Wonderland')) {
    const is1080 = title.includes('1080p');
    const dr = title.includes(' DV ') ? ['DV'] : title.includes(' HDR ') ? ['HDR'] : ['SDR'];
    return { mediaType: 'series', name: 'Us in Wonderland', nameZh: '明日乐园', seasonNumber: '01', releaseYear: '2026', episodes: '10', resolution: is1080 ? '1080p' : '2160p', videoCodec: is1080 ? 'H264' : 'H265', audioCodec: 'AAC', releaseGroup: 'MWeb', dynamicRanges: dr, isSeasonPackCandidate: false, parseStatus: 'parsed', parseError: null };
  }
  if (title.includes('Make It Two')) {
    return { mediaType: 'variety', name: 'Make It Two', nameZh: '请原地结婚 第一季', seasonNumber: '01', releaseYear: '2026', episodes: '00,01,02', resolution: '2160p', videoCodec: 'H265', audioCodec: 'DDP', releaseGroup: 'ADWeb', dynamicRanges: [], isSeasonPackCandidate: false, parseStatus: 'parsed', parseError: null };
  }
  if (title.includes('Twin Palace Dream')) {
    return { mediaType: 'series', name: 'Twin Palace Dream', nameZh: '双姝宫阑梦', seasonNumber: '01', releaseYear: '2026', episodes: '', resolution: '1080p', videoCodec: 'H264', audioCodec: 'AAC', releaseGroup: 'UBWEB', dynamicRanges: [], isSeasonPackCandidate: true, parseStatus: 'parsed', parseError: null };
  }
  if (title.includes('Where Colors Dream')) {
    return { mediaType: 'series', name: 'Where Colors Dream', nameZh: '画梦录', seasonNumber: '01', releaseYear: '2026', episodes: '', resolution: '2160p', videoCodec: 'H265', audioCodec: 'AAC', releaseGroup: 'HDSWEB', dynamicRanges: ['HDR'], isSeasonPackCandidate: true, parseStatus: 'parsed', parseError: null };
  }
  if (title.includes('Da Sheng Lai Le Ge Nv Fa Yi')) {
    return { mediaType: 'series', name: 'Da Sheng Lai Le Ge Nv Fa Yi', nameZh: '大盛来了个女法医', seasonNumber: '01', releaseYear: '2026', episodes: '01,02,03,04,05,06,07,08,09,10', resolution: '1080p', videoCodec: 'H264', audioCodec: 'AAC', releaseGroup: 'HDSWEB', dynamicRanges: [], isSeasonPackCandidate: false, parseStatus: 'parsed', parseError: null };
  }
  if (title.includes('On the Road S01 2026')) {
    return { mediaType: 'variety', name: 'On the Road', nameZh: '向野的我们', seasonNumber: '01', releaseYear: '2026', episodes: '', resolution: title.includes('2160p') ? '2160p' : '1080p', videoCodec: title.includes('H.265') ? 'H265' : 'H264', audioCodec: 'AAC', releaseGroup: 'HHWEB', dynamicRanges: ['SDR'], isSeasonPackCandidate: false, parseStatus: 'needs_review', parseError: '综艺缺少分集或期号且未明确为全集' };
  }
  throw new Error(`Unmapped test title: ${title}`);
}

test('pure regex AV extraction covers all 9 real mteam-torrentrss.xml AV items, FC2/HEYZO/6-digit codes, blacklists technical tokens, and intercepts codeless AV with 0 AI calls', async () => {
  const mteamArticles = parseRssXmlSample('../../prds/mteam-torrentrss.xml');
  assert.equal(mteamArticles.length, 30);

  const avArticles = mteamArticles.filter(item => isAdultRssItem(item.title, item.category));
  assert.equal(avArticles.length, 9);

  let aiCalls = 0;
  const recognition = new RssMediaRecognitionService(
    { listOptions: async () => dictionaryOptions, listKnownMedia: async () => [], remember: async () => {} },
    { analyze: async () => { aiCalls++; throw new Error('DeepSeek must never be called for AV'); } },
  );

  const extractedCodes = [];
  for (const item of avArticles) {
    const res = await recognition.inspect(item.title, true, undefined, { category: item.category });
    assert.equal(res.source, 'local');
    assert.equal(res.mediaType, 'av');
    assert.equal(res.parseStatus, 'parsed');
    extractedCodes.push(res.name);
  }
  assert.deepEqual(extractedCodes, [
    'DSOD-151', 'PGD-953', 'SNOS-496', 'DLDSS-597', 'CJOD-553',
    'DSOD-148', 'IPZZ-991', 'PGD-864', 'IPZZ-477',
  ]);

  // 各类番号变体归一化与技术词防误判
  assert.equal(extractAvCode('[AV(有碼)/HD Censored]fc2ppv_3124567 素人中字'), 'FC2-PPV-3124567');
  assert.equal(extractAvCode('[AV(無碼)/HD Uncensored]HEYZO 2851 高清'), 'HEYZO-2851');
  assert.equal(extractAvCode('[AV(有碼)/HD Censored]abp-987-uc 1080p WEB-DL DTS-HD UTF-8'), 'ABP-987');
  assert.equal(extractAvCode('[AV(無碼)/HD Uncensored]123126_001 カリビアンコム'), '123126-001');

  // 无明确番号的成人标题：严格本地拦截返回 needs_review，绝不回退调用 DeepSeek AI！
  const codeless = await recognition.inspect(
    '[AV(無碼)/HD Uncensored]素人流出 2026 精选合集 1080p WEB-DL H.265 DTS-HD UTF-8 MPEG-4',
    true,
    undefined,
    { category: 'AV(無碼)/HD Uncensored' },
  );
  assert.equal(codeless.mediaType, 'av');
  assert.equal(codeless.name, null);
  assert.equal(codeless.parseStatus, 'needs_review');
  assert.match(codeless.parseError, /未提取到明确番号/);
  assert.equal(aiCalls, 0);
});

test('M-Team 7 film/TV parsing enhancements: E00, S01E07-S01E08, pure S01 pack, MWeb bracket year, nameZh suffix cleanup, and DTS5.1/FLAC/TrueHD/HDRVi/DV5 specs', async () => {
  // E00 先导片与同季重复 S01 连号范围
  assert.equal(normalizeEpisodes('00-E02'), '00,01,02');
  assert.deepEqual(fileSeasonEpisodes('Make.It.Two.2026.S01E00-E02.2160p.mkv', [1]), { season: 1, episodes: ['00', '01', '02'] });
  assert.deepEqual(fileSeasonEpisodes('Ting.Yin.S01E07-S01E08.2026.1080p.mkv', [1]), { season: 1, episodes: ['07', '08'] });
  assert.equal(fileSeasonEpisodes('Cross.S01E09-S02E01.mkv', [1, 2]), null);
  assert.deepEqual(parseEpisodeNumberFromPath('/tv/Make.It.Two.S01E00.mkv'), { season: 1, episode: 0, episodeEnd: null });
  assert.deepEqual(parseEpisodeNumberFromPath('/tv/Ting.Yin.S01E07-S01E08.mkv'), { season: 1, episode: 7, episodeEnd: 8 });
  assert.equal(parseEpisodeNumberFromPath('/tv/Cross.S01E09-S02E01.mkv'), null);

  const e00Files = [
    { index: 0, name: 'Make.It.Two.S01E00.mkv', priority: 1 },
    { index: 1, name: 'Make.It.Two.S01E01.mkv', priority: 1 },
    { index: 2, name: 'Make.It.Two.S01E02.mkv', priority: 1 },
  ];
  assert.deepEqual(
    planTorrentFiles(e00Files, { seasonNumber: '01', episodes: '00,01,02', type: 'episode' }),
    { enabled: [0, 1, 2], disabled: [], episodes: '00,01,02' },
  );

  // 中文片名后缀清洗与电影「三国第一部：争洛阳」完整保留
  assert.equal(cleanChineseMediaName('亢奋 第三季', 'series'), '亢奋');
  assert.equal(cleanChineseMediaName('豺狼的日子 第一季', 'series'), '豺狼的日子');
  assert.equal(cleanChineseMediaName('这一秒过火 全33集', 'series'), '这一秒过火');
  assert.equal(cleanChineseMediaName('The Spy Who Dumped Me/我的间谍前男友 (2018)', 'movie'), '我的间谍前男友');
  assert.equal(cleanChineseMediaName('三国第一部：争洛阳', 'movie'), '三国第一部：争洛阳');

  // 音频声道与动态范围变体归一化
  assert.equal(canonicalSpec('audioCodec', 'DTS5.1'), 'DTS');
  assert.equal(canonicalSpec('audioCodec', 'FLAC 1.0'), 'FLAC');
  assert.equal(canonicalSpec('audioCodec', 'TrueHD 7.1 Atmos'), 'TRUEHD');
  assert.equal(canonicalSpec('audioCodec', 'DDP 5.1'), 'DDP');
  assert.equal(canonicalSpec('audioCodec', 'AAC 2.0'), 'AAC');
  assert.equal(canonicalSpec('dynamicRange', 'HDRVi'), 'HDR');
  assert.equal(canonicalSpec('dynamicRange', 'DV5杜比视界'), 'DV');

  // 纯 S01 整季包识别 vs HHClub 综艺「集结篇/出发篇」防误升
  assert.equal(
    isPureSeasonPackTitle('[TV Series/HD]Hide and See 2026 S01 2160p NF WEB-DL DUAL DV H.265 DDP 5.1 2Audio-DepWeb[谜藏真相 第1季 | 原名：Sonra Gözler Görür]'),
    true,
  );
  assert.equal(
    isPureSeasonPackTitle('[综艺]On the Road S01 2026 1080p YK WEB-DL H.264 AAC2.0-HHWEB[向野的我们 | 集结篇/出发篇 | 1080p SDR]'),
    false,
  );

  // MWeb 括号内年份（| 2026 |）与 HDRVi / DV5杜比视界 / TrueHD 7.1 / FLAC 1.0 / DTS5.1 本地续识别（0 AI 调用）
  const mwebHdrVi = '[TV Series/HD]Us in Wonderland S01E10 2160p TX WEB-DL AAC2.0 HDR HFR H.265-MWeb[明日乐园 | 2026 | 第1季第10集 | 2160p HDRVi 60FPS | 中国大陆]';
  const mwebDv5 = '[TV Series/HD]Us in Wonderland S01E10 2160p TX WEB-DL AAC2.0 DV H.265-MWeb[明日乐园 | 2026 | 第1季第10集 | 2160p DV5杜比视界 | 中国大陆]';
  const spyMovie = '[Movie/HD]The Spy Who Dumped Me 2018 2160p MA WEB-DL DV HDR H.265 TrueHD 7.1 Atmos-COLAWEB[The Spy Who Dumped Me/我的间谍前男友 (2018) | 2160p DV HDR]';
  const threeKingdoms = '[Movie/HD]Three Kingdoms The Beginning 2026 2160p YK HQ WEB-DL H.265 10bit DTS5.1 3Audio-CCZWEB[三国第一部：争洛阳 / Three Kingdoms: The Beginning | 2026]';
  assert.equal(readRssTitleIdentity(mwebHdrVi).releaseYear, '2026');

  let localOnlyAiCalls = 0;
  const localRec = new RssMediaRecognitionService(
    {
      listOptions: async () => dictionaryOptions,
      listKnownMedia: async () => [
        { type: 'series', name: 'Us in Wonderland', nameZh: '明日乐园', releaseYear: '2026', seasonNumber: '01' },
        { type: 'movie', name: 'The Spy Who Dumped Me', nameZh: '我的间谍前男友', releaseYear: '2018', seasonNumber: '' },
        { type: 'movie', name: 'Three Kingdoms: The Beginning', nameZh: '三国第一部：争洛阳', releaseYear: '2026', seasonNumber: '' },
      ],
      remember: async () => {},
    },
    { analyze: async () => { localOnlyAiCalls++; throw new Error('Should resolve locally'); } },
  );
  const parsedHdrVi = await localRec.inspect(mwebHdrVi);
  assert.equal(parsedHdrVi.source, 'local');
  assert.deepEqual(parsedHdrVi.dynamicRanges, ['HDR']);
  const parsedDv5 = await localRec.inspect(mwebDv5);
  assert.equal(parsedDv5.source, 'local');
  assert.deepEqual(parsedDv5.dynamicRanges, ['DV']);
  const parsedSpy = await localRec.inspect(spyMovie);
  assert.equal(parsedSpy.source, 'local');
  assert.equal(parsedSpy.audioCodec, 'TRUEHD');
  assert.deepEqual(parsedSpy.dynamicRanges, ['DV', 'HDR']);
  const optionsWithoutDrRequired = dictionaryOptions.filter(opt => opt.category !== 'dynamicRange');
  const parsedTk = await localRec.inspect(threeKingdoms, true, optionsWithoutDrRequired);
  assert.equal(parsedTk.source, 'local');
  assert.equal(parsedTk.audioCodec, 'DTS');
  assert.equal(parsedTk.nameZh, '三国第一部：争洛阳');
  assert.equal(localOnlyAiCalls, 0);
});

test('full 30-item mteam-torrentrss.xml + HDSky/HHClub multi-rule routing, dlv2 signature rotation stability, AV queue/manual/retention closed loop', async () => {
  const mteamArticles = parseRssXmlSample('../../prds/mteam-torrentrss.xml');
  const hdskyArticles = parseRssXmlSample('../../prds/hdsky-torrentrss.xml').slice(0, 2);
  const hhclubArticles = parseRssXmlSample('../../prds/hhclub-torrentrss.xml').slice(0, 2);
  assert.equal(hdskyArticles.length, 2);
  assert.equal(hhclubArticles.length, 2);

  const movieLibId = '1'.repeat(32);
  const tvLibId = '2'.repeat(32);
  const avLibId = '3'.repeat(32);

  // 配置 3 条分流规则绑定同一个 M-Team 聚合订阅源：
  // 规则 1：4K 电影库（仅 2160p，minReleaseYear: 2000 -> 过滤 1971 老片 Carnal Knowledge）
  // 规则 2：剧集与综艺库（单一 qbCategory: 'tv'，综艺 candidate 待追更）
  // 规则 3：私人电影库成人(AV)（技术参数留空 {}，必含关键词 ['中字']）
  const rules = [
    {
      id: 'rule-movie-4k',
      name: '4K 电影规则',
      enabled: true,
      sortOrder: 10,
      jellyfinLibraryId: movieLibId,
      jellyfinLibraryName: '4K 电影',
      jellyfinLibraryType: 'movie',
      resourceTypes: ['movie'],
      feeds: [{ uid: 'uid-mteam', name: 'M-Team - TP' }],
      qbCategory: 'movies-4k',
      selectedOptions: { resolution: ['2160p'] },
      requiredKeywords: [],
      blockedWords: [],
      minReleaseYear: 2000,
      varietyMode: 'candidate',
      retentionDays: 90,
    },
    {
      id: 'rule-tv-hdr',
      name: '4K 杜比/HDR 高优剧集规则',
      enabled: true,
      sortOrder: 15,
      jellyfinLibraryId: tvLibId,
      jellyfinLibraryName: '电视剧',
      jellyfinLibraryType: 'series',
      resourceTypes: ['series', 'variety'],
      feeds: [{ uid: 'uid-mteam', name: 'M-Team - TP' }],
      qbCategory: 'tv',
      // v1.11 按保存数组顺序 ['dv', 'hdr', 'hlg'] 择优：同批《明日乐园》中 DV5杜比视界（下标 0）胜过发布时间更新的 HDRVi（下标 1）
      selectedOptions: { resolution: ['2160p'], dynamicRange: ['dv', 'hdr', 'hlg'] },
      requiredKeywords: [],
      blockedWords: [],
      minReleaseYear: 1995,
      varietyMode: 'candidate',
      retentionDays: 60,
    },
    {
      id: 'rule-tv-main',
      name: '主力剧集与综艺规则',
      enabled: true,
      sortOrder: 20,
      jellyfinLibraryId: tvLibId,
      jellyfinLibraryName: '电视剧',
      jellyfinLibraryType: 'series',
      resourceTypes: ['series', 'variety'],
      feeds: [{ uid: 'uid-mteam', name: 'M-Team - TP' }],
      qbCategory: 'tv',
      selectedOptions: { resolution: ['2160p', '1080p'] },
      requiredKeywords: [],
      blockedWords: [],
      minReleaseYear: 1995,
      varietyMode: 'candidate',
      retentionDays: 60,
    },
    {
      id: 'rule-av-cn',
      name: 'M-Team 中字成人规则',
      enabled: true,
      sortOrder: 30,
      jellyfinLibraryId: avLibId,
      jellyfinLibraryName: '私人电影',
      jellyfinLibraryType: 'movie',
      resourceTypes: ['av'],
      feeds: [{ uid: 'uid-mteam', name: 'M-Team - TP' }],
      qbCategory: 'adult',
      selectedOptions: {},
      requiredKeywords: ['中字'],
      blockedWords: [],
      minReleaseYear: null,
      varietyMode: 'candidate',
      retentionDays: 15,
    },
  ];

  const mediaRows = [];
  const downloadRows = [];
  const cursorStore = new Map();
  const aiAnalyzedTitles = [];
  const freshNowSec = Math.floor(Date.now() / 1000);
  let currentArticles = mteamArticles.map(item => ({
    ...item,
    torrentURL: item.torrentURL.replace(/t=\d+/iu, `t=${freshNowSec}`),
  }));

  const recognition = new RssMediaRecognitionService(
    {
      listOptions: async () => dictionaryOptions,
      listKnownMedia: async title => {
        const id = readRssTitleIdentity(title);
        if (!id) return [];
        return mediaRows.filter(row => row.type === id.mediaType && row.releaseYear === id.releaseYear && (id.mediaType === 'movie' || row.seasonNumber === id.seasonNumber));
      },
      remember: async () => {},
    },
    {
      analyze: async title => {
        aiAnalyzedTitles.push(title);
        return mockMTeamFilmTvAiAnalyze(title);
      },
    },
  );

  const settings = { enabled: true, scanIntervalMinutes: 15, queueAddIntervalSeconds: 0, revision: 'rev-mteam-1' };
  const ruleRepo = {
    find: async ({ where } = {}) => rules.filter(r => where?.enabled === undefined || r.enabled === where.enabled),
    findOneBy: async ({ id }) => rules.find(r => r.id === id) ?? null,
  };
  const mediaRepo = {
    find: async ({ where } = {}) => mediaRows.filter(row => !where?.status || row.status === where.status),
    findBy: async scopes => mediaRows.filter(row => (Array.isArray(scopes) ? scopes : [scopes]).some(scope =>
      row.type === scope.type
      && (scope.name ? row.name?.toLowerCase() === scope.name.toLowerCase() : row.nameZh === scope.nameZh)
      && (scope.releaseYear === undefined || (typeof scope.releaseYear === 'string' ? row.releaseYear === scope.releaseYear : row.releaseYear === null)))),
    findOneBy: async ({ id }) => mediaRows.find(row => row.id === id) ?? null,
    insert: async entries => { mediaRows.push(...entries); },
    update: async ({ id }, patch) => {
      const target = mediaRows.find(row => row.id === id);
      if (target) Object.assign(target, patch);
      return { affected: target ? 1 : 0 };
    },
  };
  const downloadRepo = {
    find: async ({ where } = {}) => {
      if (!where) return downloadRows;
      const clauses = Array.isArray(where) ? where : [where];
      return downloadRows.filter(row => clauses.some(clause => {
        if (clause.mediaId && typeof clause.mediaId === 'string') {
          return row.mediaId === clause.mediaId && (!clause.status || row.status === clause.status);
        }
        if (clause.torrentURL) {
          if (clause.torrentURL._type === 'in') return clause.torrentURL.value.includes(row.torrentURL);
          if (clause.torrentURL._type === 'like') {
            const prefix = String(clause.torrentURL.value).replace(/%$/u, '');
            return Boolean(row.torrentURL?.startsWith(prefix));
          }
        }
        if (clause.mediaId?._type === 'in') {
          if (!clause.mediaId.value.includes(row.mediaId)) return false;
          if (!clause.type) return true;
          return clause.type._type === 'in' ? clause.type.value.includes(row.type) : row.type === clause.type;
        }
        return false;
      }));
    },
    findBy: async criteria => downloadRows.filter(r => r.torrentHash === criteria.torrentHash),
    countBy: async criteria => downloadRows.filter(r => r.torrentHash === criteria.torrentHash).length,
    insert: async entries => {
      downloadRows.push(...entries.map(item => ({ id: randomUUID(), ...item })));
    },
    update: async (criteria, patch) => {
      for (const row of downloadRows) {
        if (
          (criteria.id._type === 'in' ? criteria.id.value.includes(row.id) : row.id === criteria.id)
          && (!criteria.status || row.status === criteria.status)
        ) {
          Object.assign(row, patch);
        }
      }
    },
    delete: async () => {},
  };
  const getRepository = entity => {
    if (entity.name === 'SystemConfig') return { findOne: async () => ({ value: settings }) };
    if (entity.name === 'RssDownloadRule') return ruleRepo;
    if (entity.name === 'RssMedia') return mediaRepo;
    return downloadRepo;
  };

  let syncCalls = 0;
  const rssSnapshotService = {
    sync: async () => {
      syncCalls++;
      return { total: 1, synced: 1, skippedCooldown: 0, failed: 0, items: [] };
    },
    readSnapshot: async () => ({
      items: [
        { id: 'uid-mteam', uid: 'uid-mteam', name: 'M-Team - TP', url: 'https://rss.m-team.cc/rss', enabled: true, articles: currentArticles },
        // 未被任何启用规则选中的 HDSky / HHClub 订阅源应被按需跳过，零 AI 调用！
        { id: 'uid-hdsky', uid: 'uid-hdsky', name: 'HDSky', url: 'https://hdsky.me/rss', enabled: true, articles: hdskyArticles },
        { id: 'uid-hhclub', uid: 'uid-hhclub', name: 'HHClub', url: 'https://hhanclub.net/rss', enabled: true, articles: hhclubArticles },
      ],
    }),
  };

  const matchService = new RssDownloadMatchService(
    { snapshot: async () => ({ settings: { ...settings }, options: dictionaryOptions }) },
    rssSnapshotService,
    recognition,
    { getRepository: async entity => getRepository(entity), transaction: async work => work({ getRepository }) },
    { get: async key => cursorStore.get(key) ?? null, set: async (key, val) => { cursorStore.set(key, val); } },
    { getMany: async () => new Map() },
    { deliver: async () => new Set() },
    undefined,
    { connect: async () => ({ categories: async () => ['movies-4k', 'tv', 'adult'] }) },
  );

  // 第 1 轮扫描：先自动调用 rss.sync()，随后 25 条真实 M-Team 数据全部分流
  const firstScan = await matchService.scan(() => false);
  assert.equal(syncCalls, 1);
  // 断言 9 条 AV 全部通过纯正则识别，0 条 AV 进入 AI，全部通过 rss_media.ruleId 关联 rule-av-cn
  assert.equal(aiAnalyzedTitles.some(t => isAdultRssItem(t)), false);
  const avMedias = mediaRows.filter(m => m.type === 'av');
  assert.equal(avMedias.length, 9);
  assert.ok(avMedias.every(m => m.ruleId === 'rule-av-cn' && !('jellyfinLibraryId' in m)));
  assert.ok(downloadRows.filter(d => d.type === 'av').every(d => !('qbCategory' in d) && !('ruleId' in d)));

  // 断言电影：三国第一部：争洛阳 (2026) 与 我的间谍前男友 (2018) 命中 movies-4k，1971 老片被 minReleaseYear: 2000 过滤
  const queuedMovies = mediaRows.filter(m => m.type === 'movie');
  assert.deepEqual(queuedMovies.map(m => m.nameZh).sort(), ['三国第一部：争洛阳', '我的间谍前男友']);

  // 断言纯 S01 整季包《谜藏真相》(Hide and See 2026 S01) 晋升为 season 并标记 isEnded = true
  const hideAndSee = mediaRows.find(m => m.name === 'Hide and See');
  assert.ok(hideAndSee);
  assert.equal(hideAndSee.nameZh, '谜藏真相');
  assert.equal(hideAndSee.isEnded, true);

  // 断言《请再好好活1次》同批既有 S01 全30集又有 S01E30 时，仅入队 1 条 season 全集记录并跳过单集！
  const qzMedia = mediaRows.find(m => m.nameZh === '请再好好活1次');
  const qzDownloads = downloadRows.filter(d => d.mediaId === qzMedia.id);
  assert.equal(qzDownloads.length, 1);
  assert.equal(qzDownloads[0].type, 'season');

  // 断言《明日乐园》(MWeb 4 个版本) 仅择优入队 DV5杜比视界 最高优先级版本（1325081）！
  const wonderland = mediaRows.find(m => m.nameZh === '明日乐园');
  const wonderlandDownloads = downloadRows.filter(d => d.mediaId === wonderland.id);
  assert.equal(wonderlandDownloads.length, 1);
  assert.match(wonderlandDownloads[0].title, /DV5杜比视界/);
  assert.equal(wonderlandDownloads[0].episodes, '10');

  // 断言《听银》(S01E07-S01E08) 正确入队 07,08 分集，通过 tingYin.ruleId 归属 rule-tv-main（单一 qbCategory: 'tv'）
  const tingYin = mediaRows.find(m => m.nameZh === '听银');
  const tingYinDownload = downloadRows.find(d => d.mediaId === tingYin.id);
  assert.equal(tingYinDownload.type, 'episode');
  assert.equal(tingYinDownload.episodes, '07,08');
  assert.equal(tingYin.ruleId, 'rule-tv-main');

  // 断言综艺《请原地结婚》(S01E00-E02) 识别出 00,01,02 期并以 candidate 待追更状态入库（不直接排队下载）
  const makeItTwo = mediaRows.find(m => m.name === 'Make It Two');
  assert.equal(makeItTwo.type, 'variety');
  assert.equal(makeItTwo.nameZh, '请原地结婚');
  assert.equal(makeItTwo.status, 'candidate');
  const varietyCandidate = downloadRows.find(d => d.mediaId === makeItTwo.id);
  assert.equal(varietyCandidate.status, 'candidate');
  assert.equal(varietyCandidate.episodes, '00,01,02');
  assert.ok(firstScan.queued > 0);

  // 第 2 轮扫描：模拟 M-Team 15 分钟刷新所有 25 条 dlv2 链接中的 t 与 sign 动态参数！
  const aiCallsAfterFirstRound = aiAnalyzedTitles.length;
  const downloadsAfterFirstRound = downloadRows.length;
  currentArticles = mteamArticles.map(item => ({
    ...item,
    torrentURL: item.torrentURL
      .replace(/sign=[a-f0-9]+/iu, 'sign=ffffffffffffffffffffffffffffffff')
      .replace(/t=\d+/iu, 't=1899999999'),
  }));
  assert.equal(
    canonicalTorrentUrl(mteamArticles[0].torrentURL),
    canonicalTorrentUrl(currentArticles[0].torrentURL),
  );

  // 游标未变时：动态签名变化绝不失效游标，AI 调用数 0 增长，入队数 0！
  const secondScanSameRevision = await matchService.scan(() => false);
  assert.equal(secondScanSameRevision.processed, 0);
  assert.equal(secondScanSameRevision.queued, 0);
  assert.equal(aiAnalyzedTitles.length, aiCallsAfterFirstRound);

  // 即使管理员修改规则推进了 revision 触发全快照重扫：跨轮 canonicalTorrentUrl 查重依然 100% 识别重复，且自动把 candidate 的签名链接刷新为最新有效链接！
  settings.revision = 'rev-mteam-2';
  const thirdScanNewRevision = await matchService.scan(() => false);
  assert.equal(thirdScanNewRevision.queued, 0);
  assert.equal(downloadRows.length, downloadsAfterFirstRound);
  assert.match(varietyCandidate.torrentURL, /t=1899999999/);

  // 点击「追更」时同样使用最新有效签名链接晋升投递
  const deliveredOnFollow = [];
  const queueService = new RssDownloadQueueService(
    {
      getRepository: async entity => getRepository(entity),
      withAdvisoryLock: async (_lock, work) => work(),
      transaction: async work => work({ getRepository }),
    },
    { get: async () => settings },
    { snapshot: async () => ({ settings, options: dictionaryOptions }) },
    { connect: async () => ({ categories: async () => ['movies-4k', 'tv', 'adult'] }) },
    { getMany: async () => new Map() },
    { deliver: async urls => { deliveredOnFollow.push(...urls); return new Set(); }, queue: {} },
    undefined,
    rssSnapshotService,
  );
  currentArticles = currentArticles.map(item => ({
    ...item,
    torrentURL: item.torrentURL.replace(/t=1899999999/iu, 't=1955555555'),
  }));
  const followed = await queueService.followMedia(makeItTwo.id);
  assert.equal(followed.queuedCount, 1);
  assert.match(deliveredOnFollow[0], /t=1955555555/);

  // 验证手动添加 AV 种子到 'adult' 分类：纯正则提取番号入库（0 AI 调用），无番号留待核对
  const manualStore = new Map();
  const manualRedis = {
    evaluate: async (script, _keys, args) => {
      if (script.includes('HSETNX')) {
        if (!manualStore.has(args[0])) manualStore.set(args[0], args[1]);
        return 1;
      }
      if (script.includes('HGET')) return manualStore.get(args[0]) ?? null;
      if (script.includes('HSET')) { manualStore.set(args[0], args[1]); return 1; }
      if (script.includes('HDEL')) { manualStore.delete(args[0]); return 1; }
      return null;
    },
  };
  const manualHashOk = 'e'.repeat(40);
  const manualHashNoCode = 'f'.repeat(40);
  const autoTmmEnabledHashes = [];
  const manualQb = {
    torrents: async ({ hashes }) => hashes === manualHashOk
      ? [{ hash: manualHashOk, tags: [], state: 'downloading', category: 'adult', progress: 0.4, autoTmm: false, contentPath: '/private/SSIS-888-C' }]
      : [{ hash: manualHashNoCode, tags: [], state: 'downloading', category: 'adult', progress: 0.4, autoTmm: false, contentPath: '/private/Uncensored_Collection_1080p' }],
    files: async hash => hash === manualHashOk
      ? [
          { index: 0, name: 'SSIS-888-C/SSIS-888-C.mp4', priority: 1, progress: 0.4 },
          { index: 1, name: 'SSIS-888-C/SSIS-888-C.srt', priority: 1, progress: 1 },
        ]
      : [{ index: 0, name: 'Uncensored_Collection_1080p/video.mp4', priority: 1, progress: 0.4 }],
    setAutoManagement: async (hash, enable) => {
      if (enable) autoTmmEnabledHashes.push(hash);
    },
  };
  const aiBeforeManual = aiAnalyzedTitles.length;
  const syncService = new RssDownloadSyncService(
    {
      withAdvisoryLock: async (_k, work) => work(),
      getRepository: async entity => getRepository(entity),
      transaction: async work => work({
        getRepository: entity => {
          if (entity.name === 'RssMedia') {
            return {
              ...mediaRepo,
              insert: async row => {
                const id = randomUUID();
                mediaRows.push({ id, ...row });
                return { identifiers: [{ id }] };
              },
            };
          }
          if (entity.name === 'RssMediaRecord') {
            return {
              findOneBy: async () => null,
              insert: async row => {
                const id = randomUUID();
                downloadRows.push({ id, ...row });
                return { identifiers: [{ id }] };
              },
            };
          }
          return getRepository(entity);
        },
      }),
    },
    manualRedis,
    { connect: async () => manualQb },
    { get: async () => settings },
    { queue: {} },
    recognition,
    { runOnce: async () => true },
  );

  await syncService.onEvent({ event: 'added', torrentHash: manualHashOk, category: 'adult' });
  assert.equal(manualStore.has(manualHashOk), false);
  const manualAvMedia = mediaRows.find(m => m.name === 'SSIS-888');
  assert.ok(manualAvMedia);
  assert.equal(manualAvMedia.ruleId, 'rule-av-cn');
  assert.deepEqual(autoTmmEnabledHashes, [manualHashOk]);

  await syncService.onEvent({ event: 'added', torrentHash: manualHashNoCode, category: 'adult' });
  assert.match(JSON.parse(manualStore.get(manualHashNoCode)).message, /未提取到明确番号/);
  assert.equal(aiAnalyzedTitles.length, aiBeforeManual);

  // 验证按规则独立保留天数（AV 规则 15 天 vs 电影规则 90 天）及定向 Jellyfin 电影库番号删除（绝不误删其他电影库同名文件）
  assert.equal(pathMatchesAvCode('DSOD-151/DSOD-151.mp4', 'DSOD-151', 'DSOD-151'), true);
  assert.equal(pathMatchesAvCode('DSOD-1510/DSOD-1510.mp4', 'DSOD-151', null), false);

  const now = new Date('2026-12-31T03:00:00Z');
  const twentyDaysAgo = new Date(now.getTime() - 20 * 86_400_000);
  // 完结满 20 天：关联 15 天 AV 规则的 DSOD-151 已到期，而关联 90 天电影规则的 三国第一部：争洛阳 未到期！
  const dsodMedia = mediaRows.find(m => m.name === 'DSOD-151');
  dsodMedia.endedAt = twentyDaysAgo;
  dsodMedia.status = 'active';
  const tkMedia = mediaRows.find(m => m.nameZh === '三国第一部：争洛阳');
  tkMedia.endedAt = twentyDaysAgo;
  tkMedia.status = 'active';

  const deletedJfItems = [];
  const retentionService = new RssMediaRetentionService(
    {
      withAdvisoryLock: async (_k, work) => work(),
      getRepository: async entity => {
        if (entity.name === 'MediaRecognitionRecord') return { update: async () => {} };
        return getRepository(entity);
      },
      transaction: async work => work({ getRepository }),
    },
    { get: async () => ({ retentionCleanupEnabled: true, retentionDays: 60 }) },
    { snapshot: async () => ({ settings: { retentionCleanupEnabled: true, retentionDays: 60 }, options: [] }) },
    { connect: async () => ({ torrents: async () => [], deleteTorrentWithFiles: async () => {} }) },
    {
      connect: async () => ({
        libraries: async () => [
          { id: movieLibId, name: '4K 电影', mediaType: 'movie', locations: ['/media/movies4k'] },
          { id: avLibId, name: '私人电影', mediaType: 'movie', locations: ['/media/private'] },
        ],
        searchMovies: async () => [
          // 即使普通电影库存在同路径名文件，定向媒体库隔离也只删除 avLibId 下的条目！
          { id: 'jf-wrong-lib', name: 'DSOD-151', path: '/media/movies4k/DSOD-151/DSOD-151.mp4' },
          { id: 'jf-target-av', name: 'DSOD-151', path: '/media/private/DSOD-151/DSOD-151.mp4' },
        ],
        listMovies: async () => [],
        deleteItem: async id => { deletedJfItems.push(id); },
        refreshLibrary: async () => {},
      }),
    },
    { delete: async () => {} },
    { queue: { discard: async () => {} } },
  );

  await retentionService.runExpiredCleanupOnce(now);
  assert.equal(dsodMedia.status, 'cleaned');
  assert.equal(tkMedia.status, 'active');
  assert.deepEqual(deletedJfItems, ['jf-target-av']);

  // 启用规则追加订阅 HDSky 与 HHClub 后：HDSky 剧集正常路由至 tv，HHClub「集结篇/出发篇」保持 needs_review 绝不误升整季包
  assert.equal(aiAnalyzedTitles.some(t => t.includes('Where Colors Dream') || t.includes('On the Road')), false);
  rules.find(r => r.id === 'rule-tv-main').feeds.push({ uid: 'uid-hdsky', name: 'HDSky' }, { uid: 'uid-hhclub', name: 'HHClub' });
  const crossSiteScan = await matchService.scan(() => false);
  assert.equal(crossSiteScan.queued, 2);
  assert.ok(mediaRows.some(m => m.nameZh === '画梦录' && m.isEnded === true));
  assert.ok(mediaRows.some(m => m.nameZh === '大盛来了个女法医' && m.isEnded === false));
  assert.equal(mediaRows.some(m => m.nameZh === '向野的我们'), false);
});

test('dynamic signature >= 4m30s (270s) is pre-skipped in scan (0 AI calls) and skipped+deleted in add(), followMedia(), and retry() without refreshing feeds', async () => {
  const nowSec = Math.floor(Date.now() / 1000);
  const expiredSec = nowSec - 270; // 恰好满 4 分 30 秒（M-Team 5 分钟窗口预留 30 秒安全余量）
  const freshSec = nowSec - 60;    // 仅过去 1 分钟

  // HDSky 携带固定 passkey + 静态防篡改 sign（无时间戳 t）属于静态 Passkey 链接，永不过期
  const hdskyStaticSignUrl = 'https://hdsky.me/download.php?id=648655&passkey=testpasskey&sign=staticsign';
  assert.equal(dynamicTorrentUrlPrefix(hdskyStaticSignUrl), null);
  assert.equal(isDynamicTorrentUrlExpired(hdskyStaticSignUrl, null), false);

  const feedId = '11111111-1111-4111-8111-111111111111';
  const avRule = {
    id: 'rule-av-exp',
    name: '成人规则',
    enabled: true,
    sortOrder: 10,
    jellyfinLibraryId: '3'.repeat(32),
    jellyfinLibraryName: '私人电影',
    jellyfinLibraryType: 'movie',
    resourceTypes: ['av'],
    feeds: [{ uid: feedId, name: 'M-Team - TP' }],
    qbCategory: 'adult',
    selectedOptions: {},
    requiredKeywords: [],
    blockedWords: [],
    minReleaseYear: null,
    varietyMode: 'candidate',
    retentionDays: 15,
  };
  const tvRule = {
    id: 'rule-tv-exp',
    name: '剧集与综艺规则',
    enabled: true,
    sortOrder: 20,
    jellyfinLibraryId: '1'.repeat(32),
    jellyfinLibraryName: '剧集',
    jellyfinLibraryType: 'series',
    resourceTypes: ['series', 'variety'],
    feeds: [{ uid: feedId, name: 'M-Team - TP' }],
    qbCategory: 'tv',
    selectedOptions: { resolution: ['1080p', '2160p'] },
    requiredKeywords: [],
    blockedWords: [],
    minReleaseYear: 1995,
    varietyMode: 'candidate',
    retentionDays: 60,
  };

  let aiCalls = 0;
  let rssSyncCalls = 0;
  const qbAdds = [];
  const mediaStore = new Map();
  const downloadStore = new Map();
  const cursorStore = new Map();
  const cachedArticles = new Map();

  const matchesClause = (row, clause) => Object.entries(clause ?? {}).every(([k, v]) => {
    if (v && typeof v === 'object' && v._type === 'in') return v.value.includes(row[k]);
    if (v && typeof v === 'object' && v._type === 'like') return Boolean(row[k]?.startsWith(String(v.value).replace(/%$/u, '')));
    return row[k] === v;
  });
  const matchesWhere = (row, where) => !where || (Array.isArray(where) ? where.some(c => matchesClause(row, c)) : matchesClause(row, where));

  const mediaRepo = {
    find: async ({ where } = {}) => [...mediaStore.values()].filter(r => matchesWhere(r, where)),
    findBy: async where => [...mediaStore.values()].filter(r => matchesWhere(r, where)),
    findOneBy: async ({ id }) => mediaStore.get(id) ?? null,
    insert: async entries => {
      for (const item of Array.isArray(entries) ? entries : [entries]) {
        const id = item.id ?? randomUUID();
        mediaStore.set(id, { id, status: 'active', isEnded: false, endedAt: null, ...item });
      }
    },
    update: async ({ id }, patch) => {
      if (!mediaStore.has(id)) return { affected: 0 };
      mediaStore.set(id, { ...mediaStore.get(id), ...patch });
      return { affected: 1 };
    },
    delete: async ({ id }) => { mediaStore.delete(id); return { affected: 1 }; },
  };
  const downloadRepo = {
    find: async ({ where } = {}) => [...downloadStore.values()].filter(r => matchesWhere(r, where)),
    findOne: async ({ where } = {}) => {
      const row = downloadStore.get(where.id);
      return row ? { ...row, media: mediaStore.get(row.mediaId) } : null;
    },
    findOneBy: async ({ id }) => downloadStore.get(id) ?? null,
    existsBy: async ({ torrentHash }) => [...downloadStore.values()].some(r => r.torrentHash === torrentHash),
    insert: async entries => {
      for (const item of Array.isArray(entries) ? entries : [entries]) {
        const id = item.id ?? randomUUID();
        downloadStore.set(id, { id, status: 'pending', source: 'rss', torrentHash: null, torrentFiles: null, message: null, ...item });
      }
    },
    update: async (where, patch) => {
      let affected = 0;
      for (const [id, row] of downloadStore.entries()) {
        if (matchesWhere(row, where)) {
          downloadStore.set(id, { ...row, ...patch });
          affected++;
        }
      }
      return { affected };
    },
    delete: async where => {
      for (const [id, row] of [...downloadStore.entries()]) {
        if (matchesWhere(row, where)) downloadStore.delete(id);
      }
    },
  };
  const settings = { enabled: true, scanIntervalMinutes: 15, queueAddIntervalSeconds: 0, revision: 'rev-exp-1' };
  const getRepository = entity => {
    if (entity.name === 'SystemConfig') return { findOne: async () => ({ value: settings }) };
    if (entity.name === 'RssDownloadRule') return { find: async () => [avRule, tvRule], findOneBy: async ({ id }) => [avRule, tvRule].find(r => r.id === id) ?? null };
    if (entity.name === 'RssMedia') return mediaRepo;
    return downloadRepo;
  };
  const db = {
    withAdvisoryLock: async (_k, work) => work(),
    getRepository: async entity => getRepository(entity),
    transaction: async work => work({ getRepository }),
  };
  const redis = {
    get: async key => cursorStore.get(key) ?? null,
    set: async (key, val) => { cursorStore.set(key, val); },
  };
  const rssStub = {
    sync: async () => { rssSyncCalls++; return { total: 1, synced: 1, skippedCooldown: 0, failed: 0, items: [] }; },
    readSnapshot: async () => ({
      items: [{
        id: feedId,
        uid: feedId,
        name: 'M-Team - TP',
        url: 'https://rss.m-team.cc/rss',
        enabled: true,
        lastSyncedAt: new Date(freshSec * 1000).toISOString(),
        articles: [...cachedArticles.values()],
      }],
    }),
    lookupCachedTorrentUrl: async (rssName, canonical) => {
      assert.equal(rssName, 'M-Team - TP');
      const found = [...cachedArticles.values()].find(a => canonicalTorrentUrl(a.torrentURL) === canonical);
      return {
        feedFound: true,
        feedId,
        articleGuid: found?.id ?? null,
        articleTitle: found?.title ?? null,
        lastSyncedAt: new Date(freshSec * 1000),
        torrentUrl: found?.torrentURL ?? null,
      };
    },
  };

  // 1. 扫描阶段：本地缓存中已滑出最新 XML、时间戳满 4 分 30 秒的陈旧影视文章直接前置跳过，AI 调用为 0！
  cachedArticles.set('stale-tv', {
    id: 'stale-tv',
    title: '[TV Series/HD]Stale Show 2026 S01E01 1080p WEB-DL H.264 AAC-MWeb[陈旧剧集 第1集]',
    category: 'TV Series/HD',
    torrentURL: `https://rss.m-team.cc/api/rss/dlv2?sign=aaaa&t=${expiredSec}&tid=900001&uid=264393`,
  });
  cachedArticles.set('fresh-av', {
    id: 'fresh-av',
    title: '[AV(無碼)/HD Uncensored]DSOD-999 中字测试',
    category: 'AV(無碼)/HD Uncensored',
    torrentURL: `https://rss.m-team.cc/api/rss/dlv2?sign=bbbb&t=${freshSec}&tid=900002&uid=264393`,
  });

  const recognition = new RssMediaRecognitionService(
    { listOptions: async () => [{ category: 'resolution', value: '1080p', displayName: '1080p', aliases: [], enabled: true }], listKnownMedia: async () => [], remember: async () => {} },
    { analyze: async () => { aiCalls++; throw new Error('stale dynamic URL must not call AI'); } },
  );
  const matchService = new RssDownloadMatchService(
    { snapshot: async () => ({ settings, options: [{ category: 'resolution', value: '1080p', displayName: '1080p', aliases: [], enabled: true }] }) },
    rssStub,
    recognition,
    db,
    redis,
    { getMany: async () => new Map() },
    { deliver: async () => new Set() },
    undefined,
    { connect: async () => ({ categories: async () => ['adult', 'tv'] }) },
  );

  const scan1 = await matchService.scan(() => false);
  assert.equal(aiCalls, 0);
  assert.equal(scan1.queued, 1);
  assert.equal(rssSyncCalls, 1);
  const queuedAv = [...downloadStore.values()][0];
  assert.equal(queuedAv.type, 'av');

  // 2. 出队 add() 阶段：模拟任务在队列停留超过 4 分 30 秒，不触发 rss.sync()、不调 qb.add()，直接删除下载记录与空壳媒体并清理游标！
  const expiredAvUrl = `https://rss.m-team.cc/api/rss/dlv2?sign=bbbb&t=${expiredSec}&tid=900002&uid=264393`;
  downloadStore.set(queuedAv.id, { ...queuedAv, torrentURL: expiredAvUrl });
  cachedArticles.set('fresh-av', { ...cachedArticles.get('fresh-av'), torrentURL: expiredAvUrl });

  const jobs = new Map([[queuedAv.id, { id: queuedAv.id, attempts: 0, probes: 0 }]]);
  const queueStore = {
    claim: async () => jobs.values().next().value ?? null,
    renew: async () => true,
    reserveAddition: async () => 0,
    finish: async ({ id }) => { jobs.delete(id); return true; },
    reschedule: async () => true,
    discard: async id => { jobs.delete(id); },
    enqueue: async id => { jobs.set(id, { id, attempts: 0, probes: 0 }); },
  };
  const queueService = new RssDownloadQueueService(
    db,
    { get: async () => settings },
    { snapshot: async () => ({ settings, options: [] }) },
    {
      connect: async () => ({
        torrents: async () => [],
        categories: async () => ['adult', 'tv'],
        addMode: async () => 'stopped',
        add: async url => { qbAdds.push(url); return null; },
      }),
    },
    { getMany: async () => new Map(), delete: async () => {} },
    { deliver: async () => new Set(), queue: queueStore },
    undefined,
    rssStub,
    redis,
  );

  await queueService.runOnce();
  assert.equal(rssSyncCalls, 1); // 绝不反向触发订阅拉取！
  assert.deepEqual(qbAdds, []);  // 绝不向 qB 提交过期 URL！
  assert.equal(downloadStore.size, 0);
  assert.equal(mediaStore.size, 0); // 空壳媒体已同步删除！
  assert.equal(jobs.size, 0);

  // 若下轮 rss.scan 从上游同步回全新有效签名（t < 4 分 30 秒），因游标已清理可正常重新入队并提交 qB！
  const renewedUrl = `https://rss.m-team.cc/api/rss/dlv2?sign=cccc&t=${nowSec}&tid=900002&uid=264393`;
  cachedArticles.set('fresh-av', { ...cachedArticles.get('fresh-av'), torrentURL: renewedUrl });
  const scan2 = await matchService.scan(() => false);
  assert.equal(scan2.queued, 1);
  const requeued = [...downloadStore.values()][0];
  jobs.set(requeued.id, { id: requeued.id, attempts: 0, probes: 0 });
  await queueService.runOnce();
  assert.deepEqual(qbAdds, [renewedUrl]);

  // 3. 待追更综艺 followMedia() 与失败记录 retry() 遇到超 4 分 30 秒动态签名同样不反拉订阅、直接跳过并删除记录与空壳媒体！
  const syncBeforeFollow = rssSyncCalls;
  mediaStore.set('var-exp', { id: 'var-exp', type: 'variety', name: 'VarExp', status: 'candidate', ruleId: tvRule.id, isEnded: false, endedAt: null });
  downloadStore.set('cand-exp', {
    id: 'cand-exp', mediaId: 'var-exp', type: 'episode', episodes: '01', rssName: 'M-Team - TP', source: 'rss', status: 'candidate',
    torrentURL: `https://rss.m-team.cc/api/rss/dlv2?sign=dddd&t=${expiredSec}&tid=900003&uid=264393`,
  });
  const followExpired = await queueService.followMedia('var-exp');
  assert.equal(followExpired.queuedCount, 0);
  assert.equal(followExpired.skippedCount, 1);
  assert.equal(followExpired.deletedMedia, true);
  assert.equal(downloadStore.has('cand-exp'), false);
  assert.equal(mediaStore.has('var-exp'), false);

  mediaStore.set('fail-media', { id: 'fail-media', type: 'av', name: 'SONE-777', status: 'active', ruleId: avRule.id, isEnded: true, endedAt: new Date() });
  downloadStore.set('fail-exp', {
    id: 'fail-exp', mediaId: 'fail-media', type: 'av', episodes: '', rssName: 'M-Team - TP', source: 'rss', status: 'failed', torrentHash: null,
    torrentURL: `https://rss.m-team.cc/api/rss/dlv2?sign=eeee&t=${expiredSec}&tid=900004&uid=264393`,
  });
  const retryExpired = await queueService.retry('fail-exp');
  assert.equal(retryExpired.skippedExpired, true);
  assert.equal(retryExpired.deletedRecord, true);
  assert.equal(retryExpired.deletedMedia, true);
  assert.equal(downloadStore.has('fail-exp'), false);
  assert.equal(mediaStore.has('fail-media'), false);
  assert.equal(rssSyncCalls, syncBeforeFollow); // 全程 0 次订阅拉取
});
