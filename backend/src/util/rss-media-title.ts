import type { RssMediaType } from '../model/rss-media.entity';
import { technicalCategories } from '../model/rss-media.model';
import type { KnownRssMedia, RssTitleAnalysis, TechnicalCategory, TechnicalOption } from '../model/rss-media.model';

const seasonPack = /全\s*(?:集|季|[0-9一二三四五六七八九十百两]+\s*[集季期])/u;
const moviePrefixHint = /电影|movies?|film/iu;
const varietyPrefixHint = /综艺|真人秀|脱口秀/iu;
const seriesPrefixHint = /电视剧|剧集|短剧|韩剧|美剧|日剧|tv\s*series|drama|anime|动漫|动画|纪录片|documentar/iu;
const nonMoviePrefixHint = /电视剧|剧集|综艺|真人秀|脱口秀|短剧|韩剧|美剧|日剧|tv\s*series|tv\s*shows|drama|anime|动漫|动画|纪录片|documentar|music|音乐|体育|sport/iu;
const episodeMarkerHint = /(?<![a-z0-9])(?:S\d{1,3}|Season[\s._-]*\d{1,3}|EP?\d{1,4})(?![a-z0-9])|第\s*[\d零一二三四五六七八九十百两\s,，、\-–—~～至]+\s*[季集期]/iu;
const signals: Partial<Record<TechnicalCategory, RegExp>> = {
  resolution: /\d{3,4}p|[248]k/gi,
  videoCodec: /[Hx][ ._-]?26[45]|HEVC|AVC|AV1|VP[89]|MPEG[ .-]?2/gi,
  audioCodec: /DDP(?:\d(?:\.\d)?)?(?:\.Atmos)?|DD\+(?:\d(?:\.\d)?)?|E[-]?AC[-]?3|AAC(?:\d(?:\.\d)?)?|FLAC|DTS(?:-HD(?:[ .-]MA)?)?|TRUEHD|AC[-]?3|OPUS|DD(?:\d(?:\.\d)?)?/gi,
  dynamicRange: /HDR10\+|HDR10|HDR|HLG|DV|DOVI|DOLBY VISION|杜比视界|SDR|EDR/gi,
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
    if (/^(?:DD(?:P|\+)\d*(?:ATMOS)?|EAC3|DOLBYDIGITALPLUS)$/.test(compact)) return 'DDP';
    if (/^AAC\d*$/.test(compact)) return 'AAC';
    if (/^(?:AC3|DD\d*)$/.test(compact)) return 'AC3';
    if (compact === 'DTSHDMA') return 'DTS-HD MA';
  }
  if (category === 'dynamicRange' && /^(?:DV|DOVI|DOLBYVISION|杜比视界)$/.test(compact)) return 'DV';
  return value;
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

/** 展开分集范围并输出去重、排序且至少两位的逗号分隔集号。 */
export function normalizeEpisodes(input: string): string | null {
  if (!input.trim()) return '';
  const episodes = new Set<number>();
  for (const entry of input.split(/[,，、]/)) {
    const range = /^\s*(\d{1,4})(?:\s*[-–—~～至]\s*E?(\d{1,4}))?\s*$/i.exec(entry);
    if (!range) return null;
    const first = Number(range[1]);
    const last = Number(range[2] ?? range[1]);
    if (first < 1 || last < first || last - first > 500 || episodes.size > 500) return null;
    for (let episode = first; episode <= last; episode++) episodes.add(episode);
    if (episodes.size > 500) return null;
  }
  return [...episodes].sort((a, b) => a - b).map(episode => String(episode).padStart(2, '0')).join(',');
}

/** 从明确的英文和中文分集标记取值，存在冲突时交给 AI；综艺无集号时回退读取明确期号。 */
function explicitEpisodes(title: string, release: string, mediaType: RssMediaType): string | null {
  const english = [...release.matchAll(/S\d{1,3}((?:E\d{1,4}(?:\s*[-–~]\s*E?\d{1,4})?)+)(?![a-z0-9])/gi)]
    .map(match => match[1].slice(1).replace(/(?<=\d)E(?=\d)/gi, ','));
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

/** 提取可用于查询媒体候选的类型、年份和季号；跨平台兼容多种分类前缀与无前缀标题。 */
export function readRssTitleIdentity(title: string): {
  mediaType: RssMediaType;
  release: string;
  releaseYear: string;
  seasonNumber: string;
} | null {
  if (seasonPack.test(title)) return null;
  const leadingMatch = /^\s*\[([^\]]*)\]\s*/u.exec(title);
  const leadingTag = leadingMatch?.[1] ?? '';
  const release = (leadingMatch ? title.slice(leadingMatch[0].length) : title).split('[')[0].trim();
  const years = new Set(release.match(/(?<!\d)(?:19|20)\d{2}(?![\da-z])/gi)?.map(Number));
  const rangeMatches = [...release.matchAll(/(?<!\d)((?:19|20)\d{2})\s*[-–—~～至]\s*((?:19|20)\d{2})(?![\da-z])/gi)];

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
    const isVariety = varietyPrefixHint.test(leadingTag);
    const isSeries = seriesPrefixHint.test(leadingTag);
    if (isVariety && isSeries) return null;
    const season = seasons.values().next().value!;
    return { mediaType: isVariety ? 'variety' : 'series', release, releaseYear, seasonNumber: String(season).padStart(2, '0') };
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
