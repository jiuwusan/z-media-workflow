import type { RssMediaType } from './rss-media.entity';

/** AI 识别及本地匹配都使用的五类技术参数。 */
export const technicalCategories = ['resolution', 'videoCodec', 'audioCodec', 'releaseGroup', 'dynamicRange'] as const;
export type TechnicalCategory = typeof technicalCategories[number];
export type MediaOptionCategory = TechnicalCategory | 'blockedWord';

/** 公共字典用于识别标题及后续下载筛选的选项。 */
export interface TechnicalOption {
  category: MediaOptionCategory;
  value: string;
  displayName: string;
  aliases: string[];
  priority: number;
  enabled: boolean;
}

/** 供本地快速识别复用的作品信息（剧集按季、电影按部）。 */
export interface KnownRssMedia {
  type?: RssMediaType;
  name: string | null;
  nameZh: string | null;
  releaseYear: string | null;
  seasonNumber: string;
}

/** 单篇文章从标题获得的识别结果。 */
export interface RssTitleAnalysis {
  mediaType?: RssMediaType | null;
  name: string | null;
  nameZh: string | null;
  seasonNumber: string | null;
  releaseYear: string | null;
  episodes: string;
  resolution: string | null;
  audioCodec: string | null;
  videoCodec: string | null;
  releaseGroup: string | null;
  dynamicRanges: string[];
  isSeasonPackCandidate: boolean;
  parseStatus: 'parsed' | 'needs_review';
  parseError: string | null;
}

export const rssDownloadConfigName = 'rss.download';
export const defaultScanIntervalMinutes = 15;
