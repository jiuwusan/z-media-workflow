export const mediaRecognitionConfigName = 'media.recognition';
export const defaultRefreshWaitSeconds = 30;

export type MediaKind = 'movie' | 'series';
export const recognitionStatuses = ['pending', 'processing', 'confirming', 'retry', 'recognized', 'removed'] as const;
export type RecognitionStatus = typeof recognitionStatuses[number];
export type RecognitionLibrary = { id: string; name: string; mediaType: MediaKind; locations: string[] };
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
  trigger: 'manual' | 'completed';
  status: 'waiting' | 'checking' | 'completed' | 'failed';
  registered: number;
  recognized: number;
  retry: number;
  removed: number;
  startedAt: string;
  finishedAt: string | null;
  message: string | null;
  torrentHash?: string;
  checkAfter?: string;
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
