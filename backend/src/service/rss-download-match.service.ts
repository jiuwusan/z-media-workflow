import { createHash } from 'node:crypto';
import { Injectable } from '@nestjs/common';
import { In, IsNull } from 'typeorm';
import type { FindOptionsWhere, Repository } from 'typeorm';
import type { RssDownloadCandidate, RssDownloadDecision, RssDownloadSettings, RssVarietyMode } from '../model/rss-download-preferences.model';
import type { RssArticle, RssItem } from '../model/rss.model';
import { RssMediaRecord } from '../model/rss-media-record.entity';
import { RssMedia } from '../model/rss-media.entity';
import { rssDownloadConfigName } from '../model/rss-media.model';
import type { TechnicalOption } from '../model/rss-media.model';
import { SystemConfig } from '../model/system-config.entity';
import { defaultVarietyMode, filterRssCandidate, hasRssTorrent, matchesBlockedRssMedia, parseRssDownloadPreferences, planRssDownloads, resolveRssMedia, rssDownloadFeedId, rssMediaType } from '../util/rss-download-match';
import { isMovieCollectionYear, parseSeasonList } from '../util/rss-media-title';
import { DatabaseService } from './database.service';
import { RedisService } from './redis.service';
import { RssDownloadPreferencesService } from './rss-download-preferences.service';
import { RssMediaRecognitionService } from './rss-media-recognition.service';
import { RssReplacementCacheService } from './rss-replacement-cache.service';
import { RssQueueDeliveryService } from './rss-queue-delivery.service';
import { RssService } from './rss.service';

const cursorVersion = 2;
// 同一订阅源内连续识别异常达到阈值时提前中止本轮，防止上游宕机拖慢扫描，同时避免单篇异常阻塞整源。
const maxConsecutiveAnalysisErrors = 3;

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

/** 对标题与种子地址变化重做判定，避免将私有种子地址写入缓存键。 */
function articleVersion(article: RssArticle): string {
  return createHash('sha256').update(JSON.stringify([article.id, article.title, article.torrentURL])).digest('base64url');
}

/** 游标失效或偏好变更后重扫当前快照，队列写入仍按数据库记录去重。 */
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
  /** 复用共享连接和识别服务，保持预览与后台扫描的判断一致。 */
  constructor(
    private readonly preferences: RssDownloadPreferencesService,
    private readonly rss: RssService,
    private readonly recognition: RssMediaRecognitionService,
    private readonly database: DatabaseService,
    private readonly redis: RedisService,
    private readonly replacements: RssReplacementCacheService,
    private readonly delivery: RssQueueDeliveryService,
  ) {}

  /** 用保存或尚未保存的偏好预览，不写入记录、技术字典和匹配游标。 */
  async preview(value?: unknown) {
    const saved = await this.preferences.snapshot();
    const input = value === undefined ? undefined : parseRssDownloadPreferences(value);
    const settings = input?.settings ?? saved.settings;
    const options = input ? this.preferences.applySelection(input, saved.options) : saved.options;
    const snapshot = await this.rss.readDownloadSnapshot();
    const candidates = snapshot.items.flatMap(feed => feed.articles.map(article => ({ feed, article })));
    if (!candidates.length) return { items: [] };
    const decisions: RssDownloadDecision[] = [];
    for (let offset = 0; offset < candidates.length; offset += 4) {
      const batch = candidates.slice(offset, offset + 4);
      decisions.push(...await Promise.all(batch.map(({ feed, article }) =>
        this.inspect(feed, article, options, settings, snapshot.categories, true))));
    }
    const [media, downloads] = await Promise.all([this.database.getRepository(RssMedia), this.database.getRepository(RssMediaRecord)]);
    const plan = await this.plan(decisions, media, downloads, settings.varietyMode ?? defaultVarietyMode);
    return { items: plan.decisions.map(decision => ({
      feedUid: decision.feed.uid, feedName: decision.feed.name, articleId: decision.article.id, title: decision.article.title,
      link: decision.article.link ?? null, displayName: decision.analysis?.nameZh ?? decision.analysis?.name ?? null,
      analysis: decision.analysis, status: decision.status, reason: decision.reason, category: decision.category,
      episodes: decision.episodes ?? '', fileStatus: decision.status === 'matched' ? 'pending_verification' : undefined,
    })) };
  }

  /** 只在自动下载开启时扫描，入库并提交后推进正式匹配游标。 */
  async scan(stopped: () => boolean) {
    const { settings, options } = await this.preferences.snapshot();
    const result = { processed: 0, failed: 0, queued: 0 };
    if (stopped() || !settings.enabled) return result;
    const { items, categories } = await this.rss.readDownloadSnapshot();
    const batches: FeedBatch[] = [];
    for (const feed of items) {
      if (stopped()) return result;
      try {
        batches.push(await this.readFeed(feed, options, settings, categories, stopped));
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
      // 锁定配置行后重新核对版本，使并发扫描和配置修改与入队互斥。
      if (!latest?.enabled || latest.revision !== settings.revision || stopped()) return null;
      const media = manager.getRepository(RssMedia);
      const repository = manager.getRepository(RssMediaRecord);
      const planned = await this.plan(inputs, media, repository, settings.varietyMode ?? defaultVarietyMode);
      const createdAt = new Date();
      if (planned.pendingMedia.length) {
        await media.insert(planned.pendingMedia.map(row => ({ ...row, createdAt, endedAt: row.isEnded ? createdAt : null })));
      }
      if (planned.pending.length) {
        await repository.insert(planned.pending.map(row => ({ ...row, createdAt })));
      }
      for (const { id, name, nameZh, releaseYear, isEnded, description } of planned.updatedMedia) {
        await media.update({ id }, {
          name, nameZh, releaseYear, isEnded,
          ...(description ? { description } : {}),
          ...(isEnded ? { endedAt: createdAt } : {}),
        });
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
        // DB 已提交；下次重扫按已有记录去重，无需回滚其他订阅。
        result.failed++;
      }
    }
    return result;
  }

  /** 按候选媒体范围查集号、待追更候选或既有电影记录，并单独核对本批种子地址。 */
  private async plan(
    decisions: RssDownloadDecision[],
    mediaRepository: Repository<RssMedia>,
    downloads: Repository<RssMediaRecord>,
    varietyMode: RssVarietyMode = defaultVarietyMode,
  ) {
    const scopes = new Map<string, FindOptionsWhere<RssMedia>>();
    const urls = new Set<string>();
    for (const { status, analysis, article } of decisions) {
      if (status !== 'matched' || !analysis || !article.torrentURL) continue;
      const kind = rssMediaType(analysis.mediaType);
      if (kind !== 'movie' && analysis.seasonNumber == null) continue;
      urls.add(article.torrentURL);
      const { name, nameZh, releaseYear, seasonNumber } = analysis;
      // 含后续季（S02+）时屏蔽拦截忽略年份差异，需按片名加载全部年份记录供 matchesBlockedRssMedia 核对；
      // 电影合集（如 "2004,2017"）与缺年份历史单部电影严格隔离，无需额外加载 IsNull 记录。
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
    if (!urls.size) return planRssDownloads(decisions, [], [], [], varietyMode);
    const [media, duplicates] = await Promise.all([
      scopes.size ? mediaRepository.findBy([...scopes.values()]) : [],
      downloads.find({ select: { torrentURL: true }, where: { torrentURL: In([...urls]) } }),
    ]);
    const duplicateUrls = duplicates.flatMap(row => row.torrentURL ? [row.torrentURL] : []);
    const knownUrls = new Set(duplicateUrls);
    const episodeMediaIds = new Set<string>();
    const candidateMediaIds = new Set<string>();
    const movieMediaIds = new Set<string>();
    for (const { status, analysis, article } of decisions) {
      if (status !== 'matched' || !analysis || !article.torrentURL || knownUrls.has(article.torrentURL)) continue;
      if (media.some(row => matchesBlockedRssMedia(row, analysis))) continue;
      const identity = resolveRssMedia(media, analysis);
      if (!identity || identity === 'ambiguous' || identity.isEnded) continue;
      if (rssMediaType(analysis.mediaType) === 'movie') movieMediaIds.add(identity.id);
      else if (identity.status === 'candidate') candidateMediaIds.add(identity.id);
      else if (!analysis.isSeasonPackCandidate) episodeMediaIds.add(identity.id);
    }
    const queries: FindOptionsWhere<RssMediaRecord>[] = [];
    if (episodeMediaIds.size) queries.push({ mediaId: In([...episodeMediaIds]), type: 'episode' });
    if (candidateMediaIds.size) queries.push({ mediaId: In([...candidateMediaIds]) });
    if (movieMediaIds.size) queries.push({ mediaId: In([...movieMediaIds]), type: 'movie' });
    const rows = queries.length ? await downloads.find({
      select: { id: true, mediaId: true, type: true, episodes: true, torrentURL: true, status: true },
      where: queries.length === 1 ? queries[0] : queries,
    }) : [];
    const states = rows.length ? await this.replacements.getMany(rows.map(row => row.id)).catch(() => undefined) : undefined;
    return planRssDownloads(decisions, media, rows.filter(row => states?.get(row.id)?.status !== 'removed'), duplicateUrls, varietyMode);
  }

  /** 最先检查关键词屏蔽，命中后跳过识别与后续全部步骤；未命中时正式扫描先识别补充字典，预览保持只读。 */
  private async inspect(
    feed: RssItem, article: RssArticle, options: TechnicalOption[],
    settings: RssDownloadSettings, categories: string[], preview: boolean,
  ): Promise<RssDownloadDecision> {
    const candidate: RssDownloadCandidate = { feed: { uid: rssDownloadFeedId(feed), name: feed.name }, article, analysis: null };
    const preliminary = filterRssCandidate(candidate, options, settings, categories);
    if (preliminary.status === 'blocked' || (preview && !hasRssTorrent(article))) return preliminary;
    try {
      const analysis = await this.recognition.inspect(article.title, !preview, preview ? options : undefined);
      return filterRssCandidate({ ...candidate, analysis }, options, settings, categories);
    } catch {
      return { ...candidate, status: 'analysis_error', reason: '标题识别服务暂不可用，可重试' };
    }
  }

  /** 读取订阅的待判定文章；单篇异常跳过不阻塞后续文章，连续多篇识别故障时触发本轮熔断。 */
  private async readFeed(
    feed: RssItem, options: TechnicalOption[],
    settings: RssDownloadSettings, categories: string[], stopped: () => boolean,
  ): Promise<FeedBatch> {
    const key = 'rss-download:match-cursor:v3:' + createHash('sha256').update(rssDownloadFeedId(feed)).digest('hex');
    const articles = feed.articles.map(article => ({ article, version: articleVersion(article) }))
      .sort((a, b) => (Date.parse(a.article.date ?? '') || 0) - (Date.parse(b.article.date ?? '') || 0) || a.article.id.localeCompare(b.article.id));
    const completed = readCursor(await this.redis.get(key), settings.revision);
    const decisions: RssDownloadDecision[] = [];
    let consecutiveErrors = 0;
    for (const { article, version } of articles) {
      if (stopped()) break;
      if (completed.has(version)) continue;
      const decision = await this.inspect(feed, article, options, settings, categories, false);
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
      version: cursorVersion, revision, lastProcessedArticleId: last.id, lastProcessedPublishedAt: last.date ?? null,
      updatedAt: new Date().toISOString(),
      versions: batch.articles.filter(entry => batch.completed.has(entry.version)).map(entry => entry.version),
    };
    await this.redis.set(batch.key, JSON.stringify(cursor));
  }
}
