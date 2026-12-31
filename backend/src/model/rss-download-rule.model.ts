import type { RssVarietyMode } from './rss-download-preferences.model';
import type { TechnicalCategory } from './rss-media.model';

/** Jellyfin 媒体库归一化类型：电影库或剧集库（与 JellyfinClient.libraries() 一致）。 */
export type RssRuleLibraryType = 'movie' | 'series';

/** 下载规则可选的四种 RSS 资源类型。 */
export type RssRuleResourceType = 'series' | 'variety' | 'movie' | 'av';

/** 规则显式绑定的 RSS 根目录订阅源引用。 */
export interface RssRuleFeedRef {
  uid: string;
  name: string;
}

/** 单条规则按五类技术参数勾选的选项值映射。 */
export type RssRuleSelectedOptions = Partial<Record<TechnicalCategory, string[]>>;

/** 新建或更新单条 RSS 下载规则的请求结构。 */
export interface RssDownloadRuleInput {
  name: string;
  enabled: boolean;
  jellyfinLibraryId: string;
  jellyfinLibraryName?: string;
  resourceTypes: RssRuleResourceType[];
  feeds: RssRuleFeedRef[];
  qbCategory: string;
  selectedOptions: RssRuleSelectedOptions;
  requiredKeywords: string[];
  blockedWords: string[];
  minReleaseYear: number | null;
  varietyMode: RssVarietyMode;
  retentionDays: number;
}

/** 管理后台读取的单条 RSS 下载规则视图。 */
export interface RssDownloadRuleItem {
  id: string;
  name: string;
  enabled: boolean;
  sortOrder: number;
  jellyfinLibraryId: string;
  jellyfinLibraryName: string;
  jellyfinLibraryType: RssRuleLibraryType;
  resourceTypes: RssRuleResourceType[];
  feeds: RssRuleFeedRef[];
  qbCategory: string;
  selectedOptions: RssRuleSelectedOptions;
  requiredKeywords: string[];
  blockedWords: string[];
  minReleaseYear: number | null;
  varietyMode: RssVarietyMode;
  retentionDays: number;
  createdAt: string;
  updatedAt: string;
}
