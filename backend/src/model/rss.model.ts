/** qBittorrent 原始文章的已知字段，来源未提供的字段可省略。 */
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

/** 根目录订阅，name 来自 qBittorrent 响应的顶层键，其余是订阅原始字段。 */
export interface RssItem {
  name: string;
  uid?: string;
  url: string;
  title?: string;
  lastBuildDate?: string;
  isLoading?: boolean;
  hasError?: boolean;
  refreshInterval?: number;
  articles: RssArticle[];
}
