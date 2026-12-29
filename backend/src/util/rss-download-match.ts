import { randomUUID } from 'node:crypto';
import { BadRequestException } from '@nestjs/common';
import type { RssDownloadCandidate, RssDownloadDecision, RssDownloadPreferences, RssDownloadSettings, RssVarietyMode } from '../model/rss-download-preferences.model';
import type { RssMediaRecord } from '../model/rss-media-record.entity';
import type { RssMedia, RssMediaType } from '../model/rss-media.entity';
import type { RssItem } from '../model/rss.model';
import { defaultScanIntervalMinutes, technicalCategories } from '../model/rss-media.model';
import type { RssTitleAnalysis, TechnicalOption } from '../model/rss-media.model';
import { isJsonObject } from './rss-items';
import { cleanRssDescription } from './rss-description';
import { canonicalSpec, isMovieCollectionYear, normalizeReleaseYear, normalizeSeasons, overlappingSeasons, seasonsOverlap } from './rss-media-title';

export const defaultRetentionDays = 60;
export const maxRetentionDays = 3650;
export const defaultRetentionCheckTime = '03:00';
export const defaultMinReleaseYear = 1995;
export const minAllowedReleaseYear = 1900;
export const maxAllowedReleaseYear = 2100;
export const defaultVarietyMode: RssVarietyMode = 'candidate';
const varietyModes = new Set<RssVarietyMode>(['candidate', 'auto', 'ignore']);
const shanghaiOffsetMs = 8 * 60 * 60 * 1000;
const dailyClockPattern = /^([01][0-9]|2[0-3]):([0-5][0-9])$/u;

export const defaultRssDownloadSettings: RssDownloadSettings = {
  enabled: false, scanIntervalMinutes: defaultScanIntervalMinutes, queueAddIntervalSeconds: 10, syncFallbackEnabled: false,
  excludeExtraVideos: true,
  minReleaseYear: defaultMinReleaseYear, minReleaseYearApplyToMovies: false,
  varietyMode: defaultVarietyMode,
  retentionCleanupEnabled: false, retentionDays: defaultRetentionDays, retentionCheckTime: defaultRetentionCheckTime,
  episodeCategory: null, seasonCategory: null, movieCategory: null,
};
export const maxScanIntervalMinutes = 35791;

/** 校验每日清理检查时刻（北京时间 HH:mm），缺省回退默认值。 */
export function parseRetentionCheckTime(value: unknown): string {
  if (value === undefined) return defaultRetentionCheckTime;
  if (typeof value !== 'string' || !dailyClockPattern.test(value.trim())) {
    throw new BadRequestException('每日清理时间必须使用 HH:mm 格式（00:00～23:59）');
  }
  return value.trim();
}

/** 计算严格晚于 now 的下一次北京时间每日检查时刻。 */
export function nextDailyCheckTime(now: Date, clock: string = defaultRetentionCheckTime): Date {
  const match = dailyClockPattern.exec(clock) ?? dailyClockPattern.exec(defaultRetentionCheckTime)!;
  const targetMinutes = Number(match[1]) * 60 + Number(match[2]);
  const shifted = new Date(now.getTime() + shanghaiOffsetMs);
  const todayStartUtcMs = Date.UTC(shifted.getUTCFullYear(), shifted.getUTCMonth(), shifted.getUTCDate());
  const todaySlotMs = todayStartUtcMs + targetMinutes * 60_000 - shanghaiOffsetMs;
  return new Date(todaySlotMs > now.getTime() ? todaySlotMs : todaySlotMs + 86_400_000);
}

const labels = { resolution: '分辨率', videoCodec: '视频编码', audioCodec: '音频编码', releaseGroup: '压制组', dynamicRange: '动态范围' };
type PendingDownload = Omit<RssMediaRecord, 'id' | 'media' | 'createdAt'>;
type ExistingDownload = Pick<RssMediaRecord, 'mediaId' | 'type' | 'episodes' | 'torrentURL' | 'status'>;

/** 验证间隔为指定范围内的整数。 */
function interval(value: unknown, min: number, max: number, label: string): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max) {
    throw new BadRequestException(label + '必须为 ' + min + ' 至 ' + max + ' 的整数');
  }
  return value;
}

/** 校验选项列表并保留上游标识原值。 */
function selections(value: unknown, label: string): string[] {
  if (!Array.isArray(value) || value.length > 500
      || value.some(entry => typeof entry !== 'string' || !entry.trim() || entry.length > 255 || /[\u0000-\u001f\u007f]/u.test(entry))) {
    throw new BadRequestException(label + '无效');
  }
  return [...new Set(value)];
}

/** 保存分类可留空，只在对应种子匹配下载时校验是否可用。 */
function categoryName(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  return selections([value], 'qBittorrent 分类')[0];
}

/** 校验后台提交的选项优先级，省略的选项保留旧值。 */
function readPriorities(value: unknown): RssDownloadPreferences['priorities'] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > 500) throw new BadRequestException('媒体技术参数优先级格式无效');
  const seen = new Set<string>();
  return value.map(entry => {
    if (!isJsonObject(entry)) throw new BadRequestException('媒体技术参数优先级格式无效');
    const category = technicalCategories.find(candidate => candidate === entry.category);
    if (!category) throw new BadRequestException('优先级只适用于媒体技术参数');
    const option = selections([entry.value], labels[category])[0];
    const key = JSON.stringify([category, option]);
    if (seen.has(key)) throw new BadRequestException('不能重复设置同一个选项的优先级');
    seen.add(key);
    return { category, value: option, priority: interval(entry.priority, 0, 2147483647, '优先级') };
  });
}

/** 解析设置表单，按换行拆分屏蔽词并保持其大小写。 */
export function parseRssDownloadPreferences(value: unknown): RssDownloadPreferences {
  if (!isJsonObject(value) || typeof value.enabled !== 'boolean' || !isJsonObject(value.selected)
      || typeof value.blockedWords !== 'string' || value.blockedWords.length > 64000) {
    throw new BadRequestException('RSS 下载偏好格式无效');
  }
  const rawSelected = value.selected;
  const selected: RssDownloadPreferences['selected'] = {};
  for (const category of technicalCategories) selected[category] = selections(rawSelected[category] ?? [], labels[category]);
  const blockedWords = [...new Set(value.blockedWords.split(/\r\n|\n|\r/u).map(word => word.trim()).filter(Boolean))];
  if (blockedWords.length > 500 || blockedWords.some(word => word.length > 128 || /[\u0000-\u001f\u007f]/u.test(word))) {
    throw new BadRequestException('屏蔽词最多 500 个，每项最多 128 字符');
  }
  if (value.excludeExtraVideos !== undefined && typeof value.excludeExtraVideos !== 'boolean') {
    throw new BadRequestException('过滤非正片视频开关格式无效');
  }
  if (value.minReleaseYearApplyToMovies !== undefined && typeof value.minReleaseYearApplyToMovies !== 'boolean') {
    throw new BadRequestException('最低发行年份作用于电影开关格式无效');
  }
  const minReleaseYear = value.minReleaseYear === undefined
    ? defaultMinReleaseYear
    : value.minReleaseYear === null
      ? null
      : interval(value.minReleaseYear, minAllowedReleaseYear, maxAllowedReleaseYear, '最低发行年份');
  const varietyMode = parseVarietyMode(value.varietyMode);
  if (value.retentionCleanupEnabled !== undefined && typeof value.retentionCleanupEnabled !== 'boolean') {
    throw new BadRequestException('完结自动清理开关格式无效');
  }
  const settings: RssDownloadSettings = {
    enabled: value.enabled,
    scanIntervalMinutes: interval(value.scanIntervalMinutes, 1, maxScanIntervalMinutes, '扫描间隔'),
    queueAddIntervalSeconds: interval(value.queueAddIntervalSeconds, 0, 2147483, '添加间隔'),
    syncFallbackEnabled: value.syncFallbackEnabled === true,
    excludeExtraVideos: value.excludeExtraVideos !== false,
    minReleaseYear,
    minReleaseYearApplyToMovies: value.minReleaseYearApplyToMovies === true,
    varietyMode,
    retentionCleanupEnabled: value.retentionCleanupEnabled === true,
    retentionDays: value.retentionDays === undefined
      ? defaultRetentionDays
      : interval(value.retentionDays, 1, maxRetentionDays, '完结保留天数'),
    retentionCheckTime: parseRetentionCheckTime(value.retentionCheckTime),
    episodeCategory: categoryName(value.episodeCategory),
    seasonCategory: categoryName(value.seasonCategory),
    movieCategory: categoryName(value.movieCategory),
  };
  return { settings, selected, blockedWords, priorities: readPriorities(value.priorities) };
}

/** 保留已有订阅游标标识，上游未给 UID 时使用唯一的根目录名称。 */
export function rssDownloadFeedId(feed: Pick<RssItem, 'uid' | 'name'>): string {
  return typeof feed.uid === 'string' && feed.uid.trim() ? feed.uid : 'rss-name:' + feed.name;
}

/** 判断 RSS 文章是否携带可交给 qBittorrent 的原始种子地址。 */
export function hasRssTorrent(article: Pick<RssDownloadCandidate['article'], 'torrentURL'>): boolean {
  return typeof article.torrentURL === 'string' && /^(?:https?:\/\/|magnet:\?)/iu.test(article.torrentURL)
    && !/[\u0000-\u0020\u007f]/u.test(article.torrentURL) && URL.canParse(article.torrentURL);
}

/** 校验新综艺处理策略，缺省回退默认的收录待追更模式。 */
export function parseVarietyMode(value: unknown): RssVarietyMode {
  if (value === undefined || value === null) return defaultVarietyMode;
  if (typeof value !== 'string' || !varietyModes.has(value as RssVarietyMode)) {
    throw new BadRequestException('新综艺处理策略无效');
  }
  return value as RssVarietyMode;
}

/** 规范媒体类型，缺省兼容既有剧集记录与旧版测试数据。 */
export function rssMediaType(value?: RssMediaType | null): RssMediaType {
  if (value === 'movie') return 'movie';
  if (value === 'variety') return 'variety';
  return 'series';
}

/** 将原标题与当前偏好对比，返回技术命中理由、优先级和目标分类。 */
export function filterRssCandidate(
  candidate: RssDownloadCandidate, options: TechnicalOption[], settings: RssDownloadSettings, categories: string[],
): RssDownloadDecision {
  const { article, analysis } = candidate;
  const blocked = options.filter(option => option.enabled && option.category === 'blockedWord' && article.title.includes(option.value));
  if (blocked.length) return { ...candidate, status: 'blocked', reason: '命中屏蔽词：' + blocked.map(option => option.value).join('、') };
  const enabled = options.filter(option => option.enabled && option.category !== 'blockedWord');
  if (!enabled.length) return { ...candidate, status: 'filtered', reason: '至少选择一个媒体技术参数才能匹配' };
  if (!hasRssTorrent(article)) {
    return { ...candidate, status: 'needs_review', reason: '文章未提供可用的种子地址' };
  }
  const isMovie = analysis?.mediaType === 'movie';
  const normalizedYear = analysis ? normalizeReleaseYear(analysis.releaseYear) : null;
  if (!analysis || analysis.parseStatus !== 'parsed' || !(analysis.name || analysis.nameZh)
      || (isMovie ? analysis.seasonNumber !== null : analysis.seasonNumber === null)) {
    return { ...candidate, status: 'needs_review', reason: analysis?.parseError ?? (isMovie ? '电影作品待确认' : '作品或分集待确认') };
  }
  if (!normalizedYear) {
    return { ...candidate, status: 'needs_review', reason: analysis.parseError ?? '标题缺少明确的发行年份' };
  }
  if (!isMovie && isMovieCollectionYear(normalizedYear)) {
    return { ...candidate, status: 'needs_review', reason: `${analysis.mediaType === 'variety' ? '综艺' : '剧集'}不支持年份区间` };
  }
  if (typeof settings.minReleaseYear === 'number' && (!isMovie || settings.minReleaseYearApplyToMovies === true)) {
    const startYear = Number(normalizedYear.split(',')[0]);
    if (Number.isInteger(startYear) && startYear < settings.minReleaseYear) {
      const displayYear = isMovieCollectionYear(normalizedYear) ? normalizedYear.replace(',', '–') : normalizedYear;
      return { ...candidate, status: 'filtered', reason: `发行年份 ${displayYear} 早于最低发行年份 ${settings.minReleaseYear}` };
    }
  }
  const priority: number[] = [];
  const matches: string[] = [];
  for (const category of technicalCategories) {
    const selected = enabled.filter(option => option.category === category);
    if (!selected.length) continue;
    const values = category === 'dynamicRange' ? analysis.dynamicRanges : [analysis[category]];
    const actual = new Set(values.filter(value => value !== null).map(value => canonicalSpec(category, value)));
    const matching = selected.filter(option => [option.value, option.displayName, ...option.aliases]
      .some(value => actual.has(canonicalSpec(category, value)))).sort((a, b) => a.priority - b.priority);
    if (!matching.length) return { ...candidate, status: 'filtered', reason: labels[category] + (actual.size ? '未命中' : '未知') };
    priority.push(matching[0].priority);
    matches.push(labels[category] + '：' + matching.map(option => option.displayName).join('、'));
  }
  const category = isMovie
    ? (settings.movieCategory ?? null)
    : analysis.isSeasonPackCandidate
      ? settings.seasonCategory
      : settings.episodeCategory;
  if (!category || !categories.includes(category)) {
    const label = isMovie ? '电影' : analysis.isSeasonPackCandidate ? '全集' : '分集';
    return { ...candidate, status: 'category_unavailable', reason: label + '分类不可用' };
  }
  return { ...candidate, status: 'matched', reason: '命中 ' + matches.join('，'), category, priority };
}

/** 判断候选作品是否命中已屏蔽媒体：类型一致、中/英文名满足其一；剧集比对季号交集与年份，电影比对片名与兼容年份。 */
export function matchesBlockedRssMedia(
  row: Pick<RssMedia, 'status' | 'name' | 'nameZh' | 'seasonNumber' | 'releaseYear'> & { type?: RssMediaType },
  analysis: Pick<RssTitleAnalysis, 'name' | 'nameZh' | 'seasonNumber' | 'releaseYear' | 'mediaType'>,
): boolean {
  if (row.status !== 'blocked') return false;
  const rowType = rssMediaType(row.type);
  const analysisType = rssMediaType(analysis.mediaType);
  if (rowType !== analysisType) return false;
  const english = Boolean(row.name && analysis.name && row.name.trim().toLowerCase() === analysis.name.trim().toLowerCase());
  const chinese = Boolean(row.nameZh && analysis.nameZh && row.nameZh.trim() === analysis.nameZh.trim());
  if (!english && !chinese) return false;
  if (rowType === 'movie') {
    // 单部电影（无逗号）与电影合集（起止两段）严格隔离，互不误屏蔽。
    if (isMovieCollectionYear(row.releaseYear) !== isMovieCollectionYear(analysis.releaseYear)) return false;
    return row.releaseYear === null || analysis.releaseYear === null || row.releaseYear === analysis.releaseYear;
  }
  if (analysis.seasonNumber === null) return false;
  const overlap = overlappingSeasons(row.seasonNumber, analysis.seasonNumber);
  if (!overlap.length) return false;
  // 后续季（S02+）不同压制组可能分别标注首播年或本季播出年，仅对含 S01/S00 的重叠季严格核对年份。
  const allLaterSeasons = overlap.every(season => season > 1);
  if (!allLaterSeasons && row.releaseYear !== null && analysis.releaseYear !== null && row.releaseYear !== analysis.releaseYear) {
    return false;
  }
  return true;
}

/** 判断两个记录的名称能否指向同一作品，忽略英文大小写并避免合并不同中文名。 */
function sameWork(row: Pick<RssMedia, 'name' | 'nameZh'>, analysis: Pick<RssTitleAnalysis, 'name' | 'nameZh'>): boolean {
  if (row.nameZh && analysis.nameZh) return row.nameZh === analysis.nameZh;
  return Boolean(row.name && analysis.name && row.name.toLowerCase() === analysis.name.toLowerCase());
}

/** 判断两个记录的类型、名称和季号（剧集）能否指向同一条媒体记录。 */
function sameTitle(row: RssMedia, analysis: RssTitleAnalysis): boolean {
  const rowType = rssMediaType(row.type);
  const analysisType = rssMediaType(analysis.mediaType);
  if (rowType !== analysisType) return false;
  if (rowType === 'movie') {
    if (isMovieCollectionYear(row.releaseYear) !== isMovieCollectionYear(analysis.releaseYear)) return false;
    return sameWork(row, analysis);
  }
  if (analysis.seasonNumber === null) return false;
  const left = normalizeSeasons(row.seasonNumber);
  const right = normalizeSeasons(analysis.seasonNumber);
  return Boolean(left && right && left === right && sameWork(row, analysis));
}

/** 在同类型同名候选中判断年份和身份，无法唯一确认时暂缓入队。 */
export function resolveRssMedia(media: RssMedia[], analysis: RssTitleAnalysis): RssMedia | 'ambiguous' | undefined {
  const candidates = media.filter(row => sameTitle(row, analysis)
    && (analysis.releaseYear === null || row.releaseYear === null || row.releaseYear === analysis.releaseYear));
  return candidates.length > 1 ? 'ambiguous' : candidates[0];
}

/** 检查同类型（剧集或综艺）作品是否已有与当前季号存在交集的已完结媒体记录。 */
function hasEndedSeasonOverlap(media: RssMedia[], analysis: RssTitleAnalysis): boolean {
  const analysisType = rssMediaType(analysis.mediaType);
  if (analysisType === 'movie' || analysis.seasonNumber === null) return false;
  return media.some(row => rssMediaType(row.type) === analysisType && row.isEnded && sameWork(row, analysis)
    && (analysis.releaseYear === null || row.releaseYear === null || row.releaseYear === analysis.releaseYear)
    && seasonsOverlap(row.seasonNumber, analysis.seasonNumber!));
}

/** 按配置的类别顺序比较优先级，剧集优先处理可用的整季候选。 */
function compareCandidates(left: RssDownloadDecision, right: RssDownloadDecision): number {
  return Number(Boolean(right.analysis?.isSeasonPackCandidate)) - Number(Boolean(left.analysis?.isSeasonPackCandidate))
    || (left.priority ?? []).reduce((result, value, index) => result || value - (right.priority?.[index] ?? value), 0)
    || (Date.parse(left.article.date ?? '') || 0) - (Date.parse(right.article.date ?? '') || 0)
    || left.feed.uid.localeCompare(right.feed.uid) || left.article.id.localeCompare(right.article.id);
}

/** 按优先级分配未占用集号、待追更综艺候选及唯一电影版本，由调用方决定是否实际入库。 */
export function planRssDownloads(
  decisions: RssDownloadDecision[], media: RssMedia[], existing: ExistingDownload[], knownUrls: string[] = [],
  varietyMode: RssVarietyMode = defaultVarietyMode,
) {
  const pending: PendingDownload[] = [];
  const pendingMedia: RssMedia[] = [];
  const updatedMedia = new Map<string, RssMedia>();
  const outcomes = new Map<RssDownloadDecision, RssDownloadDecision>();
  const identities = media.map(row => ({ ...row, type: rssMediaType(row.type) }));
  const urls = new Set([...knownUrls, ...existing.map(row => row.torrentURL)]);
  const episodesByMedia = new Map<string, Set<string>>();
  const candidateSeasonMediaIds = new Set<string>();
  const moviesDownloaded = new Set<string>();
  for (const row of existing) {
    if (!row.mediaId || row.status === 'skipped') continue;
    if (row.type === 'movie') {
      moviesDownloaded.add(row.mediaId);
      continue;
    }
    if (row.type === 'season' && row.status === 'candidate') {
      candidateSeasonMediaIds.add(row.mediaId);
      continue;
    }
    if (row.type !== 'episode') continue;
    const episodes = episodesByMedia.get(row.mediaId) ?? new Set<string>();
    row.episodes.split(',').filter(Boolean).forEach(episode => episodes.add(episode));
    episodesByMedia.set(row.mediaId, episodes);
  }
  for (const decision of decisions.filter(item => item.status === 'matched').sort(compareCandidates)) {
    const { analysis, article, feed } = decision;
    if (!analysis || !article.torrentURL) continue;
    if (urls.has(article.torrentURL)) {
      outcomes.set(decision, { ...decision, status: 'duplicate', reason: '种子地址已有下载记录' });
      continue;
    }
    const isMovie = rssMediaType(analysis.mediaType) === 'movie';
    const description = cleanRssDescription(article.description);
    const normalizedYear = normalizeReleaseYear(analysis.releaseYear);
    if (!normalizedYear || (!isMovie && isMovieCollectionYear(normalizedYear))) {
      outcomes.set(decision, { ...decision, status: 'needs_review', reason: '标题缺少明确的发行年份' });
      continue;
    }
    if (isMovie) {
      const normalizedAnalysis: RssTitleAnalysis = {
        ...analysis,
        mediaType: 'movie',
        releaseYear: normalizedYear,
        seasonNumber: null,
        isSeasonPackCandidate: false,
        episodes: '',
      };
      if (identities.some(row => matchesBlockedRssMedia(row, normalizedAnalysis))) {
        outcomes.set(decision, { ...decision, status: 'blocked', reason: '媒体已屏蔽，禁止再入库' });
        continue;
      }
      let identity = resolveRssMedia(identities, normalizedAnalysis);
      if (identity === 'ambiguous') {
        outcomes.set(decision, { ...decision, status: 'needs_review', reason: '存在多个同名电影，待核对发行年份或名称' });
        continue;
      }
      if (identity && (identity.isEnded || moviesDownloaded.has(identity.id))) {
        outcomes.set(decision, { ...decision, status: 'duplicate', reason: '该电影已有下载记录' });
        continue;
      }
      if (!identity) {
        identity = {
          id: randomUUID(), type: 'movie', name: normalizedAnalysis.name, nameZh: normalizedAnalysis.nameZh,
          releaseYear: normalizedAnalysis.releaseYear, seasonNumber: '', isEnded: true,
          createdAt: null, endedAt: null, status: 'active', statusUpdatedAt: null, cleanupNote: null,
          mixedDir: null, rootDir: null, description,
        };
        identities.push(identity);
        pendingMedia.push(identity);
      } else {
        identity.name ??= normalizedAnalysis.name;
        identity.nameZh ??= normalizedAnalysis.nameZh;
        identity.releaseYear ??= normalizedAnalysis.releaseYear;
        identity.description ??= description;
        identity.isEnded = true;
        updatedMedia.set(identity.id, identity);
      }
      moviesDownloaded.add(identity.id);
      const reason = decision.reason + '，未命中屏蔽词，电影默认全下载';
      const row: PendingDownload = {
        mediaId: identity.id, type: 'movie', episodes: '', title: article.title,
        rssName: feed.name, rssLink: article.link ?? null, torrentURL: article.torrentURL, torrentHash: null,
        reason, source: 'rss', status: 'pending', message: null, torrentFiles: null,
      };
      urls.add(article.torrentURL);
      pending.push(row);
      outcomes.set(decision, { ...decision, reason, episodes: '' });
      continue;
    }

    if (analysis.seasonNumber === null) continue;
    const normalizedSeason = normalizeSeasons(analysis.seasonNumber);
    if (!normalizedSeason) continue;
    const mediaType = rssMediaType(analysis.mediaType);
    const normalizedAnalysis: RssTitleAnalysis = {
      ...analysis,
      mediaType,
      releaseYear: normalizedYear,
      seasonNumber: normalizedSeason,
      isSeasonPackCandidate: analysis.isSeasonPackCandidate || normalizedSeason.includes(','),
      episodes: normalizedSeason.includes(',') ? '' : analysis.episodes,
    };
    if (identities.some(row => matchesBlockedRssMedia(row, normalizedAnalysis))) {
      outcomes.set(decision, { ...decision, status: 'blocked', reason: '媒体已屏蔽，禁止再入库' });
      continue;
    }
    let identity = resolveRssMedia(identities, normalizedAnalysis);
    if (identity === 'ambiguous') {
      outcomes.set(decision, { ...decision, status: 'needs_review', reason: '存在多个同名同季媒体，待核对发行年份或名称' });
      continue;
    }
    if (identity?.isEnded || hasEndedSeasonOverlap(identities, normalizedAnalysis)) {
      outcomes.set(decision, { ...decision, status: 'deferred', reason: '同一季已有全集下载记录' });
      continue;
    }
    const isUnfollowedVariety = mediaType === 'variety' && (!identity || identity.status === 'candidate');
    if (isUnfollowedVariety && varietyMode === 'ignore') {
      outcomes.set(decision, { ...decision, status: 'filtered', reason: '已配置忽略未追更综艺' });
      continue;
    }
    // 新综艺在 candidate 模式下、或已处于 candidate 状态的综艺（无论当前全局策略），均收录为待追更候选而非直接下发。
    const collectAsCandidate = isUnfollowedVariety && (identity?.status === 'candidate' || varietyMode === 'candidate');
    if (collectAsCandidate && identity && candidateSeasonMediaIds.has(identity.id)) {
      outcomes.set(decision, { ...decision, status: 'deferred', reason: '已收录该季全集候选' });
      continue;
    }
    const covered = (identity && episodesByMedia.get(identity.id)) ?? new Set<string>();
    const episodes = normalizedAnalysis.isSeasonPackCandidate
      ? normalizedAnalysis.episodes
      : normalizedAnalysis.episodes.split(',').filter(episode => episode && !covered.has(episode)).join(',');
    if (!normalizedAnalysis.isSeasonPackCandidate && !episodes) {
      outcomes.set(decision, {
        ...decision,
        status: 'duplicate',
        reason: collectAsCandidate ? '本次集号均已收录' : '本次集号均已有下载记录',
      });
      continue;
    }
    if (!identity) {
      identity = { id: randomUUID(), type: mediaType, name: normalizedAnalysis.name, nameZh: normalizedAnalysis.nameZh, releaseYear: normalizedAnalysis.releaseYear,
        seasonNumber: normalizedSeason, isEnded: false, createdAt: null, endedAt: null,
        status: collectAsCandidate ? 'candidate' : 'active', statusUpdatedAt: null, cleanupNote: null, mixedDir: null, rootDir: null, description };
      identities.push(identity);
      pendingMedia.push(identity);
    } else if ((!collectAsCandidate && normalizedAnalysis.isSeasonPackCandidate) || (!identity.name && normalizedAnalysis.name)
        || (!identity.nameZh && normalizedAnalysis.nameZh) || (identity.releaseYear === null && normalizedAnalysis.releaseYear !== null)
        || (!identity.description && description)) {
      identity.name ??= normalizedAnalysis.name;
      identity.nameZh ??= normalizedAnalysis.nameZh;
      identity.releaseYear ??= normalizedAnalysis.releaseYear;
      identity.description ??= description;
      updatedMedia.set(identity.id, identity);
    }
    if (normalizedAnalysis.isSeasonPackCandidate) {
      if (collectAsCandidate) candidateSeasonMediaIds.add(identity.id);
      else identity.isEnded = true;
    } else {
      episodes.split(',').forEach(episode => covered.add(episode));
      episodesByMedia.set(identity.id, covered);
    }
    const reason = collectAsCandidate
      ? decision.reason + '，新综艺收录待追更（' + (normalizedAnalysis.isSeasonPackCandidate ? '整季候选' : '期号 ' + episodes) + '）'
      : decision.reason + '，未命中屏蔽词，' + (normalizedAnalysis.isSeasonPackCandidate ? '整季候选，待核对文件' : '待下载集号 ' + episodes);
    const row: PendingDownload = {
      mediaId: identity.id, type: normalizedAnalysis.isSeasonPackCandidate ? 'season' : 'episode',
      episodes, title: article.title, rssName: feed.name, rssLink: article.link ?? null, torrentURL: article.torrentURL, torrentHash: null,
      reason, source: 'rss', status: collectAsCandidate ? 'candidate' : 'pending', message: null, torrentFiles: null,
    };
    urls.add(article.torrentURL);
    pending.push(row);
    outcomes.set(decision, { ...decision, status: collectAsCandidate ? 'candidate' : decision.status, reason, episodes });
  }
  const created = new Set(pendingMedia.map(row => row.id));
  return { decisions: decisions.map(decision => outcomes.get(decision) ?? decision), pending, pendingMedia,
    updatedMedia: [...updatedMedia.values()].filter(row => !created.has(row.id)) };
}
