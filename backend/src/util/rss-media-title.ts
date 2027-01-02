import type { RssMediaType } from '../model/rss-media.entity';
import { technicalCategories } from '../model/rss-media.model';
import type { KnownRssMedia, RssTitleAnalysis, TechnicalCategory, TechnicalOption } from '../model/rss-media.model';

const seasonPack = /全\s*(?:集|季|[0-9一二三四五六七八九十百两]+\s*[集季期])|(?<![a-z0-9])complete(?![a-z0-9])/iu;
const moviePrefixHint = /电影|movies?|film/iu;
const varietyPrefixHint = /综艺|真人秀|脱口秀/iu;
const seriesPrefixHint = /电视剧|剧集|短剧|韩剧|美剧|日剧|tv\s*series|drama|anime|动漫|动画|纪录片|documentar/iu;
const nonMoviePrefixHint = /电视剧|剧集|综艺|真人秀|脱口秀|短剧|韩剧|美剧|日剧|tv\s*series|tv\s*shows|drama|anime|动漫|动画|纪录片|documentar|music|音乐|体育|sport/iu;
const episodeMarkerHint = /(?<![a-z0-9])(?:S\d{1,3}|Season[\s._-]*\d{1,3}|EP?\d{1,4})(?![a-z0-9])|第\s*[\d零一二三四五六七八九十百两\s,，、\-–—~～至]+\s*[季集期]/iu;
const pureSeasonDisqualifierHint = /(?<![a-z0-9])(?:S\d{1,3}E\d{1,4}|EP?\d{1,4}|OVA|OAD|SP|PV|Sample|Trailer|Featurette|Extras?)(?![a-z0-9])|第\s*[\d零一二三四五六七八九十百两\s,，、\-–—~～至]+\s*[集期话話]|更新至|先导|特辑|特典|花絮|预告|片花|彩蛋|番外|超前|(?:集结|出发|上|下|前|后|番外|特别|先导|超前|预热)篇/iu;

const adultCategoryPattern = /\b(?:AV|Adult|Uncensored|Censored|Gay\s*Porn)\b|AV\s*[（(]?(?:無碼|无码|有碼|有码)|成人|無碼|有碼|三级/iu;
const unambiguousAdultCodePattern = /\b(?:FC2[\s_-]*PPV[\s_-]*\d{5,7}|HEYZO[\s_-]*\d{4})\b/iu;
const adultEpisodicExclusionPattern = /(?<![a-z0-9])S\d{1,2}E\d{1,3}(?![a-z0-9])|第\s*\d{1,3}\s*[季集期]/iu;
const avPrefixBlacklist = new Set([
  'WEB', 'DTS', 'BLU', 'HDR', 'UTF', 'MPEG', 'MP', 'WIN', 'ISO', 'DVD', 'BD', 'AC', 'EAC', 'AAC',
  'DD', 'DDP', 'HEVC', 'AVC', 'AV', 'FPS', 'BIT', 'CH', 'PART', 'CD', 'DISC', 'DISK', 'EP', 'VOL',
  'SEASON', 'VER', 'SHA', 'MD', 'COVID', 'TYPE', 'SDR', 'EDR', 'HLG', 'FLAC', 'OPUS', 'TRUEHD', 'LTX',
]);

const signals: Partial<Record<TechnicalCategory, RegExp>> = {
  resolution: /\d{3,4}p|[248]k/gi,
  videoCodec: /[Hx][ ._-]?26[45]|HEVC|AVC|AV1|VP[89]|MPEG[ .-]?2/gi,
  audioCodec: /DDP(?:\s*\d(?:\.\d)?)?(?:[.\s]*Atmos)?|DD\+(?:\s*\d(?:\.\d)?)?|E[-]?AC[-]?3(?:\s*\d(?:\.\d)?)?|AAC(?:\s*\d(?:\.\d)?)?|FLAC(?:\s*\d(?:\.\d)?)?|DTS(?:-HD(?:[ .-]MA)?|-X)?(?:\s*\d(?:\.\d)?)?|TRUEHD(?:\s*\d(?:\.\d)?)?(?:[.\s]*Atmos)?|AC[-]?3(?:\s*\d(?:\.\d)?)?|OPUS(?:\s*\d(?:\.\d)?)?|DD(?:\s*\d(?:\.\d)?)?/gi,
  dynamicRange: /HDR10\+|HDR10|HDRVi(?:vid)?|HDR|HLG|DV\d*杜比视界|DV|DOVI|DOLBY VISION|杜比视界|SDR|EDR/gi,
};

/** 将常见标题写法归并到同一个技术参数值。 */
export function canonicalSpec(category: TechnicalCategory, input: string): string {
  const value = input.trim().toUpperCase();
  const compact = value.replace(/[ ._-]+/g, '');
  if (category === 'resolution') return ({ '4K': '2160p', '8K': '4320p' } as Record<string, string>)[value] ?? value.toLowerCase();
  if (category === 'videoCodec') {
    if (/^(?:H265|X265|HEVC)$/.test(compact)) return 'H265';
    if (/^(?:H264|X264|AVC)$/.test(compact)) return 'H264';
  }
  if (category === 'audioCodec') {
    if (/^(?:DD(?:P|\+)\d*(?:ATMOS)?|EAC3\d*|DOLBYDIGITALPLUS)$/.test(compact)) return 'DDP';
    if (/^AAC\d*$/.test(compact)) return 'AAC';
    if (/^(?:AC3\d*|DD\d*)$/.test(compact)) return 'AC3';
    if (/^DTSHDMA\d*$/.test(compact)) return 'DTS-HD MA';
    if (/^DTSHD\d*$/.test(compact)) return 'DTS-HD';
    if (/^DTSX\d*$/.test(compact)) return 'DTS-X';
    if (/^DTS\d*$/.test(compact)) return 'DTS';
    if (/^FLAC\d*$/.test(compact)) return 'FLAC';
    if (/^TRUEHD\d*(?:ATMOS)?$/.test(compact)) return 'TRUEHD';
    if (/^OPUS\d*$/.test(compact)) return 'OPUS';
  }
  if (category === 'dynamicRange') {
    if (/^(?:DV\d*(?:杜比视界)?|DOVI|DOLBYVISION|杜比视界)$/.test(compact)) return 'DV';
    if (/^HDRVI(?:VID)?$/.test(compact)) return 'HDR';
  }
  return value;
}

/** 清理中文主片名尾随的季号、全集数或括号年份后缀，同时保留片名自身的部数（如「三国第一部：争洛阳」）。 */
export function cleanChineseMediaName(nameZh: string | null | undefined, mediaType?: RssMediaType | null): string | null {
  if (typeof nameZh !== 'string') return null;
  let current = nameZh.trim();
  if (!current) return null;
  // 若带斜杠且首段为纯英文而次段含中文（如 "The Spy Who Dumped Me/我的间谍前男友 (2018)"），提取首个含中文段。
  if (current.includes('/') && !/\p{Script=Han}/u.test(current.split('/')[0])) {
    const firstChineseSeg = current.split('/').map(seg => seg.trim()).find(seg => /\p{Script=Han}/u.test(seg));
    if (firstChineseSeg) current = firstChineseSeg;
  }
  for (let pass = 0; pass < 3; pass++) {
    const before = current;
    const withoutYear = current.replace(/\s*[（(](?:19|20)\d{2}[)）]\s*$/u, '').trim();
    if (withoutYear) current = withoutYear;
    const withoutTotal = current.replace(/\s+全\s*(?:[0-9一二三四五六七八九十百两]+\s*[集季期]|[集季])\s*$/u, '').trim();
    if (withoutTotal) current = withoutTotal;
    if (mediaType === 'series' || mediaType === 'variety') {
      const withoutSeason = current.replace(
        /(?:\s*[\[(（【]\s*第\s*[0-9零一二三四五六七八九十百两]+\s*季\s*[\])）】]|\s+第\s*[0-9零一二三四五六七八九十百两]+\s*季)\s*$/u,
        '',
      ).trim();
      if (withoutSeason) current = withoutSeason;
    }
    if (current === before) break;
  }
  return current || null;
}

/** 判断标题是否属于无单集/期号/预告标记的纯单季整季包（如 "Hide and See 2026 S01 ... [谜藏真相 第1季 | ...]"）。 */
export function isPureSeasonPackTitle(title: string): boolean {
  const leadingMatch = /^\s*\[([^\]]*)\]\s*/u.exec(title);
  const leadingTag = leadingMatch?.[1] ?? '';
  if (moviePrefixHint.test(leadingTag) && !nonMoviePrefixHint.test(leadingTag)) return false;
  if (pureSeasonDisqualifierHint.test(title)) return false;
  const release = (leadingMatch ? title.slice(leadingMatch[0].length) : title).split('[')[0].trim();
  const releaseSeasons = [...release.matchAll(/(?<![a-z0-9])S(\d{1,3})(?![a-z0-9])/gi)];
  return releaseSeasons.length === 1;
}

/** 判断 RSS 条目或手动任务标题是否属于成人 (AV) 资源（供全入口零 AI 本地拦截）。 */
export function isAdultRssItem(title: string, articleCategory?: string | null, forceAv = false): boolean {
  if (forceAv) return true;
  if (adultEpisodicExclusionPattern.test(title)) return false;
  const leadingTag = /^\s*\[([^\]]*)\]/u.exec(title)?.[1] ?? '';
  if (adultCategoryPattern.test(leadingTag)) return true;
  if (articleCategory && adultCategoryPattern.test(articleCategory)) return true;
  return unambiguousAdultCodePattern.test(title);
}

/** 校验六位无码番号前缀是否满足 MMDDYY 或 YYMMDD 的合法月日结构。 */
function isValidSixDigitDatePrefix(digits: string): boolean {
  if (!/^\d{6}$/u.test(digits)) return false;
  const a = Number(digits.slice(0, 2));
  const b = Number(digits.slice(2, 4));
  const c = Number(digits.slice(4, 6));
  const mmddyy = a >= 1 && a <= 12 && b >= 1 && b <= 31;
  const yymmdd = b >= 1 && b <= 12 && c >= 1 && c <= 31;
  return mmddyy || yymmdd;
}

/** 使用纯正则表达式从标题提取唯一规范化大写番号（自动剥离 -C/-U/-UC/-CH/-4K 尾缀并排除技术词）。 */
export function extractAvCode(title: string): string | null {
  const leadingMatch = /^\s*\[([^\]]*)\]\s*/u.exec(title);
  const body = (leadingMatch ? title.slice(leadingMatch[0].length) : title).trim();
  const primarySegment = body.split('[')[0].trim();
  const segments = primarySegment && primarySegment !== body ? [primarySegment, body] : [body];

  for (const text of segments) {
    const fc2 = /\bFC2[\s_-]*(?:PPV[\s_-]*)?(\d{5,7})\b/iu.exec(text);
    if (fc2) return `FC2-PPV-${fc2[1]}`;

    const heyzo = /\bHEYZO[\s_-]*(\d{4})\b/iu.exec(text);
    if (heyzo) return `HEYZO-${heyzo[1]}`;

    for (const match of text.matchAll(/(?<![A-Za-z0-9])((?:\d{2,3})?[A-Za-z]{2,6}|T28|S2M(?:BD)?)-(\d{2,5})(?:[-_](?:C|U|UC|CH|4K))?(?![A-Za-z0-9])/giu)) {
      const rawPrefix = match[1].toUpperCase();
      const lettersOnly = rawPrefix.replace(/^\d+/u, '');
      const digits = match[2];
      if (avPrefixBlacklist.has(rawPrefix) || avPrefixBlacklist.has(lettersOnly)) continue;
      const afterIndex = (match.index ?? 0) + match[0].length;
      // 排除类似 DTS-5.1、AAC-2.0 等带小数点声道数的伪匹配。
      if (text[afterIndex] === '.' && /\d/u.test(text[afterIndex + 1] ?? '')) continue;
      return `${rawPrefix}-${digits}`;
    }

    for (const match of text.matchAll(/(?<![\d-])(\d{6})[-_](\d{2,3})(?![\d-])/gu)) {
      if (isValidSixDigitDatePrefix(match[1])) {
        return `${match[1]}-${match[2]}`;
      }
    }
  }
  return null;
}

/** 规范化番号用于跨数据源等价比较（消除 FANZA 等源超 3 位前导零差异，如 DLDSS-00597 与 DLDSS-597 视为等价，保留 MIDA-008 等 3 位编号）。 */
export function comparableAvCode(raw: string | null | undefined): string | null {
  if (typeof raw !== 'string' || !raw.trim()) return null;
  const extracted = extractAvCode(raw) ?? raw.trim().toUpperCase();
  if (/^(?:FC2-PPV-\d{5,7}|HEYZO-\d{4}|\d{6}-\d{2,3})$/u.test(extracted)) {
    return extracted;
  }
  const stdMatch = /^((?:\d{2,3})?[A-Z]{2,6}|T28|S2M(?:BD)?)-(\d{2,5})$/u.exec(extracted);
  if (!stdMatch) return null;
  const prefix = stdMatch[1];
  const lettersOnly = prefix.replace(/^\d+/u, '');
  if (avPrefixBlacklist.has(prefix) || avPrefixBlacklist.has(lettersOnly)) return null;
  const normalizedDigits = stdMatch[2].replace(/^0+(?=\d{3})/u, '');
  return `${prefix}-${normalizedDigits}`;
}

/** 判断两个番号文本在归一化后是否指向同一明确番号。 */
export function sameAvCode(left: string | null | undefined, right: string | null | undefined): boolean {
  const a = comparableAvCode(left);
  const b = comparableAvCode(right);
  return Boolean(a && b && a === b);
}

/** 从 Jellyfin 或 MetaTube 的 ProviderIds 键值中提取全部可识别番号（兼容 "JavBus:DLDSS-597" 与无连字符的 "FANZA:1dldss00597"）。 */
export function extractAvCodesFromProviderIds(providerIds: Record<string, string> | null | undefined): string[] {
  if (!providerIds || typeof providerIds !== 'object') return [];
  const codes = new Set<string>();
  for (const rawValue of Object.values(providerIds)) {
    if (typeof rawValue !== 'string' || !rawValue.trim()) continue;
    const direct = extractAvCode(rawValue);
    if (direct) {
      codes.add(direct);
      continue;
    }
    const tail = rawValue.trim().split(/[:/]/u).pop()?.trim() ?? '';
    const compactMatch = /^(?:h_\d+|\d{1,3})?([a-z]{2,6})(\d{3,5})(?:[a-z]{0,2})?$/iu.exec(tail);
    if (compactMatch) {
      const prefix = compactMatch[1].toUpperCase();
      if (!avPrefixBlacklist.has(prefix)) {
        codes.add(`${prefix}-${compactMatch[2]}`);
      }
    }
  }
  return [...codes];
}

/** 对成人 (AV) 标题执行 100% 本地正则提取（绝不调用 AI），无明确番号时直接返回 needs_review。 */
export function inspectAdultTitle(title: string, _options?: TechnicalOption[]): RssTitleAnalysis {
  const leadingMatch = /^\s*\[([^\]]*)\]\s*/u.exec(title);
  const release = (leadingMatch ? title.slice(leadingMatch[0].length) : title).split('[')[0].trim();
  const code = extractAvCode(title);

  const pickSingleSpec = (category: Exclude<TechnicalCategory, 'releaseGroup' | 'dynamicRange'>): string | null => {
    const pattern = signals[category];
    if (!pattern) return null;
    const values = new Set(
      [...title.matchAll(pattern)]
        .map(match => match[0])
        .filter(token => containsToken(title, token))
        .map(token => canonicalSpec(category, token)),
    );
    return values.size === 1 ? values.values().next().value! : null;
  };
  const dynamicRanges = [...new Set(
    [...title.matchAll(signals.dynamicRange!)]
      .map(match => match[0])
      .filter(token => containsToken(title, token))
      .map(token => canonicalSpec('dynamicRange', token)),
  )];
  const groupMatch = /-([a-z][a-z0-9.@_]{1,31})\s*$/i.exec(release)?.[1] ?? null;
  const releaseGroup = groupMatch && !/^(?:DL|RIP|REMUX|RAY|C|U|UC|CH|4K)$/i.test(groupMatch) && groupMatch.toUpperCase() !== code?.split('-')[1]
    ? groupMatch
    : null;

  if (!code) {
    return {
      mediaType: 'av',
      name: null,
      nameZh: null,
      seasonNumber: null,
      releaseYear: null,
      episodes: '',
      resolution: pickSingleSpec('resolution'),
      videoCodec: pickSingleSpec('videoCodec'),
      audioCodec: pickSingleSpec('audioCodec'),
      releaseGroup,
      dynamicRanges,
      isSeasonPackCandidate: false,
      parseStatus: 'needs_review',
      parseError: '成人(AV)标题未提取到明确番号，跳过下载',
    };
  }

  return {
    mediaType: 'av',
    name: code,
    nameZh: null,
    seasonNumber: null,
    releaseYear: null,
    episodes: '',
    resolution: pickSingleSpec('resolution'),
    videoCodec: pickSingleSpec('videoCodec'),
    audioCodec: pickSingleSpec('audioCodec'),
    releaseGroup,
    dynamicRanges,
    isSeasonPackCandidate: false,
    parseStatus: 'parsed',
    parseError: null,
  };
}

/** 规范发行年份：单部/剧集返回四位年份串（如 "2026"），跨年电影合集返回严格递增起止串（如 "2004,2017"）。 */
export function normalizeReleaseYear(input: string | number | null | undefined): string | null {
  if (input === null || input === undefined) return null;
  if (typeof input === 'number') {
    return Number.isInteger(input) && input >= 1800 && input <= 2199 ? String(input) : null;
  }
  const trimmed = input.trim();
  if (!trimmed) return null;
  const single = /^(\d{4})$/u.exec(trimmed);
  if (single) {
    const year = Number(single[1]);
    return year >= 1800 && year <= 2199 ? String(year) : null;
  }
  const range = /^(\d{4})\s*[,，\-–—~～至]\s*(\d{4})$/u.exec(trimmed);
  if (!range) return null;
  const start = Number(range[1]);
  const end = Number(range[2]);
  if (start < 1800 || end > 2199 || start >= end) return null;
  return `${start},${end}`;
}

/** 判断规范年份是否表示跨年电影合集（形如 "2004,2017"）。 */
export function isMovieCollectionYear(releaseYear: string | null | undefined): boolean {
  const normalized = normalizeReleaseYear(releaseYear);
  return Boolean(normalized?.includes(','));
}

/** 提取规范年份对应的起止数字数组（单年返回 1 项，合集返回升序 2 项）。 */
export function parseReleaseYearBounds(releaseYear: string | null | undefined): [number] | [number, number] | null {
  const normalized = normalizeReleaseYear(releaseYear);
  if (!normalized) return null;
  const parts = normalized.split(',').map(Number);
  return parts.length === 2 ? [parts[0], parts[1]] : [parts[0]];
}

/** 展开季号或季范围并输出去重、升序且至少两位的逗号分隔季号串。 */
export function normalizeSeasons(input: string | number): string | null {
  if (typeof input === 'number') {
    return Number.isInteger(input) && input >= 0 && input <= 999 ? String(input).padStart(2, '0') : null;
  }
  if (!input.trim()) return null;
  const seasons = new Set<number>();
  for (const entry of input.split(/[,，、]/)) {
    const range = /^\s*(?:S|Season\s*)?(\d{1,3})(?:\s*[-–—~～至]\s*(?:S|Season\s*)?(\d{1,3}))?\s*$/iu.exec(entry);
    if (!range) return null;
    const first = Number(range[1]);
    const last = Number(range[2] ?? range[1]);
    if (first < 0 || last < first || last > 999 || last - first > 50 || seasons.size > 50) return null;
    for (let season = first; season <= last; season++) seasons.add(season);
    if (seasons.size > 50) return null;
  }
  if (!seasons.size) return null;
  return [...seasons].sort((a, b) => a - b).map(season => String(season).padStart(2, '0')).join(',');
}

/** 将规范季号串解析为升序去重的数字季号数组。 */
export function parseSeasonList(input: string | number): number[] {
  const normalized = normalizeSeasons(input);
  return normalized ? normalized.split(',').map(Number) : [];
}

/** 返回两个季号列表升序去重的交集，用于多季去重、完结覆盖与屏蔽拦截。 */
export function overlappingSeasons(left: string | number, right: string | number): number[] {
  const rightSet = new Set(parseSeasonList(right));
  return rightSet.size ? parseSeasonList(left).filter(season => rightSet.has(season)) : [];
}

/** 判断两个季号列表是否存在交集，用于多季去重、完结覆盖与屏蔽拦截。 */
export function seasonsOverlap(left: string | number, right: string | number): boolean {
  return overlappingSeasons(left, right).length > 0;
}

/** 展开分集范围并输出去重、排序且至少两位的逗号分隔集号（兼容 00 先导片）。 */
export function normalizeEpisodes(input: string): string | null {
  if (!input.trim()) return '';
  const episodes = new Set<number>();
  for (const entry of input.split(/[,，、]/)) {
    const range = /^\s*(\d{1,4})(?:\s*[-–—~～至]\s*E?(\d{1,4}))?\s*$/i.exec(entry);
    if (!range) return null;
    const first = Number(range[1]);
    const last = Number(range[2] ?? range[1]);
    if (first < 0 || last < first || last - first > 500 || episodes.size > 500) return null;
    for (let episode = first; episode <= last; episode++) episodes.add(episode);
    if (episodes.size > 500) return null;
  }
  return [...episodes].sort((a, b) => a - b).map(episode => String(episode).padStart(2, '0')).join(',');
}

/** 将英文季集标记（支持 S01E07-S01E08 同季重复写 S01，拒绝跨季 S01E09-S02E02）转换为待 normalizeEpisodes 展开的串。 */
export function extractEnglishSeasonEpisodeTokens(text: string): Array<{ season: number; rawEpisodes: string }> | null {
  const matches = [...text.matchAll(/(?<![a-z0-9])S(\d{1,3})((?:E\d{1,4}(?:\s*[-–~]\s*(?:S\d{1,3})?E?\d{1,4})?)+)(?![a-z0-9])/gi)];
  if (!matches.length) return [];
  const tokens: Array<{ season: number; rawEpisodes: string }> = [];
  for (const match of matches) {
    const leadSeason = Number(match[1]);
    let body = match[2];
    let crossSeason = false;
    body = body.replace(/([-–~]\s*)S(\d{1,3})E?/gi, (_sub, sep: string, tailSeason: string) => {
      if (Number(tailSeason) !== leadSeason) crossSeason = true;
      return `${sep}E`;
    });
    if (crossSeason) return null;
    tokens.push({
      season: leadSeason,
      rawEpisodes: body.slice(1).replace(/(?<=\d)E(?=\d)/gi, ','),
    });
  }
  return tokens;
}

/** 从明确的英文和中文分集标记取值，存在冲突时交给 AI；综艺无集号时回退读取明确期号。 */
function explicitEpisodes(title: string, release: string, mediaType: RssMediaType): string | null {
  const englishTokens = extractEnglishSeasonEpisodeTokens(release);
  if (englishTokens === null) return null;
  const english = englishTokens.map(item => item.rawEpisodes);
  const chinese = [...title.matchAll(/第\s*([\d\s,，、\-–—~～至]+)\s*集/gu)].map(match => match[1]);
  const primary = [...english, ...chinese];
  if (primary.length) {
    const results = primary.map(normalizeEpisodes);
    return results[0] && results.every(value => value === results[0]) ? results[0] : null;
  }
  if (mediaType !== 'variety') return null;
  const issues = [...title.matchAll(/第\s*([\d\s,，、\-–—~～至]+)\s*期/gu)].map(match => match[1]).map(normalizeEpisodes);
  return issues.length && issues[0] && issues.every(value => value === issues[0]) ? issues[0] : null;
}

/** 匹配完整技术标记，避免 HDR10+ 被当成 HDR10 或 DVDRip 被当成 DV。 */
function containsToken(title: string, value: string): boolean {
  const escaped = value.replace(/[.*+?^\${}()|[\]\\]/g, '\\$&');
  return new RegExp('(?<![A-Za-z0-9+])' + escaped + '(?![A-Za-z0-9+])', 'iu').test(title);
}

/** 识别标题中实际出现的参数，遇到未知值或互相冲突的值时交给 AI。 */
function matchSpecs(title: string, release: string, options: TechnicalOption[]) {
  const result = new Map<TechnicalCategory, string[]>();
  for (const category of technicalCategories) {
    const entries = options.filter(option => option.category === category);
    const pattern = signals[category];
    // 仅取发布段末尾最后一个连字符后的压制组，避免在点号分隔标题中被 DTS-HD / WEB-DL 提前截获。
    const group = /-([a-z][a-z0-9.@_]*)\s*$/i.exec(release)?.[1];
    const observed = pattern
      ? [...title.matchAll(pattern)].map(match => match[0]).filter(token => containsToken(title, token))
      : group && !/^(?:DL|RIP|REMUX|RAY)$/i.test(group) ? [group] : [];
    const matches = new Set<string>();
    for (const entry of entries) {
      const aliases = [entry.value, entry.displayName, ...entry.aliases].filter(Boolean);
      const canonical = canonicalSpec(category, entry.value);
      const matched = observed.some(token => aliases.some(alias => canonicalSpec(category, token) === canonicalSpec(category, alias)));
      if (matched || (category !== 'releaseGroup' && aliases.some(alias => containsToken(title, alias)))) {
        matches.add(category === 'releaseGroup' && group ? group : canonical);
      }
    }
    if (observed.some(token => !entries.some(entry =>
      [entry.value, entry.displayName, ...entry.aliases].some(alias => canonicalSpec(category, alias) === canonicalSpec(category, token))))) return null;
    if ((!matches.size && entries.some(option => option.enabled)) || (category !== 'dynamicRange' && matches.size > 1)) return null;
    if (category === 'dynamicRange' && matches.has('SDR') && [...matches].some(value => /^(?:HDR|DV)/.test(value))) return null;
    result.set(category, [...matches]);
  }
  return result;
}

/** 提取可用于查询媒体候选的类型、年份和季号；跨平台兼容多种分类前缀、无前缀标题及括号内独立年份槽位。 */
export function readRssTitleIdentity(title: string): {
  mediaType: RssMediaType;
  release: string;
  releaseYear: string;
  seasonNumber: string;
} | null {
  if (isAdultRssItem(title)) return null;
  if (seasonPack.test(title)) return null;
  const leadingMatch = /^\s*\[([^\]]*)\]\s*/u.exec(title);
  const leadingTag = leadingMatch?.[1] ?? '';
  const bodyAfterTag = leadingMatch ? title.slice(leadingMatch[0].length) : title;
  const bracketIdx = bodyAfterTag.indexOf('[');
  const release = (bracketIdx >= 0 ? bodyAfterTag.slice(0, bracketIdx) : bodyAfterTag).trim();
  const trailingDesc = bracketIdx >= 0 ? bodyAfterTag.slice(bracketIdx) : '';
  const years = new Set(release.match(/(?<!\d)(?:19|20)\d{2}(?![\da-z])/gi)?.map(Number));
  const rangeMatches = [...release.matchAll(/(?<!\d)((?:19|20)\d{2})\s*[-–—~～至]\s*((?:19|20)\d{2})(?![\da-z])/gi)];

  // MWeb 等官组常将年份放在后方中文括号独立槽位（如 "[明日乐园 | 2026 | 第1季第10集 | ...]" 或 "(2018)"）。
  if (years.size === 0 && rangeMatches.length === 0 && trailingDesc) {
    for (const match of trailingDesc.matchAll(/(?:^|[|｜/(\[（【\s])((?:19|20)\d{2})(?=$|[|｜/)\]）】\s])/gu)) {
      years.add(Number(match[1]));
    }
  }

  const seasons = new Set([
    ...[...release.matchAll(/(?<![a-z0-9])S(\d{1,3})(?=E\d|[^a-z0-9]|$)/gi)].map(match => Number(match[1])),
    ...[...title.matchAll(/第\s*(\d{1,3})\s*季/gu)].map(match => Number(match[1])),
  ]);

  if (rangeMatches.length > 0) {
    // 电影合集起止年份区间要求严格递增（如 2004-2017）；同年区间或多段冲突一律交由 AI 拦截。
    if (rangeMatches.length !== 1 || years.size !== 2 || seasons.size > 0) return null;
    if (nonMoviePrefixHint.test(leadingTag) || episodeMarkerHint.test(title)) return null;
    const releaseYear = normalizeReleaseYear(`${rangeMatches[0][1]},${rangeMatches[0][2]}`);
    if (!releaseYear || !releaseYear.includes(',')) return null;
    return { mediaType: 'movie', release, releaseYear, seasonNumber: '' };
  }

  if (years.size !== 1) return null;
  const releaseYear = String(years.values().next().value!);

  if (seasons.size === 1) {
    // 电影前缀与季号冲突，或前缀同时含综艺与剧集冲突时，交由 AI 核对。
    if (moviePrefixHint.test(leadingTag) && !nonMoviePrefixHint.test(leadingTag)) return null;
    const isVariety = varietyPrefixHint.test(leadingTag)
      || (!seriesPrefixHint.test(leadingTag) && /先导片|第\s*\d{1,3}\s*期|真人秀|脱口秀/u.test(trailingDesc))
      || (/^tv\s*series(?:\/hd)?$/iu.test(leadingTag.trim()) && /先导片|第\s*\d{1,3}\s*期|真人秀|脱口秀/u.test(trailingDesc));
    const isSeries = seriesPrefixHint.test(leadingTag) && !isVariety;
    if (varietyPrefixHint.test(leadingTag) && seriesPrefixHint.test(leadingTag)) return null;
    const season = seasons.values().next().value!;
    return { mediaType: isVariety && !isSeries ? 'variety' : 'series', release, releaseYear, seasonNumber: String(season).padStart(2, '0') };
  }
  if (seasons.size > 1) return null;

  // 无季号且前缀不含非电影类别、标题无任何集/期号时，可尝试匹配库中已知电影。
  if (nonMoviePrefixHint.test(leadingTag) || episodeMarkerHint.test(title)) return null;
  return { mediaType: 'movie', release, releaseYear, seasonNumber: '' };
}

/** 仅在历史媒体身份、分集（剧集/综艺）和当前标题的字典参数均可确定时本地识别。 */
export function identifyKnownTitle(title: string, media: KnownRssMedia[], options: TechnicalOption[]): RssTitleAnalysis | null {
  const identity = readRssTitleIdentity(title);
  if (!identity) return null;
  const { mediaType, release, releaseYear, seasonNumber } = identity;
  const chineseCandidates = new Map<string, KnownRssMedia>();
  const englishOnlyCandidates = new Map<string, KnownRssMedia>();
  const bilingualNames = new Set<string>();
  const lowerTitle = title.toLowerCase();
  for (const item of media) {
    const itemType = item.type ?? 'series';
    if (itemType !== mediaType || item.releaseYear !== releaseYear) continue;
    if (mediaType !== 'movie' && item.seasonNumber !== seasonNumber) continue;
    const nameZh = item.nameZh?.trim();
    const name = item.name?.trim();
    const englishKey = name?.toLowerCase();
    const matchedChinese = nameZh && title.includes(nameZh) ? nameZh : null;
    const matchedEnglish = name && lowerTitle.includes(name.toLowerCase()) ? name : null;
    if (!matchedChinese && !matchedEnglish) continue;
    if (nameZh) {
      if (englishKey) bilingualNames.add(englishKey);
      const existing = chineseCandidates.get(nameZh);
      chineseCandidates.set(nameZh, {
        ...item, type: mediaType, name: existing?.name ?? matchedEnglish, nameZh: existing?.nameZh ?? matchedChinese,
      });
    } else if (englishKey) {
      englishOnlyCandidates.set(englishKey, { ...item, type: mediaType, name: matchedEnglish, nameZh: null });
    }
  }
  // 同季同年的纯英文记录与双语记录可以合并，多个中文片名仍视为歧义。
  for (const englishKey of bilingualNames) englishOnlyCandidates.delete(englishKey);
  if (chineseCandidates.size + englishOnlyCandidates.size !== 1) return null;
  const item = chineseCandidates.values().next().value ?? englishOnlyCandidates.values().next().value!;
  const specs = matchSpecs(title, release, options);
  if (!specs || ![...specs.values()].some(values => values.length)) return null;
  if (mediaType === 'movie') {
    return {
      mediaType: 'movie',
      name: item.name,
      nameZh: item.nameZh,
      releaseYear: item.releaseYear,
      seasonNumber: null,
      episodes: '',
      resolution: specs.get('resolution')?.[0] ?? null,
      videoCodec: specs.get('videoCodec')?.[0] ?? null,
      audioCodec: specs.get('audioCodec')?.[0] ?? null,
      releaseGroup: specs.get('releaseGroup')?.[0] ?? null,
      dynamicRanges: specs.get('dynamicRange') ?? [],
      isSeasonPackCandidate: false,
      parseStatus: 'parsed',
      parseError: null,
    };
  }
  const episodes = explicitEpisodes(title, release, mediaType);
  if (!episodes) return null;
  return {
    mediaType,
    name: item.name,
    nameZh: item.nameZh,
    releaseYear: item.releaseYear,
    seasonNumber: item.seasonNumber,
    episodes,
    resolution: specs.get('resolution')?.[0] ?? null,
    videoCodec: specs.get('videoCodec')?.[0] ?? null,
    audioCodec: specs.get('audioCodec')?.[0] ?? null,
    releaseGroup: specs.get('releaseGroup')?.[0] ?? null,
    dynamicRanges: specs.get('dynamicRange') ?? [],
    isSeasonPackCandidate: false,
    parseStatus: 'parsed',
    parseError: null,
  };
}
