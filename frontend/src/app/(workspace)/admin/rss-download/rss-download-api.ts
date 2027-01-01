import { ApiCode, requestApi } from '../../../api-response';

export const downloadSpecs = [
  ['resolution', '分辨率'], ['videoCodec', '视频编码'], ['audioCodec', '音频编码'], ['releaseGroup', '压制组'], ['dynamicRange', '动态范围'],
] as const;
export type SpecCategory = typeof downloadSpecs[number][0];

export type MediaLifecycleStatus = 'active' | 'keep_forever' | 'cleaned' | 'blocked' | 'candidate';
export type RssMediaType = 'series' | 'variety' | 'movie' | 'av';
export type RssVarietyMode = 'candidate' | 'auto' | 'ignore';
export type RssDownloadRecordType = 'episode' | 'season' | 'movie' | 'av';
export type RssRuleLibraryType = 'movie' | 'series';

export type RssRuleFeedRef = {
  uid: string;
  name: string;
  enabled?: boolean;
};

export type DownloadLibraryOption = {
  id: string;
  name: string;
  mediaType: RssRuleLibraryType;
};

export type DownloadSources = {
  feeds: RssRuleFeedRef[];
  categories: string[];
  libraries: DownloadLibraryOption[];
  rssError?: string | null;
  qbittorrentError: string | null;
  jellyfinError: string | null;
};

export type DownloadRuleItem = {
  id: string;
  name: string;
  enabled: boolean;
  sortOrder: number;
  jellyfinLibraryId: string;
  jellyfinLibraryName: string;
  jellyfinLibraryType: RssRuleLibraryType;
  resourceTypes: RssMediaType[];
  feeds: RssRuleFeedRef[];
  qbCategory: string;
  selectedOptions: Partial<Record<SpecCategory, string[]>>;
  requiredKeywords: string[];
  blockedWords: string[];
  minReleaseYear: number | null;
  varietyMode: RssVarietyMode;
  retentionDays: number;
  createdAt: string;
  updatedAt: string;
};

export type DownloadRuleInput = {
  name: string;
  enabled: boolean;
  jellyfinLibraryId: string;
  jellyfinLibraryName?: string;
  resourceTypes: RssMediaType[];
  feeds: RssRuleFeedRef[];
  qbCategory: string;
  selectedOptions: Partial<Record<SpecCategory, string[]>>;
  requiredKeywords: string[];
  blockedWords: string[];
  minReleaseYear: number | null;
  varietyMode: RssVarietyMode;
  retentionDays: number;
};

export type DownloadConfigForm = {
  blockedWords: string;
  scanIntervalMinutes: number;
  queueAddIntervalSeconds: number;
  syncFallbackEnabled?: boolean;
  excludeExtraVideos?: boolean;
  retentionCleanupEnabled?: boolean;
  retentionDays?: number;
  retentionCheckTime?: string;
};

export type DownloadConfigFormValues = Omit<DownloadConfigForm, 'blockedWords'> & {
  blockedWords: string[];
};

export type DownloadOption = { category: SpecCategory; value: string; displayName: string; enabled: boolean };

export type DownloadPreferences = DownloadConfigForm & {
  enabled: boolean;
  options: DownloadOption[];
};

export type DownloadPreferenceInput = {
  enabled: boolean;
  scanIntervalMinutes?: number;
  queueAddIntervalSeconds?: number;
  syncFallbackEnabled?: boolean;
  excludeExtraVideos?: boolean;
  retentionCleanupEnabled?: boolean;
  retentionDays?: number;
  retentionCheckTime?: string;
  blockedWords?: string | string[];
};

export type DownloadNotificationHook = {
  enabled: boolean;
  owner: 'unset' | 'managed' | 'external';
  callbackUrl: string | null;
  command: string;
};

export type DownloadNotifications = {
  qbittorrent: { added: DownloadNotificationHook; completed: DownloadNotificationHook } | null;
  host: { ip: string | null; callbackUrl: string | null; reason: string | null };
  readError: string | null;
  revision: string | null;
  autoConfigure: boolean;
  manualOrigin: string | null;
  tokenConfigured: boolean;
  lastReceivedAt: Record<'added' | 'completed', string | null>;
  addressWarning?: string | null;
};

export type SaveDownloadNotifications = {
  autoConfigure: boolean;
  manualOrigin?: string;
  addedEnabled?: boolean;
  completedEnabled?: boolean;
  expectedRevision?: string;
  replaceExternal?: boolean;
};

/** 保留业务码和冲突详情，供通知页确认后重试。 */
export class DownloadRequestError extends Error {
  constructor(message: string, readonly code: number, readonly data: unknown) {
    super(message);
  }
}
export type DownloadPreview = {
  feedUid: string;
  feedName: string;
  articleId: string;
  title: string;
  link?: string | null;
  displayName: string | null;
  status: 'matched' | 'candidate' | 'filtered' | 'blocked' | 'needs_review' | 'duplicate' | 'category_unavailable' | 'deferred' | 'analysis_error';
  reason: string;
  episodes: string;
  category?: string;
  ruleId?: string | null;
  ruleName?: string | null;
  jellyfinLibraryId?: string | null;
  jellyfinLibraryName?: string | null;
  fileStatus?: string;
  analysis?: {
    mediaType?: RssMediaType | null;
    name?: string | null;
    nameZh?: string | null;
    releaseYear?: string | null;
    seasonNumber: string | null;
    episodes: string;
    resolution: string | null;
    videoCodec: string | null;
    audioCodec: string | null;
    releaseGroup: string | null;
    dynamicRanges: string[];
    isSeasonPackCandidate: boolean;
  } | null;
};

export type DownloadMedia = {
  id: string;
  type?: RssMediaType;
  name: string | null;
  nameZh: string | null;
  displayName: string | null;
  releaseYear: string | null;
  seasonNumber: string;
  createdAt: string | null;
  isEnded: boolean;
  endedAt: string | null;
  status: MediaLifecycleStatus;
  statusUpdatedAt: string | null;
  cleanupNote: string | null;
  ruleId?: string | null;
  ruleName?: string | null;
  jellyfinLibraryId?: string | null;
  jellyfinLibraryName?: string | null;
  qbCategory?: string | null;
  retentionDays?: number;
  candidateCount?: number;
};

export type FollowMediaResult = {
  media: DownloadMediaDetail | null;
  deletedMedia?: boolean;
  queuedCount: number;
  skippedCount: number;
};

export type RetryRecordResult = {
  id: string;
  skippedExpired?: boolean;
  deletedRecord?: boolean;
  deletedMedia?: boolean;
};

export type DownloadMediaDetail = DownloadMedia & {
  rootDir?: string | null;
  mixedDir?: string | null;
  descriptionText?: string | null;
  descriptionImageCount?: number;
};

export type MediaRetentionResult = {
  id: string; status: MediaLifecycleStatus; statusUpdatedAt: string | null; cleanupNote: string | null;
};

export type BlockMediaResult = {
  id: string; status: 'blocked'; statusUpdatedAt: string | null;
  isEnded: boolean; endedAt: string | null; cleanupNote: string | null;
  deletedRecords: number; deletedTorrents: number; remainingRecords: number;
};

export type UnblockMediaResult = {
  id: string; status: 'active'; statusUpdatedAt: null; cleanupNote: null;
  isEnded: boolean; endedAt: string | null;
};

export type DeleteMediaResult = {
  id: string; deleted: boolean;
  deletedRecords: number; deletedTorrents: number; remainingRecords: number;
  cleanupNote: string | null;
};

export type DownloadRecord = {
  id: string;
  mediaId?: string;
  displayName: string | null;
  seasonNumber: string | null;
  episodes: string;
  title: string | null;
  rssName: string | null;
  rssLink?: string | null;
  ruleId?: string | null;
  ruleName?: string | null;
  jellyfinLibraryId?: string | null;
  jellyfinLibraryName?: string | null;
  qbCategory?: string | null;
  type: RssDownloadRecordType;
  phase: string | null;
  source: 'rss' | 'manual';
  status: 'candidate' | 'pending' | 'submitting' | 'added' | 'downloading' | 'completed' | 'failed' | 'skipped' | 'needs_review';
  torrentHash: string | null;
  reason: string;
  message: string | null;
  downloadProgress: number | null;
  replacement: {
    kind: 'season' | 'episode';
    status: 'waiting' | 'review' | 'verified' | 'retained' | 'deleting' | 'removed' | 'failed';
    seasonId?: string;
    reason: string;
  } | null;
  createdAt: string | null;
};

export type ActiveDownloadSummary = {
  totalCount: number;
  downloadingCount: number;
  preparingCount: number;
  needsReviewCount: number;
  totalDlSpeed: number;
};

export type ActiveDownloadItem = {
  id: string;
  mediaId: string;
  type: RssDownloadRecordType;
  mediaType?: RssMediaType | null;
  name: string | null;
  nameZh: string | null;
  displayName: string | null;
  releaseYear: string | null;
  seasonNumber: string | null;
  ruleId?: string | null;
  ruleName?: string | null;
  jellyfinLibraryId?: string | null;
  jellyfinLibraryName?: string | null;
  qbCategory?: string | null;
  episodes: string;
  title: string | null;
  rssName: string | null;
  source: 'rss' | 'manual';
  status: 'pending' | 'submitting' | 'added' | 'downloading' | 'needs_review';
  torrentHash: string | null;
  phase: string | null;
  reason: string;
  message: string | null;
  nextAttemptAt: string | null;
  downloadProgress: number | null;
  torrentState: string | null;
  totalSize: number | null;
  downloadedSize: number | null;
  dlSpeed: number | null;
  eta: number | null;
  createdAt: string | null;
};

export type ActiveDownloadsResponse = {
  qbAvailable: boolean;
  summary: ActiveDownloadSummary;
  items: ActiveDownloadItem[];
};
export type DownloadFile = { index: number; name: string; priority: number; progress?: number };

/** 将屏蔽词标签数组按换行展开、去首尾空白并区分大小写去重。 */
export function normalizeBlockedWordList(values: string[] | undefined): string[] {
  if (!values?.length) return [];
  const words = values.flatMap(entry => entry.split(/\r\n|\n|\r/u).map(part => part.trim())).filter(Boolean);
  return [...new Set(words)];
}

/** 将服务端换行分隔的屏蔽词字符串拆分为标签数组。 */
export function parseBlockedWords(raw: string | undefined): string[] {
  return raw ? normalizeBlockedWordList([raw]) : [];
}

/** 将屏蔽词标签数组序列化为服务端换行分隔字符串。 */
export function formatBlockedWords(values: string[] | undefined): string {
  return normalizeBlockedWordList(values).join('\n');
}

/** 通过同源接口发送下载请求，沿用全局会话校验。 */
export async function downloadRequest<T>(path: string, method = 'GET', body?: unknown): Promise<T | undefined> {
  const headers: Record<string, string> = {};
  if (method !== 'GET' && method !== 'HEAD') headers['X-Media-Workflow-Request'] = '1';
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  const response = await requestApi<T>('/api/rss/download' + path, {
    method, cache: 'no-store',
    ...(Object.keys(headers).length ? { headers } : {}),
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  if (response && response.code !== ApiCode.Success) {
    throw new DownloadRequestError(response.message, response.code, response.data);
  }
  return response?.data;
}

const downloadDateTimeFormatter = new Intl.DateTimeFormat('zh-CN', {
  year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false,
});
const downloadDayFormatter = new Intl.DateTimeFormat('zh-CN', {
  year: 'numeric', month: '2-digit', day: '2-digit',
});

/** 提取媒体主标题与英文副标题：中英文并存且不一致时返回副标题，避免重复展示。 */
export function mediaTitleParts(media: Pick<DownloadMedia, 'name' | 'nameZh' | 'displayName'>): {
  primary: string | null;
  secondary: string | null;
} {
  const nameZh = media.nameZh?.trim() || null;
  const name = media.name?.trim() || null;
  if (nameZh && name) {
    return {
      primary: nameZh,
      secondary: nameZh.toLowerCase() === name.toLowerCase() ? null : name,
    };
  }
  return {
    primary: nameZh ?? name ?? media.displayName?.trim() ?? null,
    secondary: null,
  };
}

/** 格式化下载记录和媒体列表的时间，缺省时统一显示短横线。 */
export function downloadTime(value?: string | null): string {
  if (!value) return '-';
  const date = new Date(value);
  return Number.isFinite(date.getTime()) ? downloadDateTimeFormatter.format(date).replaceAll('/', '-') : '-';
}

/** 格式化仅含年月日的日期，用于保留状态与清理日期展示。 */
export function downloadDate(value?: string | null): string {
  if (!value) return '-';
  const date = new Date(value);
  return Number.isFinite(date.getTime()) ? downloadDayFormatter.format(date).replaceAll('/', '-') : '-';
}

/** 根据完结时间和保留天数计算预计清理日期。 */
export function estimatedCleanupDate(endedAt: string | null, retentionDays: number): string | null {
  if (!endedAt) return null;
  const start = Date.parse(endedAt);
  if (!Number.isFinite(start)) return null;
  return downloadDate(new Date(start + retentionDays * 86_400_000).toISOString());
}

/** 解析规范或历史发行年份为 1 项（单年）或 2 项（合集起止年）数字数组。 */
function parseReleaseYearRange(value: string | number | null | undefined): [number] | [number, number] | null {
  if (value === null || value === undefined) return null;
  const raw = typeof value === 'number' ? String(value) : value.trim();
  if (!raw) return null;
  const parts = raw.split(',').map(part => part.trim()).filter(Boolean);
  if (parts.length === 1 && /^\d{4}$/.test(parts[0])) return [Number(parts[0])];
  if (parts.length === 2 && /^\d{4}$/.test(parts[0]) && /^\d{4}$/.test(parts[1])) {
    const start = Number(parts[0]);
    const end = Number(parts[1]);
    return start < end ? [start, end] : [start];
  }
  return null;
}

/** 判断发行年份是否表示跨年电影合集（起止两段年份）。 */
export function isMovieCollectionYear(value: string | number | null | undefined): boolean {
  return parseReleaseYearRange(value)?.length === 2;
}

/** 格式化发行年份：单年展示 2026，电影合集展示 2004–2017，空值展示短横线。 */
export function formatReleaseYear(value: string | number | null | undefined): string {
  const bounds = parseReleaseYearRange(value);
  if (!bounds) return typeof value === 'string' && value.trim() ? value.trim() : '-';
  return bounds.length === 2 ? `${bounds[0]}–${bounds[1]}` : String(bounds[0]);
}

/** 判断搜索关键字是否命中发行年份（支持单年、连字符区间以及合集区间内任意 4 位年份）。 */
export function matchesReleaseYearKeyword(value: string | number | null | undefined, keyword: string): boolean {
  if (value === null || value === undefined) return false;
  const raw = String(value).trim().toLowerCase();
  if (!raw) return false;
  const formatted = formatReleaseYear(value).toLowerCase();
  const hyphenated = formatted.replaceAll('–', '-');
  if (raw.includes(keyword) || formatted.includes(keyword) || hyphenated.includes(keyword)) return true;
  if (/^\d{4}$/.test(keyword)) {
    const bounds = parseReleaseYearRange(value);
    if (bounds?.length === 2) {
      const target = Number(keyword);
      return target >= bounds[0] && target <= bounds[1];
    }
  }
  return false;
}

/** 解析规范或历史数字季号为升序去重的两位季号列表。 */
function parseSeasons(season: string | number | null | undefined): string[] {
  if (season == null) return [];
  const raw = typeof season === 'number' ? [String(season)] : season.split(',');
  const numbers = [...new Set(raw.map(part => part.trim()).filter(part => /^\d+$/.test(part)).map(Number))]
    .sort((a, b) => a - b);
  return numbers.map(value => String(value).padStart(2, '0'));
}

/** 将季号列表按连续区间合并展示（如 S01、S01-S02、S01,S03）。 */
export function formatSeasons(season: string | number | null | undefined): string {
  const seasons = parseSeasons(season);
  if (!seasons.length) return '-';
  const ranges: Array<{ first: string; last: string }> = [];
  for (const item of seasons) {
    const range = ranges.at(-1);
    if (range && Number(item) === Number(range.last) + 1) range.last = item;
    else ranges.push({ first: item, last: item });
  }
  return ranges.map(({ first, last }) => first === last ? 'S' + first : 'S' + first + '-S' + last).join(',');
}

/** 连续集号合并显示；多季合集按分号与季号一一配对展示。 */
export function downloadEpisodes(season: string | number | null | undefined, episodes: string, whole = false): string {
  const seasons = parseSeasons(season);
  if (!seasons.length) return '集号待确认';
  if (!episodes) return whole ? formatSeasons(season) + ' 整季候选' : '集号待确认';
  const segments = episodes.split(';');
  const formatted: string[] = [];
  segments.forEach((segment, index) => {
    const seasonCode = seasons[index] ?? seasons[0];
    const items = segment.split(',').filter(Boolean);
    if (!items.length) return;
    const prefix = 'S' + seasonCode;
    const ranges: Array<{ first: string; last: string }> = [];
    for (const episode of items) {
      const range = ranges.at(-1);
      if (range && Number(episode) === Number(range.last) + 1) range.last = episode;
      else ranges.push({ first: episode, last: episode });
    }
    formatted.push(...ranges.map(({ first, last }) => prefix + 'E' + first + (first === last ? '' : '–' + last)));
  });
  return formatted.length ? formatted.join('、') : (whole ? formatSeasons(season) + ' 整季候选' : '集号待确认');
}

/** 将字节数格式化为易读的文件大小字符串。 */
export function formatByteSize(bytes: number | null | undefined): string {
  if (bytes === null || bytes === undefined || !Number.isFinite(bytes) || bytes < 0) return '-';
  if (bytes === 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'] as const;
  let value = bytes;
  let unitIndex = 0;
  while (value >= 1024 && unitIndex < units.length - 1) {
    value /= 1024;
    unitIndex += 1;
  }
  const decimals = unitIndex === 0 ? 0 : unitIndex >= 3 ? 2 : 1;
  return `${value.toFixed(decimals)} ${units[unitIndex]}`;
}

/** 将字节每秒速率格式化为易读的下载速度字符串。 */
export function formatTransferSpeed(bytesPerSec: number | null | undefined): string {
  if (bytesPerSec === null || bytesPerSec === undefined || !Number.isFinite(bytesPerSec) || bytesPerSec < 0) return '-';
  return `${formatByteSize(bytesPerSec)}/s`;
}

/** 将剩余秒数格式化为中文预计时间，无效或未知值显示短横线。 */
export function formatEta(seconds: number | null | undefined): string {
  if (seconds === null || seconds === undefined || !Number.isFinite(seconds) || seconds <= 0) return '-';
  if (seconds < 60) return `约 ${Math.ceil(seconds)} 秒`;
  if (seconds < 3600) return `约 ${Math.ceil(seconds / 60)} 分钟`;
  if (seconds < 86_400) {
    const hours = Math.floor(seconds / 3600);
    const minutes = Math.floor((seconds % 3600) / 60);
    return minutes > 0 ? `约 ${hours} 小时 ${minutes} 分钟` : `约 ${hours} 小时`;
  }
  const days = Math.floor(seconds / 86_400);
  const hours = Math.floor((seconds % 86_400) / 3600);
  return hours > 0 ? `约 ${days} 天 ${hours} 小时` : `约 ${days} 天`;
}

/** 将 0–1 下载进度转换为百分比整数，未真正到达 100% 时最高显示 99%，避免提前渲染完成对勾。 */
export function formatDownloadPercent(progress: number): number {
  if (!Number.isFinite(progress) || progress <= 0) return 0;
  if (progress >= 1) return 100;
  return Math.min(99, Math.floor(progress * 100));
}
