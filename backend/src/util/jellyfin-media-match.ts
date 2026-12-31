import type { RecognitionLibrary } from '../model/media-recognition.model';
import { hasOwnContentPath } from './rss-download-replacement';
import { normalizeReleaseYear } from './rss-media-title';

const chineseDigits: Record<string, number> = { 零: 0, 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9 };

/** 解析简单中文数字（如 一、二、十、十二），无法确定时返回 null。 */
function parseChineseNumber(raw: string): number | null {
  if (/^\d{1,3}$/u.test(raw)) return Number(raw);
  if (raw === '十') return 10;
  if (raw.includes('十')) {
    const [tens, ones] = raw.split('十');
    const high = tens ? chineseDigits[tens] : 1;
    const low = ones ? chineseDigits[ones] : 0;
    if (high !== undefined && low !== undefined) return high * 10 + low;
    return null;
  }
  return raw.length === 1 && chineseDigits[raw] !== undefined ? chineseDigits[raw] : null;
}

/** 归一化英文路径与片名，忽略大小写并把常见分隔符与冒号视作等价空格。 */
function normalizeEnglish(value: string): string {
  return value.trim().toLowerCase().replace(/[\s._:：-]+/gu, ' ').trim();
}

/** 统一路径分隔符和末尾斜杠，便于切出相对媒体库根目录的子路径。 */
function cleanPath(input: string): string {
  return input.trim().replaceAll('\\', '/').replace(/\/+$/u, '');
}

/** 校验条目路径严格位于指定类型的 Jellyfin 媒体库根目录之下，并返回相对子路径。 */
function relativeLibraryPath(
  libraries: RecognitionLibrary[],
  mediaType: RecognitionLibrary['mediaType'],
  itemPath: string | null | undefined,
): { library: RecognitionLibrary; relativePath: string } | null {
  if (!itemPath?.trim()) return null;
  let best: { library: RecognitionLibrary; rootLen: number; relativePath: string } | null = null;
  const cleanedItem = cleanPath(itemPath);
  for (const library of libraries) {
    if (library.mediaType !== mediaType) continue;
    for (const root of library.locations) {
      if (!hasOwnContentPath(itemPath, root)) continue;
      const cleanedRoot = cleanPath(root);
      if (!best || cleanedRoot.length > best.rootLen) {
        const relativePath = cleanedItem.slice(cleanedRoot.length).replace(/^\/+/u, '');
        best = { library, rootLen: cleanedRoot.length, relativePath };
      }
    }
  }
  return best ? { library: best.library, relativePath: best.relativePath } : null;
}

/** 校验条目路径严格位于某个剧集媒体库根目录之下，并返回相对子路径。 */
export function relativeSeriesLibraryPath(
  libraries: RecognitionLibrary[],
  itemPath: string | null | undefined,
): { library: RecognitionLibrary; relativePath: string } | null {
  return relativeLibraryPath(libraries, 'series', itemPath);
}

/** 校验条目路径严格位于某个电影媒体库根目录之下，并返回相对子路径。 */
export function relativeMovieLibraryPath(
  libraries: RecognitionLibrary[],
  itemPath: string | null | undefined,
): { library: RecognitionLibrary; relativePath: string } | null {
  return relativeLibraryPath(libraries, 'movie', itemPath);
}

/** 提取去掉冒号副标题、尾部「特别篇」或尾随季号/年份数字后的基础中文名，用于搜索与路径兜底匹配。 */
export function baseChineseName(nameZh: string | null): string | null {
  const raw = nameZh?.trim();
  if (!raw) return null;
  const base = raw.replace(/[：:].*$/u, '').replace(/(?:\s*特别篇|\d+)$/u, '').trim();
  return base.length >= 2 && base !== raw ? base : null;
}

/** 生成去重的 Jellyfin 搜索关键词序列：原中文名 -> 基础中文名 -> 英文名。 */
export function jellyfinSearchTerms(name: string | null, nameZh: string | null): string[] {
  const candidates = [nameZh?.trim(), baseChineseName(nameZh), name?.trim()];
  const result: string[] = [];
  for (const term of candidates) {
    if (term && !result.includes(term)) result.push(term);
  }
  return result;
}

/** 核对路径是否包含中文名、基础中文名或英文名（满足其一即可，英文兼容空格/点号分隔并带词边界）。 */
export function pathMatchesMediaName(relativePath: string, name: string | null, nameZh: string | null): boolean {
  if (nameZh?.trim() && relativePath.includes(nameZh.trim())) return true;
  const baseZh = baseChineseName(nameZh);
  if (baseZh && relativePath.includes(baseZh)) return true;
  const normalizedName = name ? normalizeEnglish(name) : '';
  if (!normalizedName) return false;
  const normalizedPath = normalizeEnglish(relativePath);
  const escaped = normalizedName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp('(?<![a-z0-9])' + escaped + '(?![a-z0-9])', 'iu').test(normalizedPath);
}

/** 核对路径是否包含带数字边界的发行年份（电影合集起止年要求同时包含起始年与结束年）。 */
export function pathMatchesMediaYear(relativePath: string, releaseYear: string | number): boolean {
  const normalized = normalizeReleaseYear(releaseYear);
  if (!normalized) return false;
  return normalized.split(',').every(year => new RegExp('(?<!\\d)' + year + '(?!\\d)', 'u').test(relativePath));
}

/** 提取路径中独立出现的 4 位年份（1900–2099），忽略紧贴中文或英文字母的片名数字，用于后续季放宽年份时的跨年代冲突检查。 */
export function extractPathYears(relativePath: string): number[] {
  const years = new Set<number>();
  for (const match of relativePath.matchAll(/(?<![\da-z\p{Script=Han}])(?:19|20)\d{2}(?![\da-z])/giu)) {
    years.add(Number(match[0]));
  }
  return [...years].sort((a, b) => a - b);
}

/** 从相对路径中提取全部明确季号及季区间，输出升序两位串数组（如 S01 -> ["01"]，S01-S02 -> ["01", "02"]）。 */
export function extractPathSeasons(relativePath: string): string[] {
  const seasons = new Set<number>();
  const rangePattern = /(?<![a-z0-9])(?:S|Season[\s._-]*)(\d{1,3})\s*[-–—~～至]\s*(?:S|Season[\s._-]*)?(\d{1,3})(?![a-z0-9])/giu;
  const stripped = relativePath.replace(rangePattern, (_full, startRaw: string, endRaw: string) => {
    const first = Number(startRaw);
    const last = Number(endRaw);
    if (first >= 0 && last >= first && last <= 999 && last - first <= 50) {
      for (let season = first; season <= last; season++) seasons.add(season);
    }
    return ' ';
  });

  for (const match of stripped.matchAll(/全\s*(\d{1,2}|[一二三四五六七八九十两]+)\s*季/gu)) {
    const count = parseChineseNumber(match[1]);
    if (count !== null && count >= 1 && count <= 50) {
      for (let season = 1; season <= count; season++) seasons.add(season);
    }
  }
  for (const match of stripped.matchAll(/(?<![a-z0-9])(?:S|Season[\s._-]*)(\d{1,3})(?![a-z0-9])/giu)) {
    seasons.add(Number(match[1]));
  }
  for (const match of stripped.matchAll(/第\s*(\d{1,3}|[零一二三四五六七八九十两]+)\s*季/gu)) {
    const value = parseChineseNumber(match[1]);
    if (value !== null) seasons.add(value);
  }
  return [...seasons].sort((a, b) => a - b).map(season => String(season).padStart(2, '0'));
}

/** 核对电影媒体库相对路径是否匹配成人(AV)记录的顶层目录或明确番号（带词边界忽略大小写）。 */
export function pathMatchesAvCode(relativePath: string, code: string | null, rootDir?: string | null): boolean {
  const cleanedRel = relativePath.trim().replaceAll('\\', '/').replace(/^\/+/u, '');
  if (!cleanedRel) return false;
  const topSegment = cleanedRel.split('/')[0]?.trim();
  if (rootDir?.trim() && topSegment === rootDir.trim()) return true;

  const normalizedCode = code?.trim().toUpperCase();
  if (!normalizedCode) return false;

  const fc2Match = /^FC2-PPV-(\d{5,7})$/u.exec(normalizedCode);
  if (fc2Match) {
    return new RegExp(`(?<![a-z0-9])FC2[\\s._-]*(?:PPV[\\s._-]*)?${fc2Match[1]}(?![a-z0-9])`, 'iu').test(cleanedRel);
  }

  const parts = normalizedCode
    .split('-')
    .filter(Boolean)
    .map(part => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  if (!parts.length) return false;
  return new RegExp(`(?<![a-z0-9])${parts.join('[\\s._-]*')}(?![a-z0-9])`, 'iu').test(cleanedRel);
}

/** 判断两个升序两位季号数组是否完全一致。 */
export function sameSeasonSet(left: string[], right: string[]): boolean {
  return left.length === right.length && left.every((value, index) => value === right[index]);
}
