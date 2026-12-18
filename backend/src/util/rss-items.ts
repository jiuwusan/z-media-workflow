import type { RssArticle, RssItem } from '../model/rss.model';

/** 判断上游值是否为 JSON 对象。 */
export function isJsonObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** 校验文章的基础字段，原样保留上游对象。 */
function readArticle(value: unknown): RssArticle {
  if (!isJsonObject(value) || typeof value.id !== 'string' || !value.id || typeof value.title !== 'string') {
    throw new TypeError('Invalid qBittorrent RSS article');
  }

  return { ...value, id: value.id, title: value.title };
}

/** 从 qBittorrent 返回对象中提取根目录订阅，保留订阅和文章原值。 */
export function readRssItems(payload: unknown): RssItem[] {
  if (!isJsonObject(payload)) throw new TypeError('Invalid qBittorrent RSS payload');

  const items: RssItem[] = [];
  for (const [name, value] of Object.entries(payload)) {
    if (!isJsonObject(value)) throw new TypeError('Invalid qBittorrent RSS item');
    // RSS 文件夹的值是子项对象，根目录列表跳过这些对象。
    if (typeof value.url !== 'string' && !Array.isArray(value.articles)) continue;
    if (typeof value.url !== 'string' || !Array.isArray(value.articles)) {
      throw new TypeError('Invalid qBittorrent RSS feed');
    }
    items.push({ ...value, name, url: value.url, articles: value.articles.map(readArticle) });
  }
  return items;
}
