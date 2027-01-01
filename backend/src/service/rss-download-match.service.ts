import { createHash } from 'node:crypto';
import { BadRequestException, Injectable, NotFoundException, Optional } from '@nestjs/common';
import { In, IsNull, Like } from 'typeorm';
import type { FindOptionsWhere, Repository } from 'typeorm';
import type { RssDownloadCandidate, RssDownloadDecision, RssDownloadSettings } from '../model/rss-download-preferences.model';
import { RssDownloadRule } from '../model/rss-download-rule.entity';
import type { RssRuleLibraryType } from '../model/rss-download-rule.model';
import type { RssArticle, RssItem } from '../model/rss.model';
import { RssMediaRecord } from '../model/rss-media-record.entity';
import { RssMedia } from '../model/rss-media.entity';
import { rssDownloadConfigName } from '../model/rss-media.model';
import type { TechnicalOption } from '../model/rss-media.model';
import { SystemConfig } from '../model/system-config.entity';
import {
  canonicalTorrentUrl,
  dynamicTorrentUrlPrefix,
  evaluateRssCandidateWithRules,
  hasRssTorrent,
  isDynamicTorrentUrlExpired,
  matchesBlockedRssMedia,
  planRssDownloads,
  preFilterCandidateBeforeInspect,
  resolveRssMedia,
  rssDownloadFeedId,
  rssMediaType,
  ruleMatchesFeed,
} from '../util/rss-download-match';
import type { EvaluableDownloadRule, RuleAffinityMeta } from '../util/rss-download-match';
import { parseRssDownloadRuleInput, validateRuleAgainstContext } from '../util/rss-download-rule';
import { isJsonObject } from '../util/rss-items';
import { isMovieCollectionYear, parseSeasonList } from '../util/rss-media-title';
import { DatabaseService } from './database.service';
import { JellyfinService } from './jellyfin.service';
import { QBittorrentDownloadService } from './qbittorrent-download.service';
import { RedisService } from './redis.service';
import { RssDownloadPreferencesService } from './rss-download-preferences.service';
import { RssMediaRecognitionService } from './rss-media-recognition.service';
import { RssQueueDeliveryService } from './rss-queue-delivery.service';
import { RssReplacementCacheService } from './rss-replacement-cache.service';
import { RssService } from './rss.service';

const cursorVersion = 3;
const maxConsecutiveAnalysisErrors = 3;
const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;

type Cursor = {
  version: number;
  revision?: string;
  lastProcessedArticleId: string;
  lastProcessedPublishedAt: string | null;
  updatedAt: string;
  versions: string[];
};
type FeedBatch = {
  key: string;
  articles: Array<{ article: RssArticle; version: string }>;
  completed: Set<string>;
  decisions: RssDownloadDecision[];
};

/** 生成指定订阅源标识在 Redis 中的匹配游标键。 */
export function rssMatchCursorKey(feedId: string): string {
  return 'rss-download:match-cursor:v3:' + createHash('sha256').update(feedId).digest('hex');
}

/** 对标题与规范化种子地址（剥离动态时间戳/签名）计算稳定指纹，避免动态签名每次刷新失效游标。 */
export function articleVersion(article: Pick<RssArticle, 'id' | 'title' | 'torrentURL'>): string {
  const stableUrl = canonicalTorrentUrl(article.torrentURL) ?? article.torrentURL;
  return createHash('sha256').update(JSON.stringify([article.id, article.title, stableUrl])).digest('base64url');
}

/** 当动态签名任务因超期被跳过并删除记录时，从对应订阅源游标中剔除该条目，允许下轮刷出新签名后正常重扫。 */
export async function evictRssMatchCursorVersion(
  redis: Pick<RedisService, 'get' | 'set'>,
  feedId: string,
  version: string,
): Promise<void> {
  const key = rssMatchCursorKey(feedId);
  const raw = await redis.get(key);
  if (!raw) return;
  let parsed: Cursor;
  try {
    parsed = JSON.parse(raw) as Cursor;
  } catch {
    return;
  }
  if (!parsed || parsed.version !== cursorVersion || !Array.isArray(parsed.versions)) return;
  if (!parsed.versions.includes(version)) return;
  const nextVersions = parsed.versions.filter(item => item !== version);
  await redis.set(key, JSON.stringify({
    ...parsed,
    updatedAt: new Date().toISOString(),
    versions: nextVersions,
  }));
}

/** 游标失效或规则/偏好版本变更后重扫当前快照，队列写入仍按数据库记录去重。 */
function readCursor(raw: string | null, revision: string | undefined): Set<string> {
  if (!raw) return new Set();
  try {
    const value = JSON.parse(raw) as Cursor;
    if (value.version === cursorVersion && value.revision === revision && Array.isArray(value.versions)) {
      return new Set(value.versions);
    }
  } catch {
    // 缓存损坏时从当前快照重扫。
  }
  return new Set();
}

/** 仅这些结果需要等待外部恢复或已有整季任务状态变化。 */
function shouldRetry(decision: RssDownloadDecision): boolean {
  return ['analysis_error', 'category_unavailable', 'deferred'].includes(decision.status);
}

/** 提取已经入库或需核对原记录投递结果的种子地址。 */
function deliveryUrl({ status, article }: RssDownloadDecision): string | undefined {
  return status === 'matched' || status === 'duplicate' ? article.torrentURL : undefined;
}

@Injectable()
export class RssDownloadMatchService {
  /** 复用本地自管 RSS、qBittorrent 分类、多规则仓储与识别服务，保持预览与后台扫描判断一致。 */
  constructor(
    private readonly preferences: RssDownloadPreferencesService,
    private readonly rss: RssService,
    private readonly recognition: RssMediaRecognitionService,
    private readonly database: DatabaseService,
    private readonly redis: RedisService,
    private readonly replacements: RssReplacementCacheService,
    private readonly delivery: RssQueueDeliveryService,
    @Optional() private readonly jellyfin?: JellyfinService,
    @Optional() private readonly qbittorrent?: QBittorrentDownloadService,
  ) {}

  /** 纯本地只读预览：支持全局启用规则（空或 {}）、已保存单规则（{ ruleId }）及未保存草稿（{ ruleDraft }）预览，绝不请求 PT 站。 */
  async preview(body?: unknown) {
    const { options } = await this.preferences.snapshot();
    const { rules, ignoreRuleEnabled } = await this.resolvePreviewRules(body, options);
    if (!rules.length) return { items: [] };

    const [snapshot, categories] = await Promise.all([
      this.rss.readSnapshot(),
      this.readCategoriesForPreview(rules),
    ]);
    const relevantFeeds = snapshot.items.filter(feed => {
      const feedRef = { uid: rssDownloadFeedId(feed), name: feed.name };
      return rules.some(rule => (ignoreRuleEnabled || rule.enabled) && ruleMatchesFeed(rule, feedRef));
    });
    const candidates = relevantFeeds.flatMap(feed => feed.articles.map(article => ({ feed, article })));
    if (!candidates.length) return { items: [] };

    const decisions: RssDownloadDecision[] = [];
    for (let offset = 0; offset < candidates.length; offset += 4) {
      const batch = candidates.slice(offset, offset + 4);
      decisions.push(...await Promise.all(batch.map(({ feed, article }) =>
        this.inspect(feed, article, rules, options, categories, true, ignoreRuleEnabled))));
    }

    const [media, downloads] = await Promise.all([
      this.database.getRepository(RssMedia),
      this.database.getRepository(RssMediaRecord),
    ]);
    const plan = await this.plan(decisions, media, downloads, categories);
    return {
      items: plan.decisions.map(decision => ({
        feedUid: decision.feed.uid,
        feedName: decision.feed.name,
        articleId: decision.article.id,
        title: decision.article.title,
        link: decision.article.link ?? null,
        displayName: decision.analysis?.nameZh ?? decision.analysis?.name ?? null,
        analysis: decision.analysis,
        status: decision.status,
        reason: decision.reason,
        category: decision.category,
        ruleId: decision.ruleId ?? null,
        ruleName: decision.ruleName ?? null,
        jellyfinLibraryId: decision.jellyfinLibraryId ?? null,
        jellyfinLibraryName: decision.jellyfinLibraryName ?? null,
        episodes: decision.episodes ?? '',
        fileStatus: decision.status === 'matched' ? 'pending_verification' : undefined,
      })),
    };
  }

  /** 自动下载开启时：先自动同步所有已启用订阅源最新 XML（遵守 60s 冷却），再按启用规则匹配本地文章入库投递并推进游标。 */
  async scan(stopped: () => boolean) {
    const { settings, options } = await this.preferences.snapshot();
    const result = { processed: 0, failed: 0, queued: 0 };
    if (stopped() || !settings.enabled) return result;

    if (typeof this.rss.sync === 'function') {
      await this.rss.sync();
    }
    if (stopped()) return result;

    const ruleRepo = await this.database.getRepository(RssDownloadRule);
    const enabledRules = await ruleRepo.find({
      where: { enabled: true },
      order: { sortOrder: 'ASC', createdAt: 'ASC', id: 'ASC' },
    });
    if (!enabledRules.length) return result;

    const [{ items }, categories] = await Promise.all([
      this.rss.readSnapshot(),
      this.readCategoriesForScan(),
    ]);
    const subscribedFeeds = items.filter(feed => {
      if (feed.enabled === false) return false;
      const feedRef = { uid: rssDownloadFeedId(feed), name: feed.name };
      return enabledRules.some(rule => ruleMatchesFeed(rule, feedRef));
    });
    if (!subscribedFeeds.length) return result;

    const batches: FeedBatch[] = [];
    for (const feed of subscribedFeeds) {
      if (stopped()) return result;
      try {
        batches.push(await this.readFeed(feed, enabledRules, options, settings, categories, stopped));
      } catch {
        result.failed++;
      }
    }

    const inputs = batches.flatMap(batch => batch.decisions);
    if (stopped() || !inputs.length) return result;

    const plan = await this.database.transaction(async manager => {
      const row = await manager.getRepository(SystemConfig).findOne({
        where: { name: rssDownloadConfigName }, lock: { mode: 'pessimistic_write' },
      });
      const latest = row?.value as Partial<RssDownloadSettings> | undefined;
      if (!latest?.enabled || latest.revision !== settings.revision || stopped()) return null;

      const media = manager.getRepository(RssMedia);
      const repository = manager.getRepository(RssMediaRecord);
      const txRuleRepo = manager.getRepository(RssDownloadRule);
      const planned = await this.plan(inputs, media, repository, categories, txRuleRepo);
      const createdAt = new Date();
      if (planned.pendingMedia.length) {
        await media.insert(planned.pendingMedia.map(item => ({ ...item, createdAt, endedAt: item.isEnded ? createdAt : null })));
      }
      if (planned.pending.length) {
        await repository.insert(planned.pending.map(item => ({ ...item, createdAt })));
      }
      for (const { id, name, nameZh, releaseYear, isEnded, description } of planned.updatedMedia) {
        await media.update({ id }, {
          name,
          nameZh,
          releaseYear,
          isEnded,
          ...(description ? { description } : {}),
          ...(isEnded ? { endedAt: createdAt } : {}),
        });
      }
      for (const refreshed of planned.refreshedCandidates) {
        await repository.update({ id: refreshed.id, status: 'candidate' }, { torrentURL: refreshed.torrentURL });
      }
      return planned;
    });
    if (!plan) return result;

    const queuedDownloads = plan.pending.filter(row => row.status === 'pending');
    result.queued = queuedDownloads.length;
    const urls = [...new Set([...queuedDownloads.map(row => row.torrentURL), ...plan.decisions.map(deliveryUrl)]
      .filter((url): url is string => Boolean(url)))];
    const unconfirmed = await this.delivery.deliver(urls).catch(() => new Set(urls));
    const outcomes = new Map(inputs.map((input, index) => [input, plan.decisions[index]]));
    for (const batch of batches) {
      const decisions = batch.decisions.map(decision => outcomes.get(decision)!);
      const confirmed = decisions.filter(decision => !unconfirmed.has(deliveryUrl(decision) ?? ''));
      result.failed += decisions.filter(decision => decision.status === 'analysis_error').length;
      result.failed += decisions.length - confirmed.length;
      result.processed += confirmed.filter(decision => !shouldRetry(decision)).length;
      try {
        await this.advance(batch, confirmed, settings.revision);
      } catch {
        result.failed++;
      }
    }
    return result;
  }

  /** 扫描阶段读取 qBittorrent 实时分类，用于严格核对规则绑定的分类是否存在。 */
  private async readCategoriesForScan(): Promise<string[]> {
    if (!this.qbittorrent) return [];
    const qb = await this.qbittorrent.connect();
    return qb.categories();
  }

  /** 预览阶段优先读取 qBittorrent 实时分类；当 qBittorrent 未配置或离线时回退规则自身分类名，保证纯本地预览可用。 */
  private async readCategoriesForPreview(rules: EvaluableDownloadRule[]): Promise<string[]> {
    if (this.qbittorrent) {
      try {
        const qb = await this.qbittorrent.connect();
        return await qb.categories();
      } catch {
        // qBittorrent 离线时不阻断本地规则匹配预览。
      }
    }
    return [...new Set(rules.map(rule => rule.qbCategory).filter(Boolean))];
  }

  /** 解析预览入参：空参取全部启用规则，ruleId 取单条已存规则，ruleDraft 校验未保存草稿规则。 */
  private async resolvePreviewRules(
    body: unknown,
    options: TechnicalOption[],
  ): Promise<{ rules: EvaluableDownloadRule[]; ignoreRuleEnabled: boolean }> {
    const ruleRepo = await this.database.getRepository(RssDownloadRule);
    if (body === undefined || body === null) {
      const rules = await ruleRepo.find({
        where: { enabled: true },
        order: { sortOrder: 'ASC', createdAt: 'ASC', id: 'ASC' },
      });
      return { rules, ignoreRuleEnabled: false };
    }
    if (!isJsonObject(body)) throw new BadRequestException('预览参数格式无效');

    if (body.ruleId !== undefined && body.ruleDraft !== undefined) {
      throw new BadRequestException('预览不能同时指定 ruleId 与 ruleDraft');
    }

    if (body.ruleId !== undefined) {
      if (typeof body.ruleId !== 'string' || !uuidPattern.test(body.ruleId.trim())) {
        throw new BadRequestException('预览规则标识无效');
      }
      const rule = await ruleRepo.findOneBy({ id: body.ruleId.trim().toLowerCase() });
      if (!rule) throw new NotFoundException('下载规则不存在');
      return { rules: [rule], ignoreRuleEnabled: true };
    }

    if (body.ruleDraft !== undefined) {
      const parsed = parseRssDownloadRuleInput(body.ruleDraft);
      const rawDraft = body.ruleDraft as Record<string, unknown>;
      let libraryType: RssRuleLibraryType | null = rawDraft.jellyfinLibraryType === 'movie' || rawDraft.jellyfinLibraryType === 'series'
        ? rawDraft.jellyfinLibraryType
        : null;
      let libraryName = parsed.jellyfinLibraryName ?? '预览媒体库';

      if (this.jellyfin) {
        try {
          const libraries = await (await this.jellyfin.connect()).libraries();
          const matched = libraries.find(item => item.id === parsed.jellyfinLibraryId);
          if (!matched) throw new BadRequestException('所选 Jellyfin 媒体库不存在，或不是受支持的电影库/剧集库');
          libraryType = matched.mediaType;
          libraryName = matched.name;
        } catch (error) {
          if (error instanceof BadRequestException) throw error;
          if (!libraryType) throw error;
        }
      } else if (!libraryType) {
        libraryType = parsed.resourceTypes.some(t => t === 'movie' || t === 'av') ? 'movie' : 'series';
      }

      const validated = validateRuleAgainstContext(parsed, libraryType, options);
      const draftRule: EvaluableDownloadRule = {
        id: 'draft-preview',
        name: validated.name,
        enabled: true,
        sortOrder: 10,
        jellyfinLibraryId: validated.jellyfinLibraryId,
        jellyfinLibraryName: libraryName,
        jellyfinLibraryType: libraryType,
        resourceTypes: validated.resourceTypes,
        feeds: validated.feeds,
        qbCategory: validated.qbCategory,
        selectedOptions: validated.selectedOptions,
        requiredKeywords: validated.requiredKeywords,
        blockedWords: validated.blockedWords,
        minReleaseYear: validated.minReleaseYear,
        varietyMode: validated.varietyMode,
        retentionDays: validated.retentionDays,
      };
      return { rules: [draftRule], ignoreRuleEnabled: true };
    }

    const rules = await ruleRepo.find({
      where: { enabled: true },
      order: { sortOrder: 'ASC', createdAt: 'ASC', id: 'ASC' },
    });
    return { rules, ignoreRuleEnabled: false };
  }

  /** 按候选媒体范围查询既有剧集、综艺、电影或 AV 番号记录，并基于规则表实时派生媒体库亲和与动态签名去重。 */
  private async plan(
    decisions: RssDownloadDecision[],
    mediaRepository: Repository<RssMedia>,
    downloads: Repository<RssMediaRecord>,
    availableCategories?: string[],
    ruleRepository?: Repository<RssDownloadRule>,
  ) {
    let rulesById = new Map<string, RuleAffinityMeta>();
    try {
      const repo = ruleRepository ?? await this.database.getRepository(RssDownloadRule);
      if (typeof repo?.find === 'function') {
        const allRules = await repo.find();
        rulesById = new Map(allRules.map(rule => [rule.id, rule]));
      }
    } catch {
      rulesById = new Map();
    }
    const scopes = new Map<string, FindOptionsWhere<RssMedia>>();
    const exactUrls = new Set<string>();
    const dynamicPrefixes = new Set<string>();

    for (const { status, analysis, article } of decisions) {
      if (status !== 'matched' || !analysis || !article.torrentURL) continue;
      const kind = rssMediaType(analysis.mediaType);
      if (kind !== 'movie' && kind !== 'av' && analysis.seasonNumber == null) continue;

      const prefix = dynamicTorrentUrlPrefix(article.torrentURL);
      if (prefix) dynamicPrefixes.add(prefix);
      else exactUrls.add(article.torrentURL);

      if (kind === 'av') {
        const code = analysis.name?.trim().toUpperCase();
        if (code) scopes.set(JSON.stringify(['av', code]), { type: 'av', name: code });
        continue;
      }

      const { name, nameZh, releaseYear, seasonNumber } = analysis;
      const hasLaterSeason = kind !== 'movie' && seasonNumber !== null && parseSeasonList(seasonNumber).some(season => season > 1);
      const years = releaseYear === null || hasLaterSeason
        ? [undefined]
        : isMovieCollectionYear(releaseYear)
          ? [releaseYear]
          : [releaseYear, IsNull()];
      for (const year of years) {
        const scope: FindOptionsWhere<RssMedia> = { type: kind, ...(year === undefined ? {} : { releaseYear: year }) };
        if (name) scopes.set(JSON.stringify([kind, year, 'en', name.toLowerCase()]), { ...scope, name });
        if (nameZh) scopes.set(JSON.stringify([kind, year, 'zh', nameZh]), { ...scope, nameZh });
      }
    }

    if (!exactUrls.size && !dynamicPrefixes.size) {
      return planRssDownloads(decisions, [], [], [], availableCategories, rulesById);
    }

    const urlQueries: FindOptionsWhere<RssMediaRecord>[] = [];
    if (exactUrls.size) urlQueries.push({ torrentURL: In([...exactUrls]) });
    for (const prefix of dynamicPrefixes) {
      urlQueries.push({ torrentURL: Like(`${prefix}%`) });
    }

    const [media, duplicates] = await Promise.all([
      scopes.size ? mediaRepository.findBy([...scopes.values()]) : [],
      urlQueries.length
        ? downloads.find({
          select: { id: true, mediaId: true, type: true, episodes: true, torrentURL: true, status: true },
          where: urlQueries.length === 1 ? urlQueries[0] : urlQueries,
        })
        : [],
    ]);

    const duplicateUrls = duplicates
      .filter(row => row.status !== 'skipped' && Boolean(row.torrentURL))
      .map(row => row.torrentURL!);
    const knownCanonicalUrls = new Set(duplicateUrls.map(url => canonicalTorrentUrl(url) ?? url));

    const episodeMediaIds = new Set<string>();
    const candidateMediaIds = new Set<string>();
    const singleWorkMediaIds = new Set<string>();
    for (const { status, analysis, article } of decisions) {
      if (status !== 'matched' || !analysis || !article.torrentURL) continue;
      if (knownCanonicalUrls.has(canonicalTorrentUrl(article.torrentURL) ?? article.torrentURL)) continue;
      if (media.some(row => matchesBlockedRssMedia(row, analysis))) continue;
      const identity = resolveRssMedia(media, analysis);
      if (!identity || identity === 'ambiguous' || identity.isEnded) continue;
      const kind = rssMediaType(analysis.mediaType);
      if (kind === 'movie' || kind === 'av') singleWorkMediaIds.add(identity.id);
      else if (identity.status === 'candidate') candidateMediaIds.add(identity.id);
      else if (!analysis.isSeasonPackCandidate) episodeMediaIds.add(identity.id);
    }

    const queries: FindOptionsWhere<RssMediaRecord>[] = [];
    if (episodeMediaIds.size) queries.push({ mediaId: In([...episodeMediaIds]), type: 'episode' });
    if (candidateMediaIds.size) queries.push({ mediaId: In([...candidateMediaIds]) });
    if (singleWorkMediaIds.size) queries.push({ mediaId: In([...singleWorkMediaIds]), type: In(['movie', 'av']) });
    const mediaRows = queries.length ? await downloads.find({
      select: { id: true, mediaId: true, type: true, episodes: true, torrentURL: true, status: true },
      where: queries.length === 1 ? queries[0] : queries,
    }) : [];

    const combinedRowsMap = new Map<string, RssMediaRecord>();
    for (const row of [...duplicates, ...mediaRows]) {
      if (row.id) combinedRowsMap.set(row.id, row);
    }
    const combinedRows = combinedRowsMap.size ? [...combinedRowsMap.values()] : [...duplicates, ...mediaRows];
    const idsToCheck = combinedRows.map(row => row.id).filter((id): id is string => Boolean(id));
    const states = idsToCheck.length ? await this.replacements.getMany(idsToCheck).catch(() => undefined) : undefined;
    return planRssDownloads(
      decisions,
      media,
      combinedRows.filter(row => !row.id || states?.get(row.id)?.status !== 'removed'),
      duplicateUrls,
      availableCategories,
      rulesById,
    );
  }

  /** 前置检查关键词、资源大类及动态签名 4 分 30 秒有效期，必要时才调用识别服务（AV 走纯正则，绝不调 AI），再按规则优先级评估。 */
  private async inspect(
    feed: RssItem,
    article: RssArticle,
    rules: EvaluableDownloadRule[],
    options: TechnicalOption[],
    categories: string[],
    preview: boolean,
    ignoreRuleEnabled = false,
  ): Promise<RssDownloadDecision> {
    const candidate: RssDownloadCandidate = {
      feed: { uid: rssDownloadFeedId(feed), name: feed.name },
      article,
      analysis: null,
    };
    const preFiltered = preFilterCandidateBeforeInspect(candidate, rules, options, { ignoreRuleEnabled });
    if (preFiltered) return preFiltered;
    if (preview && !hasRssTorrent(article)) {
      return { ...candidate, status: 'needs_review', reason: '文章缺少可用种子地址' };
    }
    // 正式扫描中：已滑出上游最新 XML 且本地缓存动态签名满 4 分 30 秒的陈旧文章直接前置跳过，不调 AI、不重复入队。
    if (!preview && article.torrentURL && isDynamicTorrentUrlExpired(article.torrentURL, feed.lastSyncedAt)) {
      return { ...candidate, status: 'filtered', reason: '种子动态下载链接已超 4 分 30 秒有效期，已跳过' };
    }
    try {
      const analysis = await this.recognition.inspect(
        article.title,
        !preview,
        preview ? options : undefined,
        { category: article.category },
      );
      return evaluateRssCandidateWithRules({ ...candidate, analysis }, rules, options, categories, { ignoreRuleEnabled });
    } catch {
      return { ...candidate, status: 'analysis_error', reason: '标题识别服务暂不可用，可重试' };
    }
  }

  /** 读取已启用规则选中的订阅源待判定文章；单篇异常跳过不阻塞后续文章，连续多篇识别故障时触发本轮熔断。 */
  private async readFeed(
    feed: RssItem,
    rules: EvaluableDownloadRule[],
    options: TechnicalOption[],
    settings: RssDownloadSettings,
    categories: string[],
    stopped: () => boolean,
  ): Promise<FeedBatch> {
    const key = rssMatchCursorKey(rssDownloadFeedId(feed));
    const articles = feed.articles
      .map(article => ({ article, version: articleVersion(article) }))
      .sort((a, b) => (Date.parse(a.article.date ?? '') || 0) - (Date.parse(b.article.date ?? '') || 0) || a.article.id.localeCompare(b.article.id));
    const completed = readCursor(await this.redis.get(key), settings.revision);
    const decisions: RssDownloadDecision[] = [];
    let consecutiveErrors = 0;
    for (const { article, version } of articles) {
      if (stopped()) break;
      if (completed.has(version)) continue;
      const decision = await this.inspect(feed, article, rules, options, categories, false, false);
      decisions.push(decision);
      if (decision.status === 'analysis_error') {
        consecutiveErrors++;
        if (consecutiveErrors >= maxConsecutiveAnalysisErrors) break;
      } else {
        consecutiveErrors = 0;
      }
    }
    return { key, articles, completed, decisions };
  }

  /** 保留已完成的文章版本，整季占用等暂缓项只在对应版本处理成功后推进。 */
  private async advance(batch: FeedBatch, decisions: RssDownloadDecision[], revision: string | undefined) {
    if (!decisions.length) return;
    for (const decision of decisions) {
      if (!shouldRetry(decision)) batch.completed.add(articleVersion(decision.article));
    }
    let last: RssArticle | undefined;
    for (const { article, version } of batch.articles) {
      if (batch.completed.has(version)) last = article;
    }
    if (!last) return;
    const cursor: Cursor = {
      version: cursorVersion,
      revision,
      lastProcessedArticleId: last.id,
      lastProcessedPublishedAt: last.date ?? null,
      updatedAt: new Date().toISOString(),
      versions: batch.articles.filter(entry => batch.completed.has(entry.version)).map(entry => entry.version),
    };
    await this.redis.set(batch.key, JSON.stringify(cursor));
  }
}
