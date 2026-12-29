import type { RssArticle } from './rss.model';
import type { RssTitleAnalysis, TechnicalCategory } from './rss-media.model';

/** 新发现综艺的处理策略：收录待追更、自动下载或直接忽略。 */
export type RssVarietyMode = 'candidate' | 'auto' | 'ignore';

/** 保存全局开关、分类和调度间隔。筛选值与屏蔽词保存在技术字典。 */
export interface RssDownloadSettings {
  enabled: boolean;
  scanIntervalMinutes: number;
  queueAddIntervalSeconds: number;
  syncFallbackEnabled?: boolean;
  excludeExtraVideos?: boolean;
  minReleaseYear?: number | null;
  minReleaseYearApplyToMovies?: boolean;
  varietyMode?: RssVarietyMode;
  retentionCleanupEnabled?: boolean;
  retentionDays?: number;
  retentionCheckTime?: string;
  episodeCategory: string | null;
  seasonCategory: string | null;
  movieCategory?: string | null;
  revision?: string;
}

/** 设置写入与只读预览使用的偏好输入。 */
export interface RssDownloadPreferences {
  settings: RssDownloadSettings;
  selected: Partial<Record<TechnicalCategory, string[]>>;
  blockedWords: string[];
  priorities: Array<{ category: TechnicalCategory; value: string; priority: number }>;
}

/** qBittorrent 文章及其标题解析结果。 */
export interface RssDownloadCandidate {
  feed: { uid: string; name: string };
  article: RssArticle;
  analysis: RssTitleAnalysis | null;
}

/** 预览和后台扫描共用的判定结果。 */
export interface RssDownloadDecision extends RssDownloadCandidate {
  status: 'matched' | 'candidate' | 'filtered' | 'blocked' | 'needs_review' | 'duplicate' | 'category_unavailable' | 'deferred' | 'analysis_error';
  reason: string;
  category?: string;
  priority?: number[];
  episodes?: string;
}
