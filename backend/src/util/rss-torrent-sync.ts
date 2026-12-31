import type { QBittorrentQueueFile, QBittorrentQueueTorrent } from '../model/rss-download-queue.model';
import type { RssDownloadRule } from '../model/rss-download-rule.entity';
import type { RssTitleAnalysis } from '../model/rss-media.model';
import { fileSeasonEpisodes, isMainTorrentVideo } from './rss-download-files';
import { parseSeasonList } from './rss-media-title';

export type ManualRuleFamily = 'tvshows' | 'movie' | 'av';
export type ManualRuleCandidate = Pick<
  RssDownloadRule,
  | 'id'
  | 'name'
  | 'enabled'
  | 'sortOrder'
  | 'qbCategory'
  | 'jellyfinLibraryId'
  | 'jellyfinLibraryName'
  | 'jellyfinLibraryType'
  | 'resourceTypes'
>;

export type ManualCategoryResolution =
  | { status: 'ignore' }
  | { status: 'conflict'; reason: string }
  | { status: 'matched'; family: ManualRuleFamily; rule: ManualRuleCandidate };

/** 推导单条规则对应的手动种子导入资源大类。 */
function ruleFamily(rule: ManualRuleCandidate): ManualRuleFamily {
  if (rule.jellyfinLibraryType === 'series') return 'tvshows';
  return rule.resourceTypes.includes('av') ? 'av' : 'movie';
}

/** 按新增瞬间的单一 qb_category 解析归属规则；允许多条同库同类规则共用同一分类，跨库或类型冲突时提示复查。 */
export function resolveManualCategoryRule(category: string, rules: ManualRuleCandidate[]): ManualCategoryResolution {
  const trimmed = category.trim();
  if (!trimmed) return { status: 'ignore' };
  const byCategory = rules
    .filter(rule => rule.qbCategory === trimmed)
    .sort((a, b) => a.sortOrder - b.sortOrder);
  if (!byCategory.length) return { status: 'ignore' };

  const enabled = byCategory.filter(rule => rule.enabled);
  const candidates = enabled.length ? enabled : byCategory;
  const libraries = new Set(candidates.map(rule => rule.jellyfinLibraryId));
  const families = new Set(candidates.map(ruleFamily));
  if (libraries.size > 1 || families.size > 1) {
    return {
      status: 'conflict',
      reason: `分类「${trimmed}」关联了不同媒体库或冲突资源类型的多条规则，请先消除分类冲突`,
    };
  }
  return {
    status: 'matched',
    family: ruleFamily(candidates[0]),
    rule: candidates[0],
  };
}

/** 在单一剧集库分类下自动区分全集（season）与分集（episode）；部分选集时强制按 episode 导入以防误删已有分集。 */
export function inferManualTvRecordType(
  files: QBittorrentQueueFile[],
  analysis: Pick<RssTitleAnalysis, 'episodes' | 'isSeasonPackCandidate' | 'seasonNumber'>,
  excludeExtras = true,
): 'season' | 'episode' {
  const allMainVideos = files.filter(file => isMainTorrentVideo(file.name, excludeExtras));
  const enabledMainVideos = allMainVideos.filter(file => file.priority > 0);
  // 若用户在 qBittorrent 中跳过了部分正片（例如用整季种子补下缺集），强制按分集处理，防止误标完结并误删已有 .Mixed 分集。
  if (enabledMainVideos.length > 0 && enabledMainVideos.length < allMainVideos.length) {
    return 'episode';
  }
  if (analysis.isSeasonPackCandidate || Boolean(analysis.seasonNumber?.includes(','))) {
    return 'season';
  }
  if (analysis.episodes && analysis.episodes.trim() !== '') {
    return 'episode';
  }
  return enabledMainVideos.length >= 2 ? 'season' : 'episode';
}

/** 用已启用的文件索引生成手动电影或成人(AV)下载记录（默认全文件下载，不做集号过滤）。 */
export function manualMovieSelection(files: QBittorrentQueueFile[]) {
  const selected = files.filter(file => file.priority > 0);
  if (!selected.length || new Set(selected.map(file => file.index)).size !== selected.length) return;
  return {
    torrentFiles: selected.map(file => file.index),
    episodes: '',
  };
}

/** 用已启用的正片生成手动剧集/综艺下载记录；多季合集按分号分段记录各季集号。 */
export function manualTorrentSelection(files: QBittorrentQueueFile[], seasonNumber: string | number, excludeExtras = true) {
  const seasons = parseSeasonList(seasonNumber);
  if (!seasons.length) return;
  const selected = files.filter(file => file.priority > 0 && isMainTorrentVideo(file.name, excludeExtras));
  if (!selected.length || new Set(selected.map(file => file.index)).size !== selected.length) return;
  const bySeason = new Map<number, Set<string>>(seasons.map(season => [season, new Set()]));
  for (const file of selected) {
    const parsed = fileSeasonEpisodes(file.name, seasons);
    if (!parsed) return;
    const bucket = bySeason.get(parsed.season)!;
    for (const episode of parsed.episodes) bucket.add(episode);
  }
  const segments: string[] = [];
  for (const season of seasons) {
    const episodes = [...bySeason.get(season)!].sort((a, b) => Number(a) - Number(b));
    if (!episodes.length) return;
    segments.push(episodes.join(','));
  }
  return {
    torrentFiles: selected.map(file => file.index),
    episodes: segments.join(';'),
  };
}

/** 依据上游任务和已确认的文件索引推导可持久化状态；电影与成人(AV)以启用文件全部完成或整体进度 100% 为准。 */
export function observedTorrentStatus(
  torrent: QBittorrentQueueTorrent,
  files: QBittorrentQueueFile[],
  wanted: number[],
  isFullDownload = false,
) {
  if (isFullDownload) {
    const enabled = files.filter(file => file.priority > 0);
    if (torrent.progress === 1 && (!files.length || (enabled.length > 0 && enabled.every(file => file.progress === 1)))) {
      return 'completed' as const;
    }
  } else if (wanted.length && wanted.every(index => files.some(file => file.index === index && file.priority > 0 && file.progress === 1))) {
    return 'completed' as const;
  }
  if (['downloading', 'forcedDL'].includes(torrent.state)) return 'downloading' as const;
}
