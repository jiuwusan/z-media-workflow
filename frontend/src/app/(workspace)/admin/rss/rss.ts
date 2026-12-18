import { ApiCode, requestApi } from '../../../api-response';

export type RssArticle = { id: string; title: string; date?: string; description?: string; isRead?: boolean };
export type RssFeed = { name: string; url: string; articles: RssArticle[] };

export type RssWrite =
  | { method: 'POST'; path: '/feeds'; body: { url: string } }
  | { method: 'DELETE'; path: '/feeds'; body: { name: string } }
  | { method: 'PATCH'; path: '/feeds/url'; body: { name: string; url: string } }
  | { method: 'PATCH'; path: '/articles/read'; body: { name: string; articleId?: string } };

/** 按发布时间倒序排列当前订阅的文章，缺失日期排在末尾。 */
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

/** 通过同源 API 提交写入，沿用会话失效跳转。 */
export async function writeRss({ path, method, body }: RssWrite) {
  const response = await requestApi(`/api/rss${path}`, {
    method,
    headers: { 'Content-Type': 'application/json', 'X-Media-Workflow-Request': '1' },
    body: JSON.stringify(body),
  }).catch(() => { throw new Error('暂时无法完成操作，请重试'); });
  if (response && response.code !== ApiCode.Success) throw new Error(response.message);
  return Boolean(response);
}
