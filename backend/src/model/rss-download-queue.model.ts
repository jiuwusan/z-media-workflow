/** 添加与清理共用的数据库锁，避免同时修改 qBittorrent 任务。 */
export const rssDownloadQueueLock = ':rss-download-queue';

/** Redis 中用于续办添加请求的阶段。 */
export type RssQueuePhase = 'ready' | 'awaiting_add' | 'files' | 'starting';

/** qBittorrent 中可用于确认当前下载任务的字段。 */
export interface QBittorrentQueueTorrent {
  hash: string;
  name?: string;
  state: string;
  category: string;
  tags: string[];
  progress: number | null;
  contentPath?: string;
  savePath?: string;
  downloadPath?: string;
}

/** qBittorrent 文件索引和实际优先级。 */
export interface QBittorrentQueueFile {
  index: number;
  name: string;
  priority: number;
  progress?: number;
}

/** 整季核对和单条旧任务清理的可恢复状态。 */
export type RssReplacementState =
  | { kind: 'season'; status: 'waiting' | 'review' | 'verified'; reason: string; updatedAt: string }
  | { kind: 'episode'; seasonId: string; status: 'waiting' | 'retained' | 'deleting' | 'removed' | 'failed'; reason: string;
      updatedAt: string; submitted?: boolean };
