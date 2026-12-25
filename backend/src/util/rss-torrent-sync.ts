import type { QBittorrentQueueFile, QBittorrentQueueTorrent } from '../model/rss-download-queue.model';
import type { RssDownloadType } from '../model/rss-media-record.entity';
import { fileSeasonEpisodes, isMainTorrentVideo } from './rss-download-files';
import { parseSeasonList } from './rss-media-title';

/** 确认新增事件中的分类唯一对应分集、全集或电影。 */
export function manualDownloadType(
  category: string,
  episode: string | null,
  season: string | null,
  movie: string | null = null,
): RssDownloadType | undefined {
  if (!category) return undefined;
  const matches: RssDownloadType[] = [];
  if (category === episode) matches.push('episode');
  if (category === season) matches.push('season');
  if (category === movie) matches.push('movie');
  return matches.length === 1 ? matches[0] : undefined;
}

/** 用已启用的文件索引生成手动电影下载记录（默认全下载，不做集号过滤）。 */
export function manualMovieSelection(files: QBittorrentQueueFile[]) {
  const selected = files.filter(file => file.priority > 0);
  if (!selected.length || new Set(selected.map(file => file.index)).size !== selected.length) return;
  return {
    torrentFiles: selected.map(file => file.index),
    episodes: '',
  };
}

/** 用已启用的正片生成手动下载记录；多季合集按分号分段记录各季集号。 */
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

/** 依据上游任务和已确认的文件索引推导可持久化状态；电影以启用文件全部完成或整体进度 100% 为准。 */
export function observedTorrentStatus(
  torrent: QBittorrentQueueTorrent,
  files: QBittorrentQueueFile[],
  wanted: number[],
  isMovie = false,
) {
  if (isMovie) {
    const enabled = files.filter(file => file.priority > 0);
    if (torrent.progress === 1 && (!files.length || (enabled.length > 0 && enabled.every(file => file.progress === 1)))) {
      return 'completed' as const;
    }
  } else if (wanted.length && wanted.every(index => files.some(file => file.index === index && file.priority > 0 && file.progress === 1))) {
    return 'completed' as const;
  }
  if (['downloading', 'forcedDL'].includes(torrent.state)) return 'downloading' as const;
}
