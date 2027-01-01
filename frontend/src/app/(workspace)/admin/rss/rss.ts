import { ApiCode, requestApi } from '../../../api-response';

export type RssArticle = {
  id: string;
  title: string;
  link?: string;
  torrentURL?: string;
  category?: string;
  author?: string;
  comments?: string;
  date?: string;
  description?: string;
  isRead?: boolean;
};

export type RssFeed = {
  id: string;
  uid: string;
  name: string;
  url: string;
  title?: string;
  enabled: boolean;
  maxArticles: number;
  lastBuildDate?: string;
  lastSyncedAt?: string | null;
  hasError?: boolean;
  lastError?: string | null;
  articles: RssArticle[];
};

export type RssSyncItemResult = {
  feedId: string;
  name: string;
  status: 'synced' | 'skipped_cooldown' | 'failed';
  articleCount: number;
  message: string | null;
};

export type RssSyncSummary = {
  total: number;
  synced: number;
  skippedCooldown: number;
  failed: number;
  items: RssSyncItemResult[];
};

export type RssWrite =
  | { method: 'POST'; path: '/feeds'; body: { url: string; name?: string; maxArticles?: number; enabled?: boolean } }
  | { method: 'PATCH'; path: `/feeds/${string}`; body: { name?: string; url?: string; maxArticles?: number; enabled?: boolean } }
  | { method: 'DELETE'; path: `/feeds/${string}`; body?: Record<string, never> }
  | { method: 'PATCH'; path: '/articles/read'; body: { feedId: string; articleId?: string } };

const sensitiveParams = new Set(['passkey', 'sign', 'uid', 'token', 'key', 'apikey', 'api_key', 'secret', 'auth', 'pwd', 'password']);

/** 统计单个订阅源当前的未读文章篇数。 */
export function countUnreadArticles(feed: Pick<RssFeed, 'articles'> | undefined): number {
  if (!feed) return 0;
  return feed.articles.reduce((sum, item) => sum + (item.isRead === true ? 0 : 1), 0);
}

/** 按发布时间倒序排列当前订阅的文章，缺失或无效日期排在末尾。 */
export function listArticles(feed: RssFeed | undefined) {
  if (!feed) return [];
  return feed.articles.map(article => ({
    article,
    source: feed.name,
    timestamp: typeof article.date === 'string' ? Date.parse(article.date) : NaN,
  })).sort((first, second) => (
    (Number.isFinite(second.timestamp) ? second.timestamp : -Infinity)
    - (Number.isFinite(first.timestamp) ? first.timestamp : -Infinity)
  ));
}

/** 在列表只读展示中掩码订阅链接中的敏感查询参数值，避免密钥明文外露。 */
export function maskFeedUrlForDisplay(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl);
    if (!parsed.search) return rawUrl;
    const maskedPairs: string[] = [];
    for (const [key, val] of parsed.searchParams.entries()) {
      if (sensitiveParams.has(key.toLowerCase())) {
        maskedPairs.push(`${encodeURIComponent(key)}=***`);
      } else {
        maskedPairs.push(`${encodeURIComponent(key)}=${encodeURIComponent(val)}`);
      }
    }
    return `${parsed.origin}${parsed.pathname}?${maskedPairs.join('&')}`;
  } catch {
    return rawUrl.split('?')[0] || rawUrl;
  }
}

/** 格式化侧边栏订阅源的相对同步时间。 */
export function formatRelativeSyncTime(lastSyncedAt?: string | null, nowMs = Date.now()): string {
  if (!lastSyncedAt) return '尚未同步';
  const syncedMs = Date.parse(lastSyncedAt);
  if (!Number.isFinite(syncedMs)) return '尚未同步';
  const diffSec = Math.max(0, Math.floor((nowMs - syncedMs) / 1000));
  if (diffSec < 60) return '刚刚同步';
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin} 分钟前同步`;
  const diffHour = Math.floor(diffMin / 60);
  if (diffHour < 24) return `${diffHour} 小时前同步`;
  const diffDay = Math.floor(diffHour / 24);
  return `${diffDay} 天前同步`;
}

/** 通过同源 API 提交订阅维护或已读写入，沿用会话失效跳转。 */
export async function writeRss({ path, method, body }: RssWrite) {
  const headers: Record<string, string> = { 'X-Media-Workflow-Request': '1' };
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  const response = await requestApi(`/api/rss${path}`, {
    method,
    headers,
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  }).catch(() => { throw new Error('暂时无法完成操作，请重试'); });
  if (response && response.code !== ApiCode.Success) throw new Error(response.message);
  return Boolean(response);
}

/** 显式触发单源或全部启用订阅源的上游 XML 同步（遵守后端 60 秒冷却）。 */
export async function syncRssFeeds(feedId?: string): Promise<RssSyncSummary | undefined> {
  const response = await requestApi<RssSyncSummary>('/api/rss/sync', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Media-Workflow-Request': '1' },
    body: JSON.stringify(feedId ? { feedId } : {}),
  }).catch(() => { throw new Error('暂时无法连接同步服务，请重试'); });
  if (response && response.code !== ApiCode.Success) throw new Error(response.message);
  return response?.data;
}
