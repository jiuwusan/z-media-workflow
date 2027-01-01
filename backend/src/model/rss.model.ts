export const defaultRssMaxArticles = 100;
export const minRssMaxArticles = 10;
export const maxRssMaxArticles = 1000;
export const rssSyncCooldownMs = 60_000;

/** 对外返回的标准化订阅文章视图，兼容页面浏览与下载规则判定。 */
export interface RssArticle {
  id: string;
  title: string;
  date?: string;
  link?: string;
  author?: string;
  category?: string;
  comments?: string;
  description?: string;
  torrentURL?: string;
  isRead?: boolean;
}

/** 对外返回的自管订阅源及本地缓存文章列表视图。 */
export interface RssItem {
  id?: string;
  uid?: string;
  name: string;
  url: string;
  title?: string;
  enabled?: boolean;
  maxArticles?: number;
  lastBuildDate?: string;
  lastSyncedAt?: string | null;
  isLoading?: boolean;
  hasError?: boolean;
  lastError?: string | null;
  refreshInterval?: number;
  articles: RssArticle[];
}

/** 新增订阅源入参。 */
export interface CreateRssFeedInput {
  url: string;
  name?: string;
  maxArticles?: number;
  enabled?: boolean;
}

/** 编辑订阅源入参。 */
export interface UpdateRssFeedInput {
  name?: string;
  url?: string;
  maxArticles?: number;
  enabled?: boolean;
}

/** 单个订阅源同步执行结果摘要。 */
export interface RssSyncItemResult {
  feedId: string;
  name: string;
  status: 'synced' | 'skipped_cooldown' | 'failed';
  articleCount: number;
  lastSyncedAt: string | null;
  message: string | null;
}

/** 批量或单源显式同步汇总结果。 */
export interface RssSyncSummary {
  total: number;
  synced: number;
  skippedCooldown: number;
  failed: number;
  items: RssSyncItemResult[];
}
