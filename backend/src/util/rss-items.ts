type RssArticle = { id: string; title: string; date: string | null; link: string | null };
type RssFeed = { name: string; path: string; articles: RssArticle[] };
const FEED_UID = /^\{?[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\}?$/i;

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function webUrl(value: unknown): URL | null {
  if (typeof value !== 'string' || !/^https?:\/\//i.test(value) || /[\s\\]/u.test(value)) {
    return null;
  }

  const url = URL.parse(value);
  return url && !url.username && !url.password ? url : null;
}

function readArticles(articles: unknown): RssArticle[] {
  if (!Array.isArray(articles)) {
    return [];
  }

  return articles.flatMap((item: unknown, index) => {
    if (!isRecord(item) || typeof item.title !== 'string') {
      return [];
    }

    const timestamp = typeof item.date === 'string' ? Date.parse(item.date) : NaN;
    return [{
      id: 'article-' + index,
      title: item.title,
      date: Number.isFinite(timestamp) ? new Date(timestamp).toISOString() : null,
      link: webUrl(item.link)?.href ?? null,
    }];
  });
}

export function readRssFeeds(tree: Record<string, unknown>, parent = ''): RssFeed[] {
  return Object.entries(tree).flatMap(([name, node]) => {
    const path = parent ? parent + '\\' + name : name;
    if (typeof node === 'string') {
      return [{ name, path, articles: [] }];
    }
    if (!isRecord(node)) {
      return [];
    }
    // Recent qBittorrent versions include a UID even when articles are omitted.
    if (typeof node.url === 'string' &&
        (Array.isArray(node.articles) || (typeof node.uid === 'string' && FEED_UID.test(node.uid)))) {
      return [{ name, path, articles: readArticles(node.articles) }];
    }
    return readRssFeeds(node, path);
  });
}
