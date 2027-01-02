export const mediaRecognitionConfigName = 'media.recognition';
export const defaultRefreshWaitSeconds = 30;
export const defaultScheduledCheckEnabled = false;
export const defaultScheduledCheckIntervalMinutes = 60;
export const minScheduledCheckIntervalMinutes = 5;
export const maxScheduledCheckIntervalMinutes = 1440;

/** 媒体识别模块配置，支持定向刷新等待时间与后台定时检查策略。 */
export interface MediaRecognitionSettings {
  refreshWaitSeconds: number;
  scheduledCheckEnabled: boolean;
  scheduledCheckIntervalMinutes: number;
}

export type MediaKind = 'movie' | 'series';
export const recognitionStatuses = ['pending', 'processing', 'confirming', 'retry', 'recognized', 'removed'] as const;
export type RecognitionStatus = typeof recognitionStatuses[number];
export type RecognitionMatchMethod = 'exact' | 'title' | 'ai' | 'nameOnly' | 'yearOnly' | 'manual' | 'rss_desc' | 'av_code';

/** RSS 简介兜底回写的海报与关联元数据状态。 */
export interface MediaRecognitionFallbackMetadata {
  posterUrl: string | null;
  posterStatus: 'uploaded' | 'failed' | 'none';
  posterError: string | null;
  rssMediaId: string | null;
}

/** 媒体识别记录的通用 JSON 扩展容器，按功能子键扩展附加信息。 */
export interface MediaRecognitionExtra {
  metadata?: MediaRecognitionFallbackMetadata;
}

export type RecognitionLibrary = {
  id: string;
  name: string;
  title?: string | null;
  mediaType: MediaKind;
  locations: string[];
};
export type JellyfinMedia = { id: string; addedAt: string; path: string | null };
export type MediaTimeBoundary = { addedAt: string; itemIds: string[] };

/** 暂存已登记但尚未完成整轮确认的分页位置。 */
export type RecognitionProgress = {
  boundary: MediaTimeBoundary | null;
  scan?: { head: JellyfinMedia; newest: MediaTimeBoundary; tail: JellyfinMedia; offset: number };
};

export type RecognitionCheck = {
  id: string;
  libraryId: string;
  trigger: 'manual' | 'completed' | 'scheduled';
  status: 'waiting' | 'checking' | 'completed' | 'failed';
  registered: number;
  recognized: number;
  retry: number;
  removed: number;
  repairedEpisodes?: number;
  startedAt: string;
  finishedAt: string | null;
  message: string | null;
  torrentHash?: string;
  checkAfter?: string;
};

/** 单剧手动纠正集号的统计结果。 */
export type EpisodeNumberRepairResult = {
  jellyfinItemId: string;
  checked: number;
  repaired: number;
  skipped: number;
  failed: number;
};

/** 媒体识别单条记录联动删除的统计结果。 */
export type DeleteRecognitionRecordResult = {
  jellyfinItemId: string;
  deletedJellyfin: boolean;
  deletedTorrents: number;
  deletedDownloadRecords: number;
  note: string | null;
};

/** 通过种子哈希调度的定向刷新及媒体检查。 */
export type MediaCompletionJob = {
  id: string;
  torrentHash: string;
  receivedAt: number;
  attempts: number;
  subject?: string;
  libraryId?: string;
  savePath?: string;
  contentPath?: string;
  checkAfter?: number;
};
