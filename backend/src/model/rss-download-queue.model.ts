/** 添加与清理共用的数据库锁，避免同时修改 qBittorrent 任务。 */
export const rssDownloadQueueLock = ':rss-download-queue';

/** Redis 中用于续办添加请求的阶段。 */
export type RssQueuePhase = 'ready' | 'awaiting_add' | 'files' | 'starting';

/** qBittorrent 中可用于确认当前下载任务与展示实时进度的字段。 */
export interface QBittorrentQueueTorrent {
  hash: string;
  name?: string;
  state: string;
  category: string;
  tags: string[];
  progress: number | null;
  /** 已选文件的总大小（字节）。 */
  size?: number;
  /** 已选文件的剩余待下载字节数。 */
  amountLeft?: number;
  /** 实时下载速度（字节/秒）。 */
  dlSpeed?: number;
  /** 预计剩余时间（秒）；qBittorrent 无穷大哨兵值或无效值规范为 null。 */
  eta?: number | null;
  contentPath?: string;
  savePath?: string;
  downloadPath?: string;
  /** 是否开启自动 Torrent 管理（Auto TMM）。 */
  autoTmm?: boolean;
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
