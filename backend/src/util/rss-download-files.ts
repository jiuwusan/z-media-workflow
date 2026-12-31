import type { QBittorrentQueueFile, QBittorrentQueueTorrent } from '../model/rss-download-queue.model';
import type { RssMediaRecord } from '../model/rss-media-record.entity';
import type { RssMedia } from '../model/rss-media.entity';
import { extractEnglishSeasonEpisodeTokens, isMovieCollectionYear, normalizeEpisodes, normalizeReleaseYear, parseSeasonList } from './rss-media-title';

const maxEpisodeDirLength = 200;

export type EpisodeDirectoryRenamePlan =
  | { status: 'aligned' }
  | { status: 'wait' }
  | { status: 'rename'; kind: 'folder'; oldPath: string; newPath: string }
  | { status: 'rename'; kind: 'files'; entries: Array<{ oldPath: string; newPath: string }> };

type SeasonDirectoryRenamePlan =
  | { status: 'skip'; reason: string }
  | { status: 'wait' }
  | { status: 'aligned'; root: string }
  | Extract<EpisodeDirectoryRenamePlan, { kind: 'folder' }>;

/** 清洗目录名中的路径非法字符与空白，统一折叠为单点分隔并去除首尾点号。 */
function sanitizeDirectorySegment(value: string | null | undefined): string {
  if (!value) return '';
  const cleaned = value
    .replace(/[\u0000-\u001f\u007f/\\:：*?"<>|\s]+/gu, '.')
    .replace(/\.{2,}/gu, '.')
    .replace(/^\.+|\.+$/gu, '');
  return cleaned === '.' || cleaned === '..' ? '' : cleaned;
}

/** 从种子文件清单提取唯一的顶层目录名（或单文件名），散放多个根目录文件时返回 null。 */
export function extractTorrentRootDir(files: Array<Pick<QBittorrentQueueFile, 'name'>>): string | null {
  if (!files.length) return null;
  const roots = new Set<string>();
  for (const file of files) {
    const first = file.name.replaceAll('\\', '/').replace(/^\/+/u, '').split('/')[0]?.trim();
    if (!first || first === '.' || first === '..') return null;
    roots.add(first);
    if (roots.size > 1) return null;
  }
  const [root] = roots;
  return root && root.length <= 255 ? root : null;
}

/** 仅在种子有独立顶层目录时补齐全集中文前缀，保留原发布名和所有子路径。 */
export function planSeasonDirectoryRename(
  torrent: Pick<QBittorrentQueueTorrent, 'savePath' | 'downloadPath' | 'contentPath'>,
  files: QBittorrentQueueFile[],
  media: Pick<RssMedia, 'name' | 'nameZh'>,
): SeasonDirectoryRenamePlan {
  const nameZh = sanitizeDirectorySegment(media.nameZh);
  if (!nameZh) return { status: 'skip', reason: '媒体没有可用的中文名' };
  const paths = files.map(file => file.name.replaceAll('\\', '/'));
  const root = paths[0]?.split('/')[0];
  if (!root || root === '.' || root === '..' || !paths.every(path => path.startsWith(root + '/'))) {
    return { status: 'skip', reason: '种子没有独立的单一顶层目录' };
  }

  const normalizePath = (path: string | undefined) => path?.replaceAll('\\', '/').replace(/\/+$/u, '');
  const content = normalizePath(torrent.contentPath);
  const singleFilePath = paths.length === 1 ? paths[0] : null;
  // 目录内仅包含 1 个文件时，qBittorrent 的 contentPath 会直接指向该文件完整路径而非父目录。
  const contentReady = Boolean(content && [torrent.savePath, torrent.downloadPath].some(path => {
    const base = normalizePath(path);
    return Boolean(base && (content === `${base}/${root}` || (singleFilePath && content === `${base}/${singleFilePath}`)));
  }));
  if (!contentReady) {
    return { status: 'wait' };
  }

  const comparable = (value: string) => value.normalize('NFKC').replace(/[\s._-]+/gu, '.').toLowerCase();
  const expected = comparable(nameZh);
  const current = comparable(root);
  const bracketed = /^\[([^\]]+)\]/u.exec(root.normalize('NFKC'));
  if (current === expected || current.startsWith(expected + '.') || bracketed && comparable(bracketed[1]) === expected) {
    return { status: 'aligned', root };
  }

  let release = root;
  if (!/^[a-z0-9]/iu.test(root)) {
    // 以入库的英文片名确认旧中文名与原发布名的分界，只替换能明确识别的前缀。
    const oldPrefix = /^(?:[\[［][^\]］]+[\]］][\s._-]*|[\p{Script=Han}][^a-z0-9]*[\s._-]+)(?=[a-z0-9])/iu.exec(root)?.[0];
    const nameEn = comparable(media.name ?? '');
    const suffix = oldPrefix ? root.slice(oldPrefix.length) : '';
    if (!oldPrefix || !/\p{Script=Han}/u.test(oldPrefix) || !nameEn || !comparable(suffix).startsWith(nameEn + '.')) {
      return { status: 'skip', reason: '无法明确区分目录的中文前缀与原发布名' };
    }
    release = suffix;
  }
  const newPath = `${nameZh}.${release}`;
  if (Buffer.byteLength(newPath, 'utf8') > 255 || /[\u0000-\u001f\u007f/:*?"<>|\\]/u.test(newPath)) {
    return { status: 'skip', reason: '目标目录名过长或含非法字符' };
  }
  return { status: 'rename', kind: 'folder', oldPath: root, newPath };
}

/** 基于 rss_media 实时生成分集统一保存目录名，格式为 {name_zh}.{name}.S{season}.{release_year}.Mixed。 */
export function episodeSaveDirectoryName(
  media: Pick<RssMedia, 'name' | 'nameZh' | 'releaseYear'> & { seasonNumber: string | number },
): string | null {
  const namePart = [sanitizeDirectorySegment(media.nameZh), sanitizeDirectorySegment(media.name)].filter(Boolean).join('.');
  if (!namePart) return null;
  const seasons = parseSeasonList(media.seasonNumber);
  const seasonPart = seasons.length === 1
    ? 'S' + String(seasons[0]).padStart(2, '0')
    : seasons.length > 1
      ? 'S' + String(seasons[0]).padStart(2, '0') + '-S' + String(seasons[seasons.length - 1]).padStart(2, '0')
      : '';
  const normalizedYear = normalizeReleaseYear(media.releaseYear);
  const yearPart = normalizedYear && !isMovieCollectionYear(normalizedYear) ? normalizedYear : '';
  const tailPart = [seasonPart, yearPart, 'Mixed'].filter(Boolean).join('.');
  const maxNameLength = maxEpisodeDirLength - tailPart.length - 1;
  if (maxNameLength <= 0) return null;
  const boundedName = namePart.length > maxNameLength
    ? namePart.slice(0, maxNameLength).replace(/\.+$/u, '')
    : namePart;
  if (!boundedName) return null;
  return boundedName + '.' + tailPart;
}

/** 核对种子文件清单及内容路径是否已落入目标分集目录，并给出目录或文件重命名计划。 */
export function planEpisodeDirectoryRename(
  torrent: Pick<QBittorrentQueueTorrent, 'savePath' | 'downloadPath' | 'contentPath'>,
  files: QBittorrentQueueFile[],
  targetDir: string,
): EpisodeDirectoryRenamePlan {
  const normalized = files.map(file => file.name.replace(/\\/gu, '/'));
  const prefix = targetDir + '/';
  const filesInTarget = files.length > 0 && normalized.every(name => name.startsWith(prefix));
  const rawContent = torrent.contentPath?.trim();
  let contentMatchesTarget = true;
  if (rawContent) {
    const content = rawContent.replace(/\\/gu, '/').replace(/\/+$/u, '');
    const bases = [torrent.savePath, torrent.downloadPath]
      .filter((value): value is string => Boolean(value?.trim()))
      .map(value => value.trim().replace(/\\/gu, '/').replace(/\/+$/u, ''));
    contentMatchesTarget = bases.length > 0
      ? bases.some(base => content === base + '/' + targetDir || content.startsWith(base + '/' + targetDir + '/'))
      : content.endsWith('/' + targetDir) || content.includes('/' + targetDir + '/');
  }
  if (filesInTarget) return contentMatchesTarget ? { status: 'aligned' } : { status: 'wait' };

  const roots = new Set(normalized.map(name => (name.includes('/') ? name.slice(0, name.indexOf('/')) : null)));
  if (roots.size === 1) {
    const [onlyRoot] = [...roots];
    if (onlyRoot && onlyRoot !== targetDir) {
      return { status: 'rename', kind: 'folder', oldPath: onlyRoot, newPath: targetDir };
    }
  }
  const entries = files
    .map((file, index) => ({ oldPath: file.name, normalized: normalized[index] }))
    .filter(entry => !entry.normalized.startsWith(prefix))
    .map(entry => ({ oldPath: entry.oldPath, newPath: prefix + entry.normalized.replace(/^\/+/u, '') }));
  return entries.length ? { status: 'rename', kind: 'files', entries } : { status: 'wait' };
}

const video = /\.(?:mkv|mp4|m4v|avi|mov|wmv|webm|mpg|mpeg|ts|m2ts|rmvb)$/i;
const extra = /(?:^|[\s./\\_-])(?:trailer|featurette|extras?|behind the scenes|sample)(?=$|[\s./\\_-])|预告|花絮|片花/iu;
const chineseDigits: Record<string, number> = { 零: 0, 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9 };

/** 解析简单中文数字季号（如 一、二、十、十二），无法确定时返回 null。 */
function parseChineseSeason(raw: string): number | null {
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

/** 从内到外检查父目录名中的单一季号标记，忽略类似 S01-S02 的跨季顶层目录。 */
function folderSeason(path: string): number | null {
  const parts = path.split(/[/\\]/u).filter(Boolean);
  for (let index = parts.length - 2; index >= 0; index--) {
    const segment = parts[index];
    if (/(?<![a-z0-9])(?:S|Season[\s._-]*)\d{1,3}\s*[-–—~～至]\s*(?:S|Season[\s._-]*)?\d{1,3}(?![a-z0-9])/iu.test(segment)) {
      continue;
    }
    const found = new Set<number>();
    for (const match of segment.matchAll(/(?<![a-z0-9])(?:S|Season[\s._-]*)(\d{1,3})(?![a-z0-9])/giu)) {
      found.add(Number(match[1]));
    }
    for (const match of segment.matchAll(/第\s*(\d{1,3}|[零一二三四五六七八九十两]+)\s*季/gu)) {
      const value = parseChineseSeason(match[1]);
      if (value !== null) found.add(value);
    }
    if (found.size === 1) return found.values().next().value!;
    if (found.size > 1) return null;
  }
  return null;
}

/** 从视频路径（文件名优先，缺失时向上读取父文件夹季号）提取所属季号与集号。 */
export function fileSeasonEpisodes(name: string, seasons: number[]): { season: number; episodes: string[] } | null {
  if (!seasons.length) return null;
  const base = name.split(/[/\\]/u).at(-1)!.replace(video, '');
  const explicitTokens = extractEnglishSeasonEpisodeTokens(base);
  if (explicitTokens === null) return null;

  let season: number | null = null;
  let fromFolder = false;
  if (explicitTokens.length) {
    const explicitSeasons = new Set(explicitTokens.map(token => token.season));
    if (explicitSeasons.size !== 1) return null;
    season = explicitSeasons.values().next().value!;
  } else {
    const inherited = folderSeason(name);
    if (inherited !== null) {
      season = inherited;
      fromFolder = true;
    } else if (seasons.length === 1) {
      season = seasons[0];
    }
  }
  if (season === null || !seasons.includes(season)) return null;

  const named = [
    ...explicitTokens.map(token => token.rawEpisodes),
    ...[...base.matchAll(/第\s*([\d\s,，、\-–—~～至]+)\s*[集期]/gu)].map(match => match[1]),
  ];
  if (!named.length) {
    const marker = /(?:^|[ ._-])EP?\s*(\d{1,4})(?![a-z0-9])|\[(\d{1,3})\]|\s-\s(\d{1,3})(?:v\d+)?(?=$|[ .[(])/i.exec(base);
    if (marker) named.push(marker[1] ?? marker[2] ?? marker[3]);
    else if (fromFolder) {
      const bare = /^\s*(\d{1,4})\s*$/u.exec(base);
      if (bare) named.push(bare[1]);
    }
  }
  const normalized = named.map(normalizeEpisodes);
  if (!normalized[0] || !normalized.every(value => value === normalized[0])) return null;
  return { season, episodes: normalized[0].split(',') };
}

/** 从视频文件名中提取单季可确定的集号，整季、拼接与跨季不能按猜测选择。 */
export function fileEpisodes(name: string, season: number | string): string[] {
  const seasons = parseSeasonList(season);
  if (seasons.length !== 1) return [];
  return fileSeasonEpisodes(name, seasons)?.episodes ?? [];
}

/** 排除非视频文件，按开关决定是否同时排除预告、花絮、片花和样片。 */
export function isMainTorrentVideo(name: string, excludeExtras = true): boolean {
  return video.test(name) && (!excludeExtras || !extra.test(name));
}

/** 按计划集号与实际文件的交集选正片；多季合集按分号与季号一一对应输出。 */
export function planTorrentFiles(
  files: QBittorrentQueueFile[], selection: Pick<RssMediaRecord, 'episodes' | 'type'> & { seasonNumber: string | number }, excludeExtras = true,
) {
  const seasons = parseSeasonList(selection.seasonNumber);
  if (!seasons.length) throw new Error('下载记录缺少有效季号');
  const isSeason = selection.type === 'season';
  const multiSeason = seasons.length > 1;
  if (multiSeason && !isSeason) throw new Error('多季合集只允许按整季全集方式选集');
  const expected = new Set(multiSeason ? [] : selection.episodes.split(',').filter(Boolean));
  if (!isSeason && !expected.size) throw new Error('下载记录没有可选集号');

  const bySeason = new Map<number, Map<string, number[]>>(seasons.map(season => [season, new Map()]));
  const seen = new Set<number>();

  for (const file of files) {
    if (seen.has(file.index)) throw new Error('qBittorrent 文件索引重复');
    seen.add(file.index);
    if (!isMainTorrentVideo(file.name, excludeExtras)) continue;
    const parsed = fileSeasonEpisodes(file.name, seasons);
    if (!parsed) continue;
    if (expected.size && parsed.episodes.some(episode => !expected.has(episode))) continue;
    const byEpisode = bySeason.get(parsed.season)!;
    for (const episode of parsed.episodes) {
      const indexes = byEpisode.get(episode) ?? [];
      indexes.push(file.index);
      byEpisode.set(episode, indexes);
    }
  }

  const selected = new Set<number>();
  const segments: string[] = [];
  for (const season of seasons) {
    const byEpisode = bySeason.get(season)!;
    const episodes = [...byEpisode.keys()].sort((a, b) => Number(a) - Number(b));
    if (!episodes.length || episodes.some(episode => byEpisode.get(episode)?.length !== 1)) {
      throw new Error('无法唯一核对目标集号的正片文件，任务保持停止');
    }
    for (const episode of episodes) selected.add(byEpisode.get(episode)![0]);
    segments.push(episodes.join(','));
  }

  return {
    enabled: [...selected],
    disabled: files.filter(file => !selected.has(file.index)).map(file => file.index),
    episodes: segments.join(';'),
  };
}

/** 回读后核对选中项均已启用，其余项均已禁用，且索引没有消失。 */
export function hasExpectedFilePriorities(files: QBittorrentQueueFile[], expected: number[]): boolean {
  const wanted = new Set(expected);
  const seen = new Set(files.map(file => file.index));
  return wanted.size > 0 && seen.size === files.length && expected.every(index => seen.has(index))
    && files.every(file => wanted.has(file.index) ? file.priority === 1 : file.priority === 0);
}
