import type { RssArticle } from './rss.model';
import type { RssTitleAnalysis, TechnicalCategory } from './rss-media.model';

/** 新发现综艺的处理策略：收录待追更、自动下载或直接忽略。 */
export type RssVarietyMode = 'candidate' | 'auto' | 'ignore';

/** 保存全局总开关、投递节流与兜底保留参数；分类、年份与技术参数筛选均已下沉至多规则表。 */
export interface RssDownloadSettings {
  enabled: boolean;
  scanIntervalMinutes: number;
  queueAddIntervalSeconds: number;
  syncFallbackEnabled?: boolean;
  excludeExtraVideos?: boolean;
  retentionCleanupEnabled?: boolean;
  retentionDays?: number;
  retentionCheckTime?: string;
  revision?: string;
}

/** 全局配置与技术参数字典优先级保存输入。 */
export interface RssDownloadPreferences {
  settings: RssDownloadSettings;
  blockedWords?: string[];
  priorities: Array<{ category: TechnicalCategory; value: string; priority: number }>;
}

/** qBittorrent 文章及其标题解析结果。 */
export interface RssDownloadCandidate {
  feed: { uid: string; name: string };
  article: RssArticle;
  analysis: RssTitleAnalysis | null;
}

/** 单条命中规则的精简快照，用于同作品媒体库亲和续追重选与入库固化。 */
export interface RssMatchedRuleSnapshot {
  ruleId: string;
  ruleName: string;
  ruleSortOrder: number;
  jellyfinLibraryId: string;
  jellyfinLibraryName: string;
  qbCategory: string;
  varietyMode: RssVarietyMode;
}

/** 预览和后台扫描共用的判定结果。 */
export interface RssDownloadDecision extends RssDownloadCandidate {
  status: 'matched' | 'candidate' | 'filtered' | 'blocked' | 'needs_review' | 'duplicate' | 'category_unavailable' | 'deferred' | 'analysis_error';
  reason: string;
  category?: string;
  ruleId?: string;
  ruleName?: string;
  ruleSortOrder?: number;
  jellyfinLibraryId?: string;
  jellyfinLibraryName?: string;
  varietyMode?: RssVarietyMode;
  matchedRules?: RssMatchedRuleSnapshot[];
  priority?: number[];
  episodes?: string;
}
