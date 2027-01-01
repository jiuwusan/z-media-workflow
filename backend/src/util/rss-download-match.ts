import { randomUUID } from 'node:crypto';
import { BadRequestException } from '@nestjs/common';
import type {
  RssDownloadCandidate,
  RssDownloadDecision,
  RssDownloadPreferences,
  RssDownloadSettings,
  RssMatchedRuleSnapshot,
  RssVarietyMode,
} from '../model/rss-download-preferences.model';
import type { RssDownloadRule } from '../model/rss-download-rule.entity';
import type { RssRuleSelectedOptions } from '../model/rss-download-rule.model';
import type { RssMediaRecord } from '../model/rss-media-record.entity';
import type { RssMedia, RssMediaType } from '../model/rss-media.entity';
import type { RssItem } from '../model/rss.model';
import { defaultScanIntervalMinutes, technicalCategories } from '../model/rss-media.model';
import type { RssTitleAnalysis, TechnicalCategory, TechnicalOption } from '../model/rss-media.model';
import { cleanRssDescription } from './rss-description';
import { isJsonObject } from './rss-items';
import {
  canonicalSpec,
  isAdultRssItem,
  isMovieCollectionYear,
  normalizeReleaseYear,
  normalizeSeasons,
  overlappingSeasons,
  parseReleaseYearBounds,
  seasonsOverlap,
} from './rss-media-title';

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
  enabled: false,
  scanIntervalMinutes: defaultScanIntervalMinutes,
  queueAddIntervalSeconds: 10,
  syncFallbackEnabled: false,
  excludeExtraVideos: true,
  retentionCleanupEnabled: false,
  retentionDays: defaultRetentionDays,
  retentionCheckTime: defaultRetentionCheckTime,
};
export const maxScanIntervalMinutes = 35791;

export type EvaluableDownloadRule = Pick<
  RssDownloadRule,
  | 'id'
  | 'name'
  | 'enabled'
  | 'sortOrder'
  | 'jellyfinLibraryId'
  | 'jellyfinLibraryName'
  | 'jellyfinLibraryType'
  | 'resourceTypes'
  | 'feeds'
  | 'qbCategory'
  | 'selectedOptions'
  | 'requiredKeywords'
  | 'blockedWords'
  | 'minReleaseYear'
  | 'varietyMode'
  | 'retentionDays'
>;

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

const labels: Record<TechnicalCategory, string> = {
  resolution: '分辨率',
  videoCodec: '视频编码',
  audioCodec: '音频编码',
  releaseGroup: '压制组',
  dynamicRange: '动态范围',
};
type PendingDownload = Omit<RssMediaRecord, 'id' | 'media' | 'createdAt'>;
type ExistingDownload = Pick<RssMediaRecord, 'mediaId' | 'type' | 'episodes' | 'torrentURL' | 'status'> & { id?: string };

export type RuleAffinityMeta = Pick<
  EvaluableDownloadRule,
  'id' | 'name' | 'jellyfinLibraryId' | 'jellyfinLibraryName' | 'qbCategory'
>;

/** 验证间隔为指定范围内的整数。 */
function interval(value: unknown, min: number, max: number, label: string): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max) {
    throw new BadRequestException(label + '必须为 ' + min + ' 至 ' + max + ' 的整数');
  }
  return value;
}

/** 解析全局公共屏蔽词输入（兼容换行文本或字符串数组，省略时返回 undefined 以保留原值）。 */
function parseOptionalBlockedWords(value: unknown): string[] | undefined {
  if (value === undefined) return undefined;
  let raw: unknown[];
  if (typeof value === 'string') {
    if (value.length > 64000) throw new BadRequestException('屏蔽词内容过长');
    raw = value.split(/\r\n|\n|\r/u);
  } else if (Array.isArray(value)) {
    raw = value;
  } else {
    throw new BadRequestException('RSS 下载屏蔽词格式无效');
  }
  if (raw.some(item => typeof item !== 'string' || /[\u0000-\u001f\u007f]/u.test(item))) {
    throw new BadRequestException('RSS 下载屏蔽词包含无效字符');
  }
  const blockedWords = [...new Set((raw as string[]).map(word => word.trim()).filter(Boolean))];
  if (blockedWords.length > 500 || blockedWords.some(word => word.length > 128)) {
    throw new BadRequestException('屏蔽词最多 500 个，每项最多 128 字符');
  }
  return blockedWords;
}

/** 解析收敛后的全局公共下载设置与公共屏蔽词。 */
export function parseRssDownloadPreferences(value: unknown): RssDownloadPreferences {
  if (!isJsonObject(value) || typeof value.enabled !== 'boolean') {
    throw new BadRequestException('RSS 下载偏好格式无效');
  }
  const blockedWords = parseOptionalBlockedWords(value.blockedWords);
  if (value.excludeExtraVideos !== undefined && typeof value.excludeExtraVideos !== 'boolean') {
    throw new BadRequestException('过滤非正片视频开关格式无效');
  }
  if (value.retentionCleanupEnabled !== undefined && typeof value.retentionCleanupEnabled !== 'boolean') {
    throw new BadRequestException('完结自动清理开关格式无效');
  }
  const settings: RssDownloadSettings = {
    enabled: value.enabled,
    scanIntervalMinutes: value.scanIntervalMinutes === undefined
      ? defaultScanIntervalMinutes
      : interval(value.scanIntervalMinutes, 1, maxScanIntervalMinutes, '扫描间隔'),
    queueAddIntervalSeconds: value.queueAddIntervalSeconds === undefined
      ? defaultRssDownloadSettings.queueAddIntervalSeconds
      : interval(value.queueAddIntervalSeconds, 0, 2147483, '添加间隔'),
    syncFallbackEnabled: value.syncFallbackEnabled === true,
    excludeExtraVideos: value.excludeExtraVideos !== false,
    retentionCleanupEnabled: value.retentionCleanupEnabled === true,
    retentionDays: value.retentionDays === undefined
      ? defaultRetentionDays
      : interval(value.retentionDays, 1, maxRetentionDays, '完结保留天数'),
    retentionCheckTime: parseRetentionCheckTime(value.retentionCheckTime),
  };
  return { settings, blockedWords };
}

/** 保留已有订阅游标标识，上游未给 UID 时使用唯一的根目录名称。 */
export function rssDownloadFeedId(feed: Pick<RssItem, 'uid' | 'name'>): string {
  return typeof feed.uid === 'string' && feed.uid.trim() ? feed.uid : 'rss-name:' + feed.name;
}

/** 规范化携带动态时间戳与签名（如 M-Team dlv2?sign=...&t=...&tid=...）的种子地址；含固定 passkey 且无时间戳 t 的静态链接原样保留。 */
export function canonicalTorrentUrl(rawUrl: string | null | undefined): string | null {
  if (typeof rawUrl !== 'string') return null;
  const trimmed = rawUrl.trim();
  if (!trimmed) return null;
  if (!/^https?:\/\//iu.test(trimmed)) return trimmed;
  const parsed = URL.parse(trimmed);
  if (!parsed) return trimmed;
  const hasStableTorrentId = Boolean(parsed.searchParams.get('tid')?.trim() || parsed.searchParams.get('id')?.trim());
  const hasPasskey = Boolean(parsed.searchParams.get('passkey')?.trim());
  const hasDynamicSignature = parsed.searchParams.has('t') || (parsed.searchParams.has('sign') && !hasPasskey);
  if (!hasStableTorrentId || !hasDynamicSignature) return trimmed;
  parsed.searchParams.delete('t');
  parsed.searchParams.delete('sign');
  parsed.searchParams.sort();
  return parsed.toString();
}

/** 提取动态签名种子链接的固定前缀（如 "https://rss.m-team.cc/api/rss/dlv2?"），供数据库前缀索引高效查重。 */
export function dynamicTorrentUrlPrefix(rawUrl: string | null | undefined): string | null {
  if (typeof rawUrl !== 'string' || !/^https?:\/\//iu.test(rawUrl.trim())) return null;
  const trimmed = rawUrl.trim();
  const canonical = canonicalTorrentUrl(trimmed);
  if (!canonical || canonical === trimmed) return null;
  const parsed = URL.parse(trimmed);
  return parsed ? `${parsed.origin}${parsed.pathname}?` : null;
}

export const dynamicSignatureMaxAgeMs = 270_000;

/** 提取动态签名种子链接中的签发时间戳（毫秒），非动态签名或未携带合法 t 参数时返回 null。 */
export function parseDynamicTorrentIssuedAtMs(rawUrl: string | null | undefined): number | null {
  if (typeof rawUrl !== 'string' || !dynamicTorrentUrlPrefix(rawUrl)) return null;
  const parsed = URL.parse(rawUrl.trim());
  const rawT = parsed?.searchParams.get('t')?.trim() ?? '';
  if (!/^\d{9,13}$/u.test(rawT)) return null;
  const num = Number(rawT);
  if (!Number.isFinite(num) || num <= 0) return null;
  return rawT.length >= 13 ? num : num * 1000;
}

/** 判断动态签名种子链接是否已超出 4 分 30 秒有效期（预留 30 秒安全余量适配 M-Team 5 分钟签名窗口；静态 Passkey 链接与磁力链接恒返回 false）。 */
export function isDynamicTorrentUrlExpired(
  rawUrl: string | null | undefined,
  lastSyncedAt?: Date | string | number | null,
  nowMs = Date.now(),
): boolean {
  if (typeof rawUrl !== 'string' || !dynamicTorrentUrlPrefix(rawUrl)) return false;
  const issuedMs = parseDynamicTorrentIssuedAtMs(rawUrl);
  if (issuedMs !== null) {
    return nowMs - issuedMs >= dynamicSignatureMaxAgeMs;
  }
  const syncedMs = lastSyncedAt instanceof Date
    ? lastSyncedAt.getTime()
    : typeof lastSyncedAt === 'number'
      ? lastSyncedAt
      : typeof lastSyncedAt === 'string'
        ? Date.parse(lastSyncedAt)
        : Number.NaN;
  if (!Number.isFinite(syncedMs)) return true;
  return nowMs - syncedMs >= dynamicSignatureMaxAgeMs;
}

/** 在记录既有动态链接与本地文章缓存链接之间选取签发时间更新的一条（纯本地比较，不发网络请求）。 */
export function pickFresherDynamicTorrentUrl(storedUrl: string, cachedUrl: string | null | undefined): string {
  const trimmedCached = typeof cachedUrl === 'string' ? cachedUrl.trim() : '';
  if (!trimmedCached) return storedUrl;
  const storedIssued = parseDynamicTorrentIssuedAtMs(storedUrl);
  const cachedIssued = parseDynamicTorrentIssuedAtMs(trimmedCached);
  if (storedIssued !== null && cachedIssued !== null) {
    return cachedIssued >= storedIssued ? trimmedCached : storedUrl;
  }
  return trimmedCached;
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

/** 规范媒体类型，缺省兼容剧集记录。 */
export function rssMediaType(value?: RssMediaType | null): RssMediaType {
  if (value === 'av') return 'av';
  if (value === 'movie') return 'movie';
  if (value === 'variety') return 'variety';
  return 'series';
}

/** 判断单条下载规则是否显式选中了指定根目录订阅源（优先核对 uid，重建变更时回退核对订阅名）。 */
export function ruleMatchesFeed(rule: Pick<EvaluableDownloadRule, 'feeds'>, feed: { uid: string; name: string }): boolean {
  if (!Array.isArray(rule.feeds) || !rule.feeds.length) return false;
  return rule.feeds.some(entry => entry.uid === feed.uid || entry.name === feed.name);
}

/** 检查全局公共屏蔽词（区分大小写子串匹配）。 */
export function findGlobalBlockedWord(title: string, options: TechnicalOption[]): string | null {
  const matched = options.find(option => option.enabled && option.category === 'blockedWord' && title.includes(option.value));
  return matched?.value ?? null;
}

/** 检查单条规则在原始标题层面的附加屏蔽词与必含关键词；通过返回 null，否则返回跳过理由。 */
function checkRuleTitleKeywords(title: string, rule: Pick<EvaluableDownloadRule, 'name' | 'blockedWords' | 'requiredKeywords'>): string | null {
  const hitBlocked = (rule.blockedWords ?? []).find(word => word && title.includes(word));
  if (hitBlocked) return `命中规则「${rule.name}」屏蔽词 ${hitBlocked}`;
  const required = (rule.requiredKeywords ?? []).filter(Boolean);
  if (required.length > 0 && !required.some(word => title.includes(word))) {
    return `未命中规则「${rule.name}」必含关键词（${required.join(' / ')}）`;
  }
  return null;
}

/** 在调用标题解析（特别是 DeepSeek AI）之前做零成本前置过滤，消除无匹配可能文章的无效识别开销。 */
export function preFilterCandidateBeforeInspect(
  candidate: RssDownloadCandidate,
  rules: EvaluableDownloadRule[],
  options: TechnicalOption[],
  evalOptions?: { ignoreRuleEnabled?: boolean },
): RssDownloadDecision | null {
  const { title, category } = candidate.article;
  const globalBlocked = findGlobalBlockedWord(title, options);
  if (globalBlocked) {
    return { ...candidate, status: 'blocked', reason: '命中公共屏蔽词 ' + globalBlocked };
  }

  const feedRules = rules.filter(rule => (evalOptions?.ignoreRuleEnabled || rule.enabled) && ruleMatchesFeed(rule, candidate.feed));
  if (!feedRules.length) {
    return { ...candidate, status: 'filtered', reason: '当前订阅源未绑定任何已启用规则' };
  }

  const firstTitleReasonByRule: string[] = [];
  const titleEligibleRules = feedRules.filter(rule => {
    const reason = checkRuleTitleKeywords(title, rule);
    if (reason) {
      firstTitleReasonByRule.push(reason);
      return false;
    }
    return true;
  });
  if (!titleEligibleRules.length) {
    return { ...candidate, status: 'filtered', reason: firstTitleReasonByRule[0] ?? '未满足任何启用规则的关键词条件' };
  }

  const isAdult = isAdultRssItem(title, category);
  if (isAdult && !titleEligibleRules.some(rule => rule.resourceTypes.includes('av'))) {
    return { ...candidate, status: 'filtered', reason: '当前订阅源无启用的成人(AV)下载规则' };
  }
  if (!isAdult && titleEligibleRules.every(rule => rule.resourceTypes.length === 1 && rule.resourceTypes[0] === 'av')) {
    return { ...candidate, status: 'filtered', reason: '非成人(AV)资源，已跳过成人规则' };
  }
  return null;
}

/** 基于单条规则保存的 selectedOptions 数组顺序计算候选文章的五维技术参数顺位（下标越小越优先；未限制类别并列记为 0）。 */
export function computeRuleSpecPriority(
  analysis: RssTitleAnalysis,
  selectedOptions: RssRuleSelectedOptions | undefined,
  options: TechnicalOption[],
): number[] {
  const selected = selectedOptions ?? {};
  return technicalCategories.map(category => {
    const orderedValues = selected[category] ?? [];
    if (!orderedValues.length) return 0;
    const actual = category === 'dynamicRange'
      ? analysis.dynamicRanges
      : analysis[category] ? [analysis[category]] : [];
    if (!actual.length) return Number.MAX_SAFE_INTEGER;
    for (let idx = 0; idx < orderedValues.length; idx++) {
      const selectedValue = orderedValues[idx];
      const dictOption = options.find(option => option.category === category && option.value === selectedValue);
      const aliases = dictOption
        ? [dictOption.value, dictOption.displayName, ...dictOption.aliases].filter(Boolean)
        : [selectedValue];
      const hit = aliases.some(alias =>
        actual.some(token => canonicalSpec(category, alias) === canonicalSpec(category, token)),
      );
      if (hit) return idx;
    }
    return Number.MAX_SAFE_INTEGER;
  });
}

/** 核对候选文章的技术规格是否满足某条规则勾选的 selectedOptions（同类 OR、跨已选类 AND、未选类不限）。 */
function checkRuleSelectedOptions(
  analysis: RssTitleAnalysis,
  rule: Pick<EvaluableDownloadRule, 'name' | 'selectedOptions'>,
  options: TechnicalOption[],
): string | null {
  const selected = rule.selectedOptions ?? {};
  for (const category of technicalCategories) {
    const allowedValues = selected[category] ?? [];
    if (!allowedValues.length) continue;
    const actual = category === 'dynamicRange' ? analysis.dynamicRanges : analysis[category] ? [analysis[category]] : [];
    if (!actual.length) return `缺少规则「${rule.name}」要求的${labels[category]}`;
    const allowedSet = new Set(allowedValues);
    const matched = options.some(option =>
      option.category === category
      && allowedSet.has(option.value)
      && [option.value, option.displayName, ...option.aliases].filter(Boolean)
        .some(alias => actual.some(token => canonicalSpec(category, alias) === canonicalSpec(category, token))),
    );
    if (!matched) return `${labels[category]}不在规则「${rule.name}」已选范围内`;
  }
  return null;
}

/** 按规则优先级（sortOrder 升序）评估已识别文章，首条命中即归属，并保留全部命中规则快照供媒体库亲和续追。 */
export function evaluateRssCandidateWithRules(
  candidate: RssDownloadCandidate,
  rules: EvaluableDownloadRule[],
  options: TechnicalOption[],
  categories: string[],
  evalOptions?: { ignoreRuleEnabled?: boolean },
): RssDownloadDecision {
  const preFiltered = preFilterCandidateBeforeInspect(candidate, rules, options, evalOptions);
  if (preFiltered) return preFiltered;

  const { article, analysis } = candidate;
  if (!hasRssTorrent(article)) {
    return { ...candidate, status: 'needs_review', reason: '文章缺少可用种子地址' };
  }
  if (!analysis || analysis.parseStatus !== 'parsed') {
    return { ...candidate, status: 'needs_review', reason: analysis?.parseError ?? '标题待人工确认' };
  }

  const mediaType = rssMediaType(analysis.mediaType);
  let startYear: number | null = null;

  if (mediaType === 'av') {
    if (!analysis.name?.trim()) {
      return { ...candidate, status: 'needs_review', reason: '成人(AV)标题未提取到明确番号，跳过下载' };
    }
  } else {
    if (!analysis.name && !analysis.nameZh) {
      return { ...candidate, status: 'needs_review', reason: '无法确认作品名称' };
    }
    const yearBounds = parseReleaseYearBounds(analysis.releaseYear);
    if (!yearBounds) {
      return { ...candidate, status: 'needs_review', reason: '标题缺少明确的发行年份，不允许自动入库' };
    }
    startYear = yearBounds[0];
    if (mediaType === 'movie') {
      if (analysis.seasonNumber !== null || analysis.episodes !== '' || analysis.isSeasonPackCandidate) {
        return { ...candidate, status: 'needs_review', reason: '电影识别结果包含季集冲突，待人工核对' };
      }
    } else {
      const typeLabel = mediaType === 'variety' ? '综艺' : '剧集';
      if (yearBounds.length > 1) {
        return { ...candidate, status: 'needs_review', reason: `${typeLabel}不支持跨年年份区间，待人工核对` };
      }
      const normalizedSeason = analysis.seasonNumber === null ? null : normalizeSeasons(analysis.seasonNumber);
      if (!normalizedSeason) {
        return { ...candidate, status: 'needs_review', reason: '无法确认剧集季号' };
      }
      const multiSeason = normalizedSeason.includes(',');
      if (!analysis.isSeasonPackCandidate && !multiSeason && !analysis.episodes) {
        return { ...candidate, status: 'needs_review', reason: '无法确认分集范围' };
      }
    }
  }

  const feedRules = rules
    .filter(rule => (evalOptions?.ignoreRuleEnabled || rule.enabled) && ruleMatchesFeed(rule, candidate.feed))
    .sort((a, b) => a.sortOrder - b.sortOrder);

  const matchedRules: RssMatchedRuleSnapshot[] = [];
  let firstRejectReason = '未命中任何已启用规则';
  let recordedFirstReason = false;
  const recordReject = (reason: string) => {
    if (!recordedFirstReason) {
      firstRejectReason = reason;
      recordedFirstReason = true;
    }
  };

  const typeLabelMap: Record<RssMediaType, string> = {
    series: '剧集',
    variety: '综艺',
    movie: '电影',
    av: '成人(AV)',
  };

  for (const rule of feedRules) {
    const keywordReason = checkRuleTitleKeywords(article.title, rule);
    if (keywordReason) {
      recordReject(keywordReason);
      continue;
    }
    if (!rule.resourceTypes.includes(mediaType)) {
      recordReject(`资源类型「${typeLabelMap[mediaType]}」不在规则「${rule.name}」允许范围内`);
      continue;
    }
    if (mediaType !== 'av' && rule.minReleaseYear !== null && startYear !== null && startYear < rule.minReleaseYear) {
      recordReject(`发行年份 ${analysis.releaseYear} 早于规则「${rule.name}」最低年份 ${rule.minReleaseYear}`);
      continue;
    }
    const specReason = checkRuleSelectedOptions(analysis, rule, options);
    if (specReason) {
      recordReject(specReason);
      continue;
    }
    matchedRules.push({
      ruleId: rule.id,
      ruleName: rule.name,
      ruleSortOrder: rule.sortOrder,
      jellyfinLibraryId: rule.jellyfinLibraryId,
      jellyfinLibraryName: rule.jellyfinLibraryName,
      qbCategory: rule.qbCategory,
      varietyMode: rule.varietyMode,
      specPriority: computeRuleSpecPriority(analysis, rule.selectedOptions, options),
    });
  }

  if (!matchedRules.length) {
    return { ...candidate, status: 'filtered', reason: firstRejectReason };
  }

  const winner = matchedRules[0];
  const priority = winner.specPriority;
  if (!categories.includes(winner.qbCategory)) {
    return {
      ...candidate,
      status: 'category_unavailable',
      reason: `规则「${winner.ruleName}」关联的 qBittorrent 分类「${winner.qbCategory}」不存在`,
      category: winner.qbCategory,
      ruleId: winner.ruleId,
      ruleName: winner.ruleName,
      ruleSortOrder: winner.ruleSortOrder,
      jellyfinLibraryId: winner.jellyfinLibraryId,
      jellyfinLibraryName: winner.jellyfinLibraryName,
      varietyMode: winner.varietyMode,
      matchedRules,
      priority,
    };
  }

  return {
    ...candidate,
    status: 'matched',
    reason: `命中规则「${winner.ruleName}」`,
    category: winner.qbCategory,
    ruleId: winner.ruleId,
    ruleName: winner.ruleName,
    ruleSortOrder: winner.ruleSortOrder,
    jellyfinLibraryId: winner.jellyfinLibraryId,
    jellyfinLibraryName: winner.jellyfinLibraryName,
    varietyMode: winner.varietyMode,
    matchedRules,
    priority,
  };
}

/** 比较同批命中候选项优先级：整季包优先 → 实际生效规则 sortOrder → 生效规则 selectedOptions 保存数组顺序优先级 → 发布时间。 */
function compareMatchedDecisions(a: RssDownloadDecision, b: RssDownloadDecision): number {
  const seasonOrder = Number(Boolean(b.analysis?.isSeasonPackCandidate)) - Number(Boolean(a.analysis?.isSeasonPackCandidate));
  if (seasonOrder !== 0) return seasonOrder;
  const ruleOrder = (a.ruleSortOrder ?? Number.MAX_SAFE_INTEGER) - (b.ruleSortOrder ?? Number.MAX_SAFE_INTEGER);
  if (ruleOrder !== 0) return ruleOrder;
  for (let i = 0; i < technicalCategories.length; i++) {
    const difference = (a.priority?.[i] ?? Number.MAX_SAFE_INTEGER) - (b.priority?.[i] ?? Number.MAX_SAFE_INTEGER);
    if (difference !== 0) return difference;
  }
  const published = (Date.parse(b.article.date ?? '') || 0) - (Date.parse(a.article.date ?? '') || 0);
  return published !== 0 ? published : a.article.id.localeCompare(b.article.id);
}

/** 判断两个媒体记录是否指向同一部作品（中文名或忽略大小写的英文名匹配）。 */
function sameWork(
  a: Pick<RssMedia, 'name' | 'nameZh'> & { type?: RssMediaType },
  b: Pick<RssTitleAnalysis, 'name' | 'nameZh'>,
): boolean {
  if ((a.type ?? 'series') === 'av') {
    return Boolean(a.name && b.name && a.name.trim().toUpperCase() === b.name.trim().toUpperCase());
  }
  const chinese = a.nameZh?.trim() && b.nameZh?.trim() ? a.nameZh.trim() === b.nameZh.trim() : null;
  const english = a.name?.trim() && b.name?.trim() ? a.name.trim().toLowerCase() === b.name.trim().toLowerCase() : null;
  return Boolean(chinese ?? english);
}

/** 判断候选作品是否命中已屏蔽媒体：类型一致、中/英文名满足其一（AV 按番号精确比对）；剧集比对季号交集与年份，电影比对片名与兼容年份。 */
export function matchesBlockedRssMedia(
  row: Pick<RssMedia, 'status' | 'name' | 'nameZh' | 'seasonNumber' | 'releaseYear'> & { type?: RssMediaType },
  analysis: Pick<RssTitleAnalysis, 'mediaType' | 'name' | 'nameZh' | 'seasonNumber' | 'releaseYear'>,
): boolean {
  if (row.status !== 'blocked') return false;
  const rowType = rssMediaType(row.type);
  const analysisType = rssMediaType(analysis.mediaType);
  if (rowType !== analysisType) return false;
  if (rowType === 'av') {
    return Boolean(row.name && analysis.name && row.name.trim().toUpperCase() === analysis.name.trim().toUpperCase());
  }
  const english = Boolean(row.name && analysis.name && row.name.trim().toLowerCase() === analysis.name.trim().toLowerCase());
  const chinese = Boolean(row.nameZh && analysis.nameZh && row.nameZh.trim() === analysis.nameZh.trim());
  if (!english && !chinese) return false;
  if (rowType === 'movie') {
    if (isMovieCollectionYear(row.releaseYear) !== isMovieCollectionYear(analysis.releaseYear)) return false;
    const normalizedRowYear = normalizeReleaseYear(row.releaseYear);
    const normalizedAnalysisYear = normalizeReleaseYear(analysis.releaseYear);
    return normalizedRowYear === null || normalizedAnalysisYear === null || normalizedRowYear === normalizedAnalysisYear;
  }
  if (analysis.seasonNumber === null) return false;
  const overlap = overlappingSeasons(row.seasonNumber, analysis.seasonNumber);
  if (!overlap.length) return false;
  const allLaterSeasons = overlap.every(season => season > 1);
  if (!allLaterSeasons && row.releaseYear !== null && analysis.releaseYear !== null && row.releaseYear !== analysis.releaseYear) {
    return false;
  }
  return true;
}

/** 在同类型同季（或同电影/同番号）候选中识别唯一媒体，多个不相容结果留待人工确认。 */
export function resolveRssMedia(
  media: RssMedia[],
  analysis: Pick<RssTitleAnalysis, 'mediaType' | 'name' | 'nameZh' | 'seasonNumber' | 'releaseYear'>,
): RssMedia | 'ambiguous' | null {
  const analysisType = rssMediaType(analysis.mediaType);
  if (analysisType === 'av') {
    const code = analysis.name?.trim().toUpperCase();
    if (!code) return null;
    const matches = media.filter(row => rssMediaType(row.type) === 'av' && row.name?.trim().toUpperCase() === code);
    return matches.length > 1 ? 'ambiguous' : matches[0] ?? null;
  }
  if (analysisType !== 'movie' && analysis.seasonNumber === null) return null;
  const normalizedSeason = analysisType === 'movie' ? '' : normalizeSeasons(analysis.seasonNumber!);
  if (normalizedSeason === null) return null;
  const normalizedAnalysisYear = normalizeReleaseYear(analysis.releaseYear);
  const collectionCandidate = analysisType === 'movie' && isMovieCollectionYear(normalizedAnalysisYear);
  const matches = media.filter(row => {
    const rowType = rssMediaType(row.type);
    if (rowType !== analysisType) return false;
    if (rowType !== 'movie' && row.seasonNumber !== normalizedSeason) return false;
    if (!sameWork(row, analysis)) return false;
    if (collectionCandidate) return normalizeReleaseYear(row.releaseYear) === normalizedAnalysisYear;
    if (rowType === 'movie' && isMovieCollectionYear(row.releaseYear)) return false;
    return row.releaseYear === null || analysis.releaseYear === null || row.releaseYear === analysis.releaseYear;
  });
  if (matches.length <= 1) return matches[0] ?? null;
  if (analysis.nameZh) {
    const exact = matches.filter(row => row.nameZh === analysis.nameZh && row.releaseYear === analysis.releaseYear);
    if (exact.length === 1) return exact[0];
  }
  return 'ambiguous';
}

/** 判断同一作品是否有任何交集季已经处于完结（含全集记录）状态。 */
function hasEndedSeasonOverlap(
  media: RssMedia[],
  analysis: Pick<RssTitleAnalysis, 'mediaType' | 'name' | 'nameZh' | 'seasonNumber' | 'releaseYear'>,
): boolean {
  const analysisType = rssMediaType(analysis.mediaType);
  if (analysisType === 'movie' || analysisType === 'av' || analysis.seasonNumber === null) return false;
  return media.some(row =>
    rssMediaType(row.type) === analysisType
    && row.isEnded
    && sameWork(row, analysis)
    && seasonsOverlap(row.seasonNumber, analysis.seasonNumber!)
    && (row.releaseYear === null || analysis.releaseYear === null || row.releaseYear === analysis.releaseYear),
  );
}

/** 按既有作品归属规则（rss_media.rule_id -> rule）校验媒体库亲和；既有作品续追时沿用其所属规则当前的 qbCategory。 */
function selectAffinityRule(
  decision: RssDownloadDecision,
  existingIdentity: RssMedia | null,
  rulesById?: Map<string, RuleAffinityMeta>,
): RssMatchedRuleSnapshot | null {
  const fallback: RssMatchedRuleSnapshot | null = decision.ruleId && decision.category
    ? {
      ruleId: decision.ruleId,
      ruleName: decision.ruleName ?? '',
      ruleSortOrder: decision.ruleSortOrder ?? 100,
      jellyfinLibraryId: decision.jellyfinLibraryId ?? '',
      jellyfinLibraryName: decision.jellyfinLibraryName ?? '',
      qbCategory: decision.category,
      varietyMode: decision.varietyMode ?? defaultVarietyMode,
      specPriority: decision.priority,
    }
    : null;
  const candidates = decision.matchedRules?.length ? decision.matchedRules : fallback ? [fallback] : [];
  if (!candidates.length) return null;
  const boundRule = existingIdentity?.ruleId ? rulesById?.get(existingIdentity.ruleId) : undefined;
  const boundLibraryId = boundRule?.jellyfinLibraryId?.trim() ?? '';
  if (!boundLibraryId) return candidates[0];
  const matched = candidates.find(rule => rule.jellyfinLibraryId === boundLibraryId);
  if (!matched) return null;
  return {
    ...matched,
    qbCategory: boundRule?.qbCategory || matched.qbCategory,
  };
}

/** 结合已有下载记录去重、基于 rss_media.rule_id -> rule 实时派生媒体库亲和并生成待入库计划（含动态签名候选 URL 自动刷新）。 */
export function planRssDownloads(
  decisions: RssDownloadDecision[],
  media: RssMedia[],
  existing: ExistingDownload[],
  knownUrls: string[] = [],
  availableCategories?: string[],
  rulesById?: Map<string, RuleAffinityMeta>,
) {
  const outcomes = new Map<RssDownloadDecision, RssDownloadDecision>();
  const pending: PendingDownload[] = [];
  const pendingMedia: RssMedia[] = [];
  const updatedMedia = new Map<string, RssMedia>();
  const refreshedCandidates: Array<{ id: string; torrentURL: string }> = [];
  const identities = media.map(row => ({ ...row, type: rssMediaType(row.type) }));

  const canonicalKnownUrls = new Set<string>();
  const candidateRowByCanonicalUrl = new Map<string, ExistingDownload>();
  for (const row of existing) {
    if (row.status === 'skipped') continue;
    const canonical = canonicalTorrentUrl(row.torrentURL);
    if (canonical) {
      canonicalKnownUrls.add(canonical);
      if (row.status === 'candidate' && row.id) candidateRowByCanonicalUrl.set(canonical, row);
    }
  }
  for (const url of knownUrls) {
    const canonical = canonicalTorrentUrl(url);
    if (canonical) canonicalKnownUrls.add(canonical);
  }

  const episodesByMedia = new Map<string, Set<string>>();
  const candidateSeasonMediaIds = new Set<string>();
  const singleWorkDownloaded = new Set<string>();
  for (const row of existing) {
    if (row.status === 'skipped') continue;
    if (row.type === 'movie' || row.type === 'av') {
      singleWorkDownloaded.add(row.mediaId);
      continue;
    }
    if (row.type === 'season' && row.status === 'candidate') {
      candidateSeasonMediaIds.add(row.mediaId);
      continue;
    }
    if (row.type !== 'episode') continue;
    const set = episodesByMedia.get(row.mediaId) ?? new Set<string>();
    row.episodes.split(',').filter(Boolean).forEach(episode => set.add(episode));
    episodesByMedia.set(row.mediaId, set);
  }

  // 对已入库且归属明确媒体库的作品，排序阶段预先按实际生效的亲和规则及其 selectedOptions 数组顺序计算优先级。
  const effectiveSortView = (decision: RssDownloadDecision): RssDownloadDecision => {
    if (!decision.analysis) return decision;
    const identity = resolveRssMedia(identities, decision.analysis);
    if (!identity || identity === 'ambiguous') return decision;
    const affinityRule = selectAffinityRule(decision, identity, rulesById);
    if (!affinityRule) return { ...decision, ruleSortOrder: Number.MAX_SAFE_INTEGER };
    return {
      ...decision,
      ruleSortOrder: affinityRule.ruleSortOrder,
      priority: affinityRule.specPriority ?? decision.priority,
    };
  };

  const matched = decisions
    .filter(decision => decision.status === 'matched')
    .sort((a, b) => compareMatchedDecisions(effectiveSortView(a), effectiveSortView(b)));
  for (const decision of matched) {
    const { analysis, article, feed } = decision;
    if (!analysis || !article.torrentURL) continue;
    const canonicalUrl = canonicalTorrentUrl(article.torrentURL) ?? article.torrentURL;
    const description = cleanRssDescription(article.description);
    const mediaType = rssMediaType(analysis.mediaType);

    if (canonicalKnownUrls.has(canonicalUrl)) {
      const staleCandidate = candidateRowByCanonicalUrl.get(canonicalUrl);
      if (staleCandidate?.id && staleCandidate.torrentURL !== article.torrentURL) {
        refreshedCandidates.push({ id: staleCandidate.id, torrentURL: article.torrentURL });
      }
      outcomes.set(decision, { ...decision, status: 'duplicate', reason: '该种子地址已存在下载记录' });
      continue;
    }

    if (mediaType === 'av') {
      const code = analysis.name?.trim().toUpperCase();
      if (!code) continue;
      const normalizedAnalysis: RssTitleAnalysis = {
        ...analysis,
        mediaType: 'av',
        name: code,
        nameZh: null,
        releaseYear: null,
        seasonNumber: null,
        episodes: '',
        isSeasonPackCandidate: false,
      };
      if (identities.some(row => matchesBlockedRssMedia(row, normalizedAnalysis))) {
        outcomes.set(decision, { ...decision, status: 'blocked', reason: '媒体已屏蔽，禁止再入库' });
        continue;
      }
      let identity = resolveRssMedia(identities, normalizedAnalysis);
      if (identity === 'ambiguous') {
        outcomes.set(decision, { ...decision, status: 'needs_review', reason: '存在多条相同番号记录，待人工核对' });
        continue;
      }
      if (identity && (identity.isEnded || singleWorkDownloaded.has(identity.id))) {
        outcomes.set(decision, { ...decision, status: 'duplicate', reason: '该番号已有下载记录' });
        continue;
      }
      const activeRule = selectAffinityRule(decision, identity, rulesById);
      if (!activeRule) {
        const boundRule = identity?.ruleId ? rulesById?.get(identity.ruleId) : undefined;
        outcomes.set(decision, {
          ...decision,
          status: 'filtered',
          reason: `该番号已绑定媒体库「${boundRule?.jellyfinLibraryName || boundRule?.jellyfinLibraryId || '其他媒体库'}」，跳过跨库规则`,
        });
        continue;
      }
      if (availableCategories && !availableCategories.includes(activeRule.qbCategory)) {
        outcomes.set(decision, {
          ...decision,
          status: 'category_unavailable',
          reason: `规则「${activeRule.ruleName}」关联的 qBittorrent 分类「${activeRule.qbCategory}」不存在`,
          category: activeRule.qbCategory,
          ruleId: activeRule.ruleId,
          ruleName: activeRule.ruleName,
          jellyfinLibraryId: activeRule.jellyfinLibraryId,
          jellyfinLibraryName: activeRule.jellyfinLibraryName,
        });
        continue;
      }
      if (!identity) {
        identity = {
          id: randomUUID(),
          type: 'av',
          name: code,
          nameZh: null,
          releaseYear: null,
          seasonNumber: '',
          isEnded: true,
          createdAt: null,
          endedAt: null,
          status: 'active',
          statusUpdatedAt: null,
          cleanupNote: null,
          mixedDir: null,
          rootDir: null,
          description,
          ruleId: activeRule.ruleId,
        };
        identities.push(identity);
        pendingMedia.push(identity);
      } else {
        identity.description ??= description;
        identity.isEnded = true;
        updatedMedia.set(identity.id, identity);
      }
      singleWorkDownloaded.add(identity.id);
      const reason = `命中规则「${activeRule.ruleName}」，提取番号 ${code}，默认全文件下载`;
      const row: PendingDownload = {
        mediaId: identity.id,
        type: 'av',
        episodes: '',
        title: article.title,
        rssName: feed.name,
        rssLink: article.link ?? null,
        torrentURL: article.torrentURL,
        torrentHash: null,
        reason,
        source: 'rss',
        status: 'pending',
        message: null,
        torrentFiles: null,
      };
      canonicalKnownUrls.add(canonicalUrl);
      pending.push(row);
      outcomes.set(decision, {
        ...decision,
        category: activeRule.qbCategory,
        ruleId: activeRule.ruleId,
        ruleName: activeRule.ruleName,
        ruleSortOrder: activeRule.ruleSortOrder,
        jellyfinLibraryId: activeRule.jellyfinLibraryId,
        jellyfinLibraryName: activeRule.jellyfinLibraryName,
        priority: activeRule.specPriority ?? decision.priority,
        reason,
        episodes: '',
      });
      continue;
    }

    const normalizedYear = normalizeReleaseYear(analysis.releaseYear);
    if (!normalizedYear) continue;

    if (mediaType === 'movie') {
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
      if (identity && (identity.isEnded || singleWorkDownloaded.has(identity.id))) {
        outcomes.set(decision, { ...decision, status: 'duplicate', reason: '该电影已有下载记录' });
        continue;
      }
      const activeRule = selectAffinityRule(decision, identity, rulesById);
      if (!activeRule) {
        const boundRule = identity?.ruleId ? rulesById?.get(identity.ruleId) : undefined;
        outcomes.set(decision, {
          ...decision,
          status: 'filtered',
          reason: `该电影已绑定媒体库「${boundRule?.jellyfinLibraryName || boundRule?.jellyfinLibraryId || '其他媒体库'}」，跳过跨库规则`,
        });
        continue;
      }
      if (availableCategories && !availableCategories.includes(activeRule.qbCategory)) {
        outcomes.set(decision, {
          ...decision,
          status: 'category_unavailable',
          reason: `规则「${activeRule.ruleName}」关联的 qBittorrent 分类「${activeRule.qbCategory}」不存在`,
          category: activeRule.qbCategory,
          ruleId: activeRule.ruleId,
          ruleName: activeRule.ruleName,
          jellyfinLibraryId: activeRule.jellyfinLibraryId,
          jellyfinLibraryName: activeRule.jellyfinLibraryName,
        });
        continue;
      }
      if (!identity) {
        identity = {
          id: randomUUID(),
          type: 'movie',
          name: normalizedAnalysis.name,
          nameZh: normalizedAnalysis.nameZh,
          releaseYear: normalizedAnalysis.releaseYear,
          seasonNumber: '',
          isEnded: true,
          createdAt: null,
          endedAt: null,
          status: 'active',
          statusUpdatedAt: null,
          cleanupNote: null,
          mixedDir: null,
          rootDir: null,
          description,
          ruleId: activeRule.ruleId,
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
      singleWorkDownloaded.add(identity.id);
      const reason = `命中规则「${activeRule.ruleName}」，电影默认全下载`;
      const row: PendingDownload = {
        mediaId: identity.id,
        type: 'movie',
        episodes: '',
        title: article.title,
        rssName: feed.name,
        rssLink: article.link ?? null,
        torrentURL: article.torrentURL,
        torrentHash: null,
        reason,
        source: 'rss',
        status: 'pending',
        message: null,
        torrentFiles: null,
      };
      canonicalKnownUrls.add(canonicalUrl);
      pending.push(row);
      outcomes.set(decision, {
        ...decision,
        category: activeRule.qbCategory,
        ruleId: activeRule.ruleId,
        ruleName: activeRule.ruleName,
        ruleSortOrder: activeRule.ruleSortOrder,
        jellyfinLibraryId: activeRule.jellyfinLibraryId,
        jellyfinLibraryName: activeRule.jellyfinLibraryName,
        priority: activeRule.specPriority ?? decision.priority,
        reason,
        episodes: '',
      });
      continue;
    }

    if (analysis.seasonNumber === null) continue;
    const normalizedSeason = normalizeSeasons(analysis.seasonNumber);
    if (!normalizedSeason) continue;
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
    const activeRule = selectAffinityRule(decision, identity, rulesById);
    if (!activeRule) {
      const boundRule = identity?.ruleId ? rulesById?.get(identity.ruleId) : undefined;
      outcomes.set(decision, {
        ...decision,
        status: 'filtered',
        reason: `该作品已绑定媒体库「${boundRule?.jellyfinLibraryName || boundRule?.jellyfinLibraryId || '其他媒体库'}」，跳过跨库规则「${decision.ruleName ?? ''}」`,
      });
      continue;
    }
    if (availableCategories && !availableCategories.includes(activeRule.qbCategory)) {
      outcomes.set(decision, {
        ...decision,
        status: 'category_unavailable',
        reason: `规则「${activeRule.ruleName}」关联的 qBittorrent 分类「${activeRule.qbCategory}」不存在`,
        category: activeRule.qbCategory,
        ruleId: activeRule.ruleId,
        ruleName: activeRule.ruleName,
        jellyfinLibraryId: activeRule.jellyfinLibraryId,
        jellyfinLibraryName: activeRule.jellyfinLibraryName,
      });
      continue;
    }
    if (identity?.isEnded || hasEndedSeasonOverlap(identities, normalizedAnalysis)) {
      outcomes.set(decision, { ...decision, status: 'deferred', reason: '同一季已有全集下载记录' });
      continue;
    }
    const varietyMode = activeRule.varietyMode ?? defaultVarietyMode;
    const isUnfollowedVariety = mediaType === 'variety' && (!identity || identity.status === 'candidate');
    if (isUnfollowedVariety && varietyMode === 'ignore') {
      outcomes.set(decision, { ...decision, status: 'filtered', reason: `规则「${activeRule.ruleName}」已配置忽略未追更综艺` });
      continue;
    }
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
      identity = {
        id: randomUUID(),
        type: mediaType,
        name: normalizedAnalysis.name,
        nameZh: normalizedAnalysis.nameZh,
        releaseYear: normalizedAnalysis.releaseYear,
        seasonNumber: normalizedSeason,
        isEnded: false,
        createdAt: null,
        endedAt: null,
        status: collectAsCandidate ? 'candidate' : 'active',
        statusUpdatedAt: null,
        cleanupNote: null,
        mixedDir: null,
        rootDir: null,
        description,
        ruleId: activeRule.ruleId,
      };
      identities.push(identity);
      pendingMedia.push(identity);
    } else if (
      (!collectAsCandidate && normalizedAnalysis.isSeasonPackCandidate)
      || (!identity.name && normalizedAnalysis.name)
      || (!identity.nameZh && normalizedAnalysis.nameZh)
      || (identity.releaseYear === null && normalizedAnalysis.releaseYear !== null)
      || (!identity.description && description)
    ) {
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
      ? `命中规则「${activeRule.ruleName}」，新综艺收录待追更（${normalizedAnalysis.isSeasonPackCandidate ? '整季候选' : '期号 ' + episodes}）`
      : `命中规则「${activeRule.ruleName}」，${normalizedAnalysis.isSeasonPackCandidate ? '整季候选，待核对文件' : '待下载集号 ' + episodes}`;
    const row: PendingDownload = {
      mediaId: identity.id,
      type: normalizedAnalysis.isSeasonPackCandidate ? 'season' : 'episode',
      episodes,
      title: article.title,
      rssName: feed.name,
      rssLink: article.link ?? null,
      torrentURL: article.torrentURL,
      torrentHash: null,
      reason,
      source: 'rss',
      status: collectAsCandidate ? 'candidate' : 'pending',
      message: null,
      torrentFiles: null,
    };
    canonicalKnownUrls.add(canonicalUrl);
    pending.push(row);
    outcomes.set(decision, {
      ...decision,
      status: collectAsCandidate ? 'candidate' : decision.status,
      category: activeRule.qbCategory,
      ruleId: activeRule.ruleId,
      ruleName: activeRule.ruleName,
      ruleSortOrder: activeRule.ruleSortOrder,
      jellyfinLibraryId: activeRule.jellyfinLibraryId,
      jellyfinLibraryName: activeRule.jellyfinLibraryName,
      priority: activeRule.specPriority ?? decision.priority,
      reason,
      episodes,
    });
  }

  const created = new Set(pendingMedia.map(row => row.id));
  return {
    decisions: decisions.map(decision => outcomes.get(decision) ?? decision),
    pending,
    pendingMedia,
    updatedMedia: [...updatedMedia.values()].filter(row => !created.has(row.id)),
    refreshedCandidates,
  };
}
