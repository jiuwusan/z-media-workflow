import {
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
  OnApplicationBootstrap,
  OnApplicationShutdown,
  Optional,
} from '@nestjs/common';
import { In, IsNull, Not } from 'typeorm';
import type { Repository } from 'typeorm';
import type { RssDownloadSettings } from '../model/rss-download-preferences.model';
import { rssDownloadQueueLock } from '../model/rss-download-queue.model';
import type { QBittorrentQueueTorrent, RssReplacementState } from '../model/rss-download-queue.model';
import { RssDownloadRule } from '../model/rss-download-rule.entity';
import { RssMediaRecord } from '../model/rss-media-record.entity';
import { RssMedia } from '../model/rss-media.entity';
import type { RssMediaStatus } from '../model/rss-media.entity';
import { rssDownloadConfigName } from '../model/rss-media.model';
import { SystemConfig } from '../model/system-config.entity';
import { extractDescriptionPayload } from '../util/rss-description';
import {
  episodeSaveDirectoryName,
  extractTorrentRootDir,
  hasExpectedFilePriorities,
  planEpisodeDirectoryRename,
  planSeasonDirectoryRename,
  planTorrentFiles,
} from '../util/rss-download-files';
import {
  canonicalTorrentUrl,
  defaultRetentionDays,
  dynamicTorrentUrlPrefix,
  hasRssTorrent,
  isDynamicTorrentUrlExpired,
  pickFresherDynamicTorrentUrl,
  rssDownloadFeedId,
  rssMediaType,
} from '../util/rss-download-match';
import { isJsonObject } from '../util/rss-items';
import { isMovieCollectionYear, normalizeReleaseYear, normalizeSeasons } from '../util/rss-media-title';
import { activeRssStatuses, ownsRssTorrent, rssQueuePhase, runnableRssStatuses, temporaryRssTag } from '../util/rss-queue-records';
import { observedTorrentStatus } from '../util/rss-torrent-sync';
import { DatabaseService } from './database.service';
import { QBittorrentAddRejected, QBittorrentDownloadService, QBittorrentRenameRejected } from './qbittorrent-download.service';
import type { QBittorrentDownloadClient } from './qbittorrent-download.service';
import { RedisService } from './redis.service';
import { articleVersion, evictRssMatchCursorVersion } from './rss-download-match.service';
import { RssDownloadPreferencesService } from './rss-download-preferences.service';
import { RssQueueDeliveryService } from './rss-queue-delivery.service';
import { rssFileCheckIntervalMs } from './rss-redis-queue.service';
import type { RssQueueLease } from './rss-redis-queue.service';
import { RssReplacementCacheService } from './rss-replacement-cache.service';
import { RssService } from './rss.service';
import { SystemConfigService } from './system-config.service';
import { rssAddAlertDelayMs, rssAddUnconfirmedReason, WorkflowNotificationService } from './workflow-notification.service';

const pollDelay = 2000;
const retryDelay = 5000;
const leaseMs = 60_000;
const maxAddAttempts = 3;
const maxProbes = 12;
const maxMetadataProbes = 60;
const stoppedState = /^(?:stopped|paused)(?:DL|UP)$/u;
const runningState = /^(?:downloading|stalledDL|queuedDL|forcedDL|uploading|stalledUP|queuedUP|forcedUP)$/u;

type WorkResult = { delayMs: number | '+inf'; message?: string; probe?: boolean };
type DownloadRepository = Repository<RssMediaRecord>;
type RuleMeta = {
  name: string;
  retentionDays: number;
  qbCategory: string;
  jellyfinLibraryId: string;
  jellyfinLibraryName: string;
};

@Injectable()
export class RssDownloadQueueService implements OnApplicationBootstrap, OnApplicationShutdown {
  private readonly logger = new Logger(RssDownloadQueueService.name);
  private timer?: NodeJS.Timeout;
  private stopped = false;

  /** 注入 Redis 队列及共用的下载、数据库、配置和可选 RSS 快照服务。 */
  constructor(
    private readonly database: DatabaseService,
    private readonly configs: SystemConfigService,
    private readonly preferences: RssDownloadPreferencesService,
    private readonly qbittorrent: QBittorrentDownloadService,
    private readonly replacements: RssReplacementCacheService,
    private readonly delivery: RssQueueDeliveryService,
    private readonly alerts?: WorkflowNotificationService,
    @Optional() private readonly rss?: RssService,
    @Optional() private readonly redis?: RedisService,
  ) {}

  /** 启用 Redis 执行器后才定时领取任务。 */
  onApplicationBootstrap(): void { this.schedule(pollDelay); }

  /** 停止领取，已保存的中间状态由下一次启动恢复。 */
  onApplicationShutdown(): void { this.stopped = true; clearTimeout(this.timer); }

  /** 读取当前规则元数据映射，供媒体列表、活跃任务和详情实时派生媒体库、保存分类及保留天数。 */
  private async loadRuleMetaMap(): Promise<Map<string, RuleMeta>> {
    try {
      const repo = await this.database.getRepository(RssDownloadRule);
      const rows = await repo.find({
        select: {
          id: true,
          name: true,
          retentionDays: true,
          qbCategory: true,
          jellyfinLibraryId: true,
          jellyfinLibraryName: true,
        },
      });
      return new Map(rows.map(row => [row.id, {
        name: row.name,
        retentionDays: row.retentionDays,
        qbCategory: row.qbCategory,
        jellyfinLibraryId: row.jellyfinLibraryId,
        jellyfinLibraryName: row.jellyfinLibraryName,
      }]));
    } catch {
      return new Map();
    }
  }

  /** 按所属媒体的 rule_id 实时查询当前规则绑定的 qBittorrent 保存分类。 */
  private async resolveMediaCategory(media: RssMedia | undefined | null): Promise<string> {
    const ruleId = media?.ruleId?.trim();
    if (!ruleId) return '';
    try {
      const repo = await this.database.getRepository(RssDownloadRule);
      if (typeof repo?.findOneBy === 'function') {
        const rule = await repo.findOneBy({ id: ruleId });
        return rule?.qbCategory?.trim() ?? '';
      }
      if (typeof repo?.find === 'function') {
        const rules = await repo.find();
        return rules.find(item => item.id === ruleId)?.qbCategory?.trim() ?? '';
      }
      return '';
    } catch {
      return '';
    }
  }

  /** 读取全局兜底完结保留天数（规则被删除时生效）。 */
  private async fallbackRetentionDays(): Promise<number> {
    try {
      const settings = await this.configs.get<RssDownloadSettings>(rssDownloadConfigName);
      return settings?.retentionDays ?? defaultRetentionDays;
    } catch {
      return defaultRetentionDays;
    }
  }

  /** 返回媒体列表，剧集/综艺按作品每季一行、电影与成人(AV)按部一行，按创建时间倒序排列，并一次性聚合待追更候选数。 */
  async listMedia() {
    const [repository, ruleMap, defaultDays] = await Promise.all([
      this.database.getRepository(RssMedia),
      this.loadRuleMetaMap(),
      this.fallbackRetentionDays(),
    ]);
    const rows = await repository.find({
      select: {
        id: true,
        type: true,
        name: true,
        nameZh: true,
        releaseYear: true,
        seasonNumber: true,
        createdAt: true,
        isEnded: true,
        endedAt: true,
        status: true,
        statusUpdatedAt: true,
        cleanupNote: true,
        ruleId: true,
      },
      order: { createdAt: 'DESC', nameZh: 'ASC', name: 'ASC', releaseYear: 'ASC', seasonNumber: 'ASC', id: 'ASC' },
    });
    const candidateIds = rows.filter(row => row.status === 'candidate').map(row => row.id);
    const candidateCounts = new Map<string, number>();
    if (candidateIds.length) {
      const recordRepo = await this.database.getRepository(RssMediaRecord);
      const grouped = await recordRepo.createQueryBuilder('download')
        .select('download.mediaId', 'mediaId')
        .addSelect('COUNT(*)', 'count')
        .where('download.mediaId IN (:...ids)', { ids: candidateIds })
        .andWhere('download.status = :status', { status: 'candidate' })
        .groupBy('download.mediaId')
        .getRawMany<{ mediaId: string; count: string | number }>();
      for (const row of grouped) candidateCounts.set(row.mediaId, Number(row.count) || 0);
    }
    return {
      items: rows.map(row => {
        const ruleMeta = row.ruleId ? ruleMap.get(row.ruleId) : undefined;
        return {
          id: row.id,
          type: row.type ?? 'series',
          name: row.name,
          nameZh: row.nameZh,
          displayName: row.nameZh ?? row.name,
          releaseYear: row.releaseYear,
          seasonNumber: row.seasonNumber,
          createdAt: row.createdAt,
          isEnded: row.isEnded,
          endedAt: row.endedAt,
          status: row.status,
          statusUpdatedAt: row.statusUpdatedAt,
          cleanupNote: row.cleanupNote,
          ruleId: row.ruleId ?? null,
          ruleName: ruleMeta?.name ?? null,
          jellyfinLibraryId: ruleMeta?.jellyfinLibraryId || null,
          jellyfinLibraryName: ruleMeta?.jellyfinLibraryName || null,
          qbCategory: ruleMeta?.qbCategory || null,
          retentionDays: ruleMeta?.retentionDays ?? defaultDays,
          candidateCount: row.status === 'candidate' ? (candidateCounts.get(row.id) ?? 0) : 0,
        };
      }),
    };
  }

  /** 纯本地核对动态签名种子链接时效（绝不反拉上游订阅）：有效期内返回最新本地链接，满 4 分 30 秒标记为过期。 */
  private async evaluateDynamicRecordUrl(
    row: Pick<RssMediaRecord, 'source' | 'rssName' | 'torrentURL'>,
  ): Promise<
    | { expired: false; url: string }
    | { expired: true; feedId: string | null; cursorVersion: string | null }
  > {
    const rawUrl = row.torrentURL?.trim() ?? '';
    if (row.source !== 'rss' || !rawUrl || !dynamicTorrentUrlPrefix(rawUrl)) {
      return { expired: false, url: rawUrl };
    }

    const canonical = canonicalTorrentUrl(rawUrl) ?? rawUrl;
    let feedId: string | null = null;
    let articleGuid: string | null = null;
    let articleTitle: string | null = null;
    let lastSyncedAt: Date | string | null = null;
    let cachedUrl: string | null = null;

    if (this.rss) {
      try {
        if (typeof this.rss.lookupCachedTorrentUrl === 'function') {
          const lookedUp = await this.rss.lookupCachedTorrentUrl(row.rssName, canonical);
          feedId = lookedUp.feedId;
          articleGuid = lookedUp.articleGuid;
          articleTitle = lookedUp.articleTitle;
          lastSyncedAt = lookedUp.lastSyncedAt;
          cachedUrl = lookedUp.torrentUrl;
        } else if (typeof this.rss.readSnapshot === 'function') {
          const snapshot = await this.rss.readSnapshot();
          const feed = snapshot.items.find(item => item.name === row.rssName);
          if (feed) {
            feedId = rssDownloadFeedId(feed);
            lastSyncedAt = feed.lastSyncedAt ?? null;
            const matched = feed.articles.find(a => (canonicalTorrentUrl(a.torrentURL) ?? a.torrentURL) === canonical);
            if (matched) {
              articleGuid = matched.id;
              articleTitle = matched.title;
              cachedUrl = matched.torrentURL ?? null;
            }
          }
        }
      } catch {
        // 本地文章缓存读取异常时回退按记录自身保存的动态链接校验时间戳。
      }
    }

    const bestUrl = pickFresherDynamicTorrentUrl(rawUrl, cachedUrl);
    if (!isDynamicTorrentUrlExpired(bestUrl, lastSyncedAt)) {
      return { expired: false, url: bestUrl };
    }

    const cursorVersion = feedId && articleGuid && articleTitle
      ? articleVersion({ id: articleGuid, title: articleTitle, torrentURL: canonical })
      : null;
    return { expired: true, feedId, cursorVersion };
  }

  /** 物理删除已超 4 分 30 秒有效期的动态签名下载记录，联动清理空壳媒体记录（保留已屏蔽媒体）并剔除匹配游标。 */
  private async purgeExpiredDynamicRecords(
    mediaId: string,
    expiredItems: Array<{ recordId: string; feedId: string | null; cursorVersion: string | null }>,
  ): Promise<{ deletedMedia: boolean }> {
    const recordIds = [...new Set(expiredItems.map(item => item.recordId))];
    if (!recordIds.length) return { deletedMedia: false };

    const outcome = await this.database.transaction(async manager => {
      const configRepo = manager.getRepository(SystemConfig);
      if (typeof configRepo?.findOne === 'function') {
        await configRepo.findOne({
          where: { name: rssDownloadConfigName }, lock: { mode: 'pessimistic_write' },
        });
      }
      const txDownloads = manager.getRepository(RssMediaRecord);
      const txMedia = manager.getRepository(RssMedia);

      if (recordIds.length === 1) {
        await txDownloads.delete({ id: recordIds[0] });
      } else {
        await txDownloads.delete({ id: In(recordIds) });
      }

      const media = await txMedia.findOneBy({ id: mediaId });
      if (!media) return { deletedMedia: false };

      const remaining = typeof txDownloads.find === 'function'
        ? (await txDownloads.find({ where: { mediaId }, order: { createdAt: 'ASC' } }))
          .filter(item => !recordIds.includes(item.id))
        : [];

      if (remaining.length === 0 && media.status !== 'blocked' && typeof txMedia.delete === 'function') {
        await txMedia.delete({ id: mediaId });
        return { deletedMedia: true };
      }

      if (remaining.length > 0 && typeof txMedia.update === 'function') {
        const endRecordType = media.type === 'av' ? 'av' : media.type === 'movie' ? 'movie' : 'season';
        const oldestEnded = remaining.find(item => item.type === endRecordType && item.status !== 'candidate') ?? null;
        await txMedia.update({ id: mediaId }, {
          isEnded: Boolean(oldestEnded),
          endedAt: oldestEnded?.createdAt ?? null,
        });
      }
      return { deletedMedia: false };
    });

    for (const recordId of recordIds) {
      await this.delivery.queue?.discard?.(recordId)?.catch?.(() => undefined);
      await this.replacements?.delete?.(recordId)?.catch?.(() => undefined);
    }
    if (this.redis) {
      for (const item of expiredItems) {
        if (item.feedId && item.cursorVersion) {
          await evictRssMatchCursorVersion(this.redis, item.feedId, item.cursorVersion).catch(() => undefined);
        }
      }
    }
    return outcome;
  }

  /** 将待追更综艺转为追更中：纯本地核对动态签名时效，有效期内批量晋升入队，超 4 分 30 秒跳过并删除对应记录。 */
  async followMedia(mediaId: string) {
    const outcome = await this.database.withAdvisoryLock(rssDownloadQueueLock, async () => {
      const [mediaRepo, ruleMap] = await Promise.all([
        this.database.getRepository(RssMedia),
        this.loadRuleMetaMap(),
      ]);
      const existingMedia = await mediaRepo.findOneBy({ id: mediaId });
      if (!existingMedia) throw new NotFoundException('RSS 媒体记录不存在');
      if (existingMedia.status !== 'candidate') throw new ConflictException('该媒体当前不处于待追更状态');

      const recordRepo = await this.database.getRepository(RssMediaRecord);
      const previewCandidates = await recordRepo.find({
        where: { mediaId, status: 'candidate' },
        order: { createdAt: 'ASC', id: 'ASC' },
      });
      const previewChecks = await Promise.all(previewCandidates.map(row => this.evaluateDynamicRecordUrl(row)));
      const hasValidPreviewCandidate = previewChecks.some(check => !check.expired);

      if (hasValidPreviewCandidate) {
        const qb = await this.qbittorrent.connect();
        const availableCategories = await qb.categories();
        const targetCategory = (existingMedia.ruleId ? ruleMap.get(existingMedia.ruleId)?.qbCategory : '')?.trim() ?? '';
        if (!targetCategory) {
          throw new BadRequestException('待追更媒体缺少有效的归属规则或 qBittorrent 保存分类，请检查关联规则');
        }
        if (!availableCategories.includes(targetCategory)) {
          throw new BadRequestException(`qBittorrent 中不存在保存分类「${targetCategory}」，请检查配置后再追更`);
        }
      }

      const defaultDays = await this.fallbackRetentionDays();
      return this.database.transaction(async manager => {
        await manager.getRepository(SystemConfig).findOne({
          where: { name: rssDownloadConfigName }, lock: { mode: 'pessimistic_write' },
        });
        const txMediaRepo = manager.getRepository(RssMedia);
        const txDownloads = manager.getRepository(RssMediaRecord);
        const media = await txMediaRepo.findOneBy({ id: mediaId });
        if (!media) throw new NotFoundException('RSS 媒体记录不存在');
        if (media.status !== 'candidate') throw new ConflictException('该媒体当前不处于待追更状态');

        const candidates = await txDownloads.find({
          where: { mediaId, status: 'candidate' },
          order: { createdAt: 'ASC', id: 'ASC' },
        });
        const evaluated = await Promise.all(
          candidates.map(async row => ({ row, check: await this.evaluateDynamicRecordUrl(row) })),
        );
        const expiredItems = evaluated
          .filter((entry): entry is { row: RssMediaRecord; check: { expired: true; feedId: string | null; cursorVersion: string | null } } => entry.check.expired)
          .map(entry => ({
            recordId: entry.row.id,
            feedId: entry.check.feedId,
            cursorVersion: entry.check.cursorVersion,
          }));
        const validEntries = evaluated
          .filter((entry): entry is { row: RssMediaRecord; check: { expired: false; url: string } } => !entry.check.expired);

        // 若原有待追更候选全部因动态签名超 4 分 30 秒失效，跳过追更并清理这些候选及无残留的空壳媒体记录。
        if (candidates.length > 0 && validEntries.length === 0) {
          const expiredIds = expiredItems.map(item => item.recordId);
          if (expiredIds.length > 0) {
            await txDownloads.delete({ id: In(expiredIds) });
          }
          const remaining = (await txDownloads.find({ where: { mediaId } }))
            .filter(item => !expiredIds.includes(item.id));
          let deletedMedia = false;
          if (remaining.length === 0 && typeof txMediaRepo.delete === 'function') {
            await txMediaRepo.delete({ id: mediaId });
            deletedMedia = true;
          }
          return {
            media: deletedMedia ? null : this.toMediaDetail(media, media.ruleId ? ruleMap.get(media.ruleId) : undefined, defaultDays),
            deletedMedia,
            queuedCount: 0,
            skippedCount: expiredIds.length,
            urls: [] as string[],
            expiredItems,
          };
        }

        const validCandidates = validEntries.map(entry => entry.row);
        const freshUrlById = new Map(validEntries.map(entry => [entry.row.id, entry.check.url]));
        const seasonCandidates = validCandidates.filter(row => row.type === 'season');
        const promoted = seasonCandidates.length > 0
          ? [seasonCandidates[seasonCandidates.length - 1]]
          : validCandidates.filter(row => row.type === 'episode');
        const promotedIds = new Set(promoted.map(row => row.id));
        const redundantIds = validCandidates.filter(row => !promotedIds.has(row.id)).map(row => row.id);
        const discardIds = [...expiredItems.map(item => item.recordId), ...redundantIds];

        if (discardIds.length > 0) {
          await txDownloads.delete({ id: In(discardIds) });
        }
        const now = new Date();
        const promotedUrls: string[] = [];
        for (const row of promoted) {
          const refreshedUrl = freshUrlById.get(row.id) || row.torrentURL;
          await txDownloads.update(
            { id: row.id, status: 'candidate' },
            {
              status: 'pending',
              ...(refreshedUrl !== row.torrentURL ? { torrentURL: refreshedUrl } : {}),
            },
          );
          if (refreshedUrl) promotedUrls.push(refreshedUrl);
        }

        const nextIsEnded = seasonCandidates.length > 0 ? true : media.isEnded;
        const nextEndedAt = seasonCandidates.length > 0 ? now : media.endedAt;
        await txMediaRepo.update({ id: mediaId }, {
          status: 'active',
          statusUpdatedAt: null,
          cleanupNote: null,
          isEnded: nextIsEnded,
          endedAt: nextEndedAt,
        });
        const updatedMedia: RssMedia = {
          ...media,
          status: 'active',
          statusUpdatedAt: null,
          cleanupNote: null,
          isEnded: nextIsEnded,
          endedAt: nextEndedAt,
        };
        const ruleMeta = updatedMedia.ruleId ? ruleMap.get(updatedMedia.ruleId) : undefined;
        return {
          media: this.toMediaDetail(updatedMedia, ruleMeta, defaultDays),
          deletedMedia: false,
          queuedCount: promoted.length,
          skippedCount: discardIds.length,
          urls: promotedUrls,
          expiredItems,
        };
      });
    });
    if (!outcome) throw new ConflictException('下载队列正在处理，请稍后重试');
    if (this.redis && outcome.expiredItems.length > 0) {
      for (const item of outcome.expiredItems) {
        if (item.feedId && item.cursorVersion) {
          await evictRssMatchCursorVersion(this.redis, item.feedId, item.cursorVersion).catch(() => undefined);
        }
      }
    }
    if (outcome.urls.length > 0) {
      await this.delivery.deliver(outcome.urls).catch(() => undefined);
    }
    return {
      media: outcome.media,
      ...(outcome.deletedMedia ? { deletedMedia: true } : {}),
      queuedCount: outcome.queuedCount,
      skippedCount: outcome.skippedCount,
    };
  }

  /** 在 active 与 keep_forever 之间切换单部作品的永久保留状态。 */
  async updateMediaRetention(mediaId: string, body: unknown) {
    if (!isJsonObject(body) || typeof body.keepForever !== 'boolean') {
      throw new BadRequestException('永久保留参数无效');
    }
    const keepForever = body.keepForever;
    const result = await this.database.withAdvisoryLock(rssDownloadQueueLock, async () => {
      const repository = await this.database.getRepository(RssMedia);
      const media = await repository.findOneBy({ id: mediaId });
      if (!media) throw new NotFoundException('RSS 媒体记录不存在');
      if (media.status === 'blocked') throw new ConflictException('已屏蔽的媒体不能设置永久保留');
      if (media.status === 'cleaned') throw new ConflictException('已到期删除的媒体不能设置永久保留');
      if (media.status === 'candidate') throw new ConflictException('待追更的综艺不能设置永久保留');
      const status: RssMediaStatus = keepForever ? 'keep_forever' : 'active';
      const statusUpdatedAt = keepForever ? new Date() : null;
      await repository.update({ id: mediaId }, { status, statusUpdatedAt, cleanupNote: null });
      return { id: mediaId, status, statusUpdatedAt, cleanupNote: null };
    });
    if (!result) throw new ConflictException('下载队列正在处理，请稍后重试');
    return result;
  }

  /** 解除作品屏蔽，恢复为正常状态并按现存完结记录重算完结标记。 */
  async unblockMedia(mediaId: string) {
    const result = await this.database.withAdvisoryLock(rssDownloadQueueLock, async () =>
      this.database.transaction(async manager => {
        await manager.getRepository(SystemConfig).findOne({
          where: { name: rssDownloadConfigName }, lock: { mode: 'pessimistic_write' },
        });
        const mediaRepo = manager.getRepository(RssMedia);
        const media = await mediaRepo.findOneBy({ id: mediaId });
        if (!media) throw new NotFoundException('RSS 媒体记录不存在');
        if (media.status !== 'blocked') throw new ConflictException('当前媒体未处于屏蔽状态');
        const endRecordType = media.type === 'av' ? 'av' : media.type === 'movie' ? 'movie' : 'season';
        const oldestEnded = await manager.getRepository(RssMediaRecord).findOne({
          where: { mediaId, type: endRecordType, status: Not('candidate') },
          select: { createdAt: true },
          order: { createdAt: 'ASC' },
        });
        const isEnded = Boolean(oldestEnded);
        const endedAt = oldestEnded?.createdAt ?? null;
        await mediaRepo.update({ id: mediaId }, {
          status: 'active', statusUpdatedAt: null, cleanupNote: null, isEnded, endedAt,
        });
        return { id: mediaId, status: 'active' as const, statusUpdatedAt: null, cleanupNote: null, isEnded, endedAt };
      }),
    );
    if (!result) throw new ConflictException('下载队列正在处理，请稍后重试');
    return result;
  }

  /** 组装媒体详情视图，供详情抽屉加载与编辑保存复用。 */
  private toMediaDetail(media: RssMedia, ruleMeta?: RuleMeta, fallbackDays = defaultRetentionDays) {
    const description = media.description ? extractDescriptionPayload(media.description) : null;
    return {
      id: media.id,
      type: media.type ?? 'series',
      name: media.name,
      nameZh: media.nameZh,
      displayName: media.nameZh ?? media.name,
      releaseYear: media.releaseYear,
      seasonNumber: media.seasonNumber,
      createdAt: media.createdAt,
      isEnded: media.isEnded,
      endedAt: media.endedAt,
      status: media.status,
      statusUpdatedAt: media.statusUpdatedAt,
      cleanupNote: media.cleanupNote,
      rootDir: media.rootDir ?? null,
      mixedDir: media.mixedDir ?? null,
      ruleId: media.ruleId ?? null,
      ruleName: ruleMeta?.name ?? null,
      jellyfinLibraryId: ruleMeta?.jellyfinLibraryId || null,
      jellyfinLibraryName: ruleMeta?.jellyfinLibraryName || null,
      qbCategory: ruleMeta?.qbCategory || null,
      retentionDays: ruleMeta?.retentionDays ?? fallbackDays,
      descriptionText: description?.text || null,
      descriptionImageCount: description?.imageUrls.length ?? 0,
    };
  }

  /** 修改单条媒体记录的元数据（兼容剧集、综艺、电影与成人 AV 番号），保留已固化的落盘目录与下载记录。 */
  async updateMediaMetadata(mediaId: string, body: unknown) {
    if (!isJsonObject(body)) throw new BadRequestException('媒体元数据参数无效');
    const parseOptionalName = (value: unknown, label: string): string | null => {
      if (value === null || value === undefined) return null;
      if (typeof value !== 'string') throw new BadRequestException(label + '格式无效');
      const trimmed = value.trim();
      if (!trimmed) return null;
      if (trimmed.length > 255 || /[\u0000-\u001f\u007f]/u.test(trimmed)) {
        throw new BadRequestException(label + '不能超过 255 个字符且不能包含控制字符');
      }
      return trimmed;
    };
    const rawNameZh = parseOptionalName(body.nameZh, '中文名称');
    const rawName = parseOptionalName(body.name, '英文名称或番号');
    if (!rawNameZh && !rawName) {
      throw new BadRequestException('中文名称与英文名称（或番号）至少填写一项');
    }
    if (body.releaseYear !== undefined && body.releaseYear !== null && body.releaseYear !== ''
        && typeof body.releaseYear !== 'string' && typeof body.releaseYear !== 'number') {
      throw new BadRequestException('发行年份格式无效');
    }

    const [ruleMap, defaultDays] = await Promise.all([
      this.loadRuleMetaMap(),
      this.fallbackRetentionDays(),
    ]);

    const result = await this.database.withAdvisoryLock(rssDownloadQueueLock, async () =>
      this.database.transaction(async manager => {
        await manager.getRepository(SystemConfig).findOne({
          where: { name: rssDownloadConfigName }, lock: { mode: 'pessimistic_write' },
        });
        const mediaRepo = manager.getRepository(RssMedia);
        const media = await mediaRepo.findOneBy({ id: mediaId });
        if (!media) throw new NotFoundException('RSS 媒体记录不存在');

        const mediaType = rssMediaType(media.type);
        let nextName = rawName;
        const nextNameZh = rawNameZh;
        let nextReleaseYear: string | null = null;
        let nextSeasonNumber = '';

        if (mediaType === 'av') {
          if (!rawName) throw new BadRequestException('成人(AV)记录必须保留明确的番号');
          nextName = rawName.toUpperCase();
          if (body.seasonNumber !== undefined && body.seasonNumber !== null && String(body.seasonNumber).trim() !== '') {
            throw new BadRequestException('成人(AV)记录不支持设置季号');
          }
          if (body.releaseYear !== undefined && body.releaseYear !== null && String(body.releaseYear).trim() !== '') {
            const parsedYear = normalizeReleaseYear(body.releaseYear as string | number);
            if (!parsedYear || isMovieCollectionYear(parsedYear)) {
              throw new BadRequestException('发行年份无效，请填写四位年份或留空');
            }
            nextReleaseYear = parsedYear;
          }
        } else {
          nextReleaseYear = normalizeReleaseYear(body.releaseYear as string | number | null | undefined);
          if (!nextReleaseYear) {
            throw new BadRequestException('发行年份无效，请填写四位年份（电影合集可填写如 2004-2017）');
          }
          if (mediaType === 'movie') {
            if (body.seasonNumber !== undefined && body.seasonNumber !== null && String(body.seasonNumber).trim() !== '') {
              throw new BadRequestException('电影不支持设置季号');
            }
          } else {
            if (isMovieCollectionYear(nextReleaseYear)) {
              throw new BadRequestException(`${mediaType === 'variety' ? '综艺' : '剧集'}不支持年份区间，请填写四位发行年份`);
            }
            if (typeof body.seasonNumber !== 'string' && typeof body.seasonNumber !== 'number') {
              throw new BadRequestException('季号无效，请使用如 01、01,02 或 S01-S09');
            }
            const normalizedSeason = normalizeSeasons(body.seasonNumber);
            if (!normalizedSeason || normalizedSeason.length > 128) {
              throw new BadRequestException('季号无效，请使用如 01、01,02 或 S01-S09');
            }
            nextSeasonNumber = normalizedSeason;
          }
        }

        const peers = await mediaRepo.find({ where: { type: mediaType } });
        const conflict = peers.some(other => {
          if (other.id === mediaId) return false;
          if (mediaType === 'av') {
            return Boolean(other.name && nextName && other.name.trim().toUpperCase() === nextName);
          }
          const sameName = other.nameZh && nextNameZh
            ? other.nameZh.trim() === nextNameZh
            : Boolean(other.name && nextName && other.name.trim().toLowerCase() === nextName.toLowerCase());
          if (!sameName) return false;
          if (mediaType === 'movie') {
            if (isMovieCollectionYear(other.releaseYear) !== isMovieCollectionYear(nextReleaseYear)) return false;
            return other.releaseYear === nextReleaseYear;
          }
          return normalizeSeasons(other.seasonNumber) === nextSeasonNumber && other.releaseYear === nextReleaseYear;
        });
        if (conflict) {
          throw new ConflictException('已存在相同身份的媒体记录，请核对后再保存');
        }

        await mediaRepo.update({ id: mediaId }, {
          name: nextName,
          nameZh: nextNameZh,
          releaseYear: nextReleaseYear,
          seasonNumber: nextSeasonNumber,
        });
        const updated: RssMedia = {
          ...media,
          name: nextName,
          nameZh: nextNameZh,
          releaseYear: nextReleaseYear,
          seasonNumber: nextSeasonNumber,
        };
        const ruleMeta = updated.ruleId ? ruleMap.get(updated.ruleId) : undefined;
        return this.toMediaDetail(updated, ruleMeta, defaultDays);
      }),
    );
    if (!result) throw new ConflictException('下载队列正在处理，请稍后重试');
    return result;
  }

  /** 按媒体读取媒体完整详情及其全部关联下载记录，供右侧详情抽屉一次加载。 */
  async listMediaRecords(mediaId: string) {
    const [mediaRepo, ruleMap, defaultDays] = await Promise.all([
      this.database.getRepository(RssMedia),
      this.loadRuleMetaMap(),
      this.fallbackRetentionDays(),
    ]);
    const media = await mediaRepo.findOneBy({ id: mediaId });
    if (!media) throw new NotFoundException('RSS 媒体记录不存在');
    const repository = await this.database.getRepository(RssMediaRecord);
    const records = await this.readRecordViews(
      await repository.find({ where: { mediaId }, order: { createdAt: 'DESC', id: 'DESC' } }),
      media,
      ruleMap,
    );
    const ruleMeta = media.ruleId ? ruleMap.get(media.ruleId) : undefined;
    return {
      media: this.toMediaDetail(media, ruleMeta, defaultDays),
      items: records.items,
    };
  }

  /** 返回全局最近的 100 条正式下载记录（排除未追更的待选候选）。 */
  async list() {
    const [repository, ruleMap] = await Promise.all([
      this.database.getRepository(RssMediaRecord),
      this.loadRuleMetaMap(),
    ]);
    return this.readRecordViews(
      await repository.find({
        where: { status: Not('candidate') },
        order: { createdAt: 'DESC', id: 'DESC' },
        take: 100,
        relations: { media: true },
      }),
      undefined,
      ruleMap,
    );
  }

  /** 纯只读返回本系统托管的活跃下载与待核对任务，聚合 Redis 队列阶段、规则归属与 qBittorrent 实时指标。 */
  async listActive() {
    const [repository, ruleMap] = await Promise.all([
      this.database.getRepository(RssMediaRecord),
      this.loadRuleMetaMap(),
    ]);
    const rows = await repository.find({
      where: { status: In(activeRssStatuses) },
      order: { createdAt: 'DESC', id: 'DESC' },
      relations: { media: true },
    });
    if (!rows.length) {
      return {
        qbAvailable: true,
        summary: { totalCount: 0, downloadingCount: 0, preparingCount: 0, needsReviewCount: 0, totalDlSpeed: 0 },
        items: [],
      };
    }

    const [{ torrents, qbAvailable }, schedule] = await Promise.all([
      this.progressWithStatus(rows),
      Promise.all(rows.map(row => this.delivery.queue.view(row.id).catch(() => undefined))),
    ]);

    let downloadingCount = 0;
    let preparingCount = 0;
    let needsReviewCount = 0;
    let totalDlSpeed = 0;
    const countedHashes = new Set<string>();

    const items = rows.map((row, index) => {
      const torrent = torrents.get(row.id);
      const identity = row.media;
      const totalSize = torrent?.size ?? null;
      const downloadedSize = totalSize !== null
        ? (torrent?.amountLeft !== undefined
          ? Math.max(0, totalSize - torrent.amountLeft)
          : torrent?.progress !== null && torrent?.progress !== undefined
            ? Math.round(totalSize * torrent.progress)
            : null)
        : null;
      const dlSpeed = torrent?.dlSpeed ?? null;
      const eta = torrent?.eta ?? null;

      if (row.status === 'needs_review') needsReviewCount += 1;
      else if (row.status === 'pending' || row.status === 'submitting') preparingCount += 1;
      else downloadingCount += 1;

      if (torrent && dlSpeed !== null && !countedHashes.has(torrent.hash)) {
        countedHashes.add(torrent.hash);
        totalDlSpeed += dlSpeed;
      }

      const effectiveRuleId = identity?.ruleId ?? null;
      const ruleMeta = effectiveRuleId ? ruleMap.get(effectiveRuleId) : undefined;
      return {
        id: row.id,
        mediaId: row.mediaId,
        type: row.type,
        mediaType: identity?.type ?? null,
        name: identity?.name ?? null,
        nameZh: identity?.nameZh ?? null,
        displayName: identity?.nameZh ?? identity?.name ?? null,
        releaseYear: identity?.releaseYear ?? null,
        seasonNumber: identity?.seasonNumber ?? null,
        ruleId: effectiveRuleId,
        ruleName: ruleMeta?.name ?? null,
        jellyfinLibraryId: ruleMeta?.jellyfinLibraryId || null,
        jellyfinLibraryName: ruleMeta?.jellyfinLibraryName || null,
        qbCategory: torrent?.category || ruleMeta?.qbCategory || null,
        episodes: row.episodes,
        title: row.title ?? null,
        rssName: row.rssName,
        source: row.source,
        status: row.status,
        torrentHash: row.torrentHash,
        phase: schedule[index]?.phase ?? null,
        reason: row.reason,
        message: row.message ?? schedule[index]?.message ?? null,
        nextAttemptAt: schedule[index]?.nextAttemptAt ?? null,
        downloadProgress: torrent?.progress ?? null,
        torrentState: torrent?.state ?? null,
        totalSize,
        downloadedSize,
        dlSpeed,
        eta,
        createdAt: row.createdAt,
      };
    });

    return {
      qbAvailable,
      summary: { totalCount: items.length, downloadingCount, preparingCount, needsReviewCount, totalDlSpeed },
      items,
    };
  }

  /** 合并 MariaDB 下载状态、Redis 过程提示及上游实时进度；待追更候选跳过上游与队列查询。 */
  private async readRecordViews(rows: RssMediaRecord[], media?: RssMedia, existingRuleMap?: Map<string, RuleMeta>) {
    if (!rows.length) return { items: [] };
    const ruleMap = existingRuleMap ?? await this.loadRuleMetaMap();
    const activeRows = rows.filter(row => row.status !== 'candidate');
    const [progress, replacements, scheduleList] = await Promise.all([
      activeRows.length ? this.progress(activeRows) : Promise.resolve(new Map<string, QBittorrentQueueTorrent>()),
      activeRows.length
        ? this.replacements.getMany(activeRows.map(row => row.id)).catch(() => new Map<string, RssReplacementState>())
        : Promise.resolve(new Map<string, RssReplacementState>()),
      activeRows.length ? Promise.all(activeRows.map(row => this.delivery.queue.view(row.id).catch(() => undefined))) : Promise.resolve([]),
    ]);
    const scheduleById = new Map(activeRows.map((row, idx) => [row.id, scheduleList[idx]]));
    const downloading = activeRows.filter(row => row.status === 'added'
      && ['downloading', 'forcedDL'].includes(progress.get(row.id)?.state ?? ''));
    if (downloading.length) {
      const repository = await this.database.getRepository(RssMediaRecord);
      await repository.update({ id: In(downloading.map(row => row.id)), status: 'added' }, { status: 'downloading' });
      downloading.forEach(row => { row.status = 'downloading'; });
    }
    return {
      items: rows.map(row => {
        const torrent = progress.get(row.id);
        const schedule = scheduleById.get(row.id);
        const identity = media ?? row.media;
        const effectiveRuleId = identity?.ruleId ?? null;
        const ruleMeta = effectiveRuleId ? ruleMap.get(effectiveRuleId) : undefined;
        return {
          id: row.id,
          mediaId: row.mediaId,
          type: row.type,
          name: identity?.name ?? null,
          nameZh: identity?.nameZh ?? null,
          displayName: identity?.nameZh ?? identity?.name ?? null,
          seasonNumber: identity?.seasonNumber ?? null,
          ruleId: effectiveRuleId,
          ruleName: ruleMeta?.name ?? null,
          jellyfinLibraryId: ruleMeta?.jellyfinLibraryId || null,
          jellyfinLibraryName: ruleMeta?.jellyfinLibraryName || null,
          qbCategory: torrent?.category || ruleMeta?.qbCategory || null,
          episodes: row.episodes,
          title: row.title ?? null,
          rssName: row.rssName,
          rssLink: row.rssLink ?? null,
          source: row.source,
          status: row.status,
          torrentHash: row.torrentHash,
          phase: schedule?.phase ?? null,
          reason: row.reason,
          message: row.message ?? schedule?.message ?? null,
          nextAttemptAt: schedule?.nextAttemptAt ?? null,
          downloadProgress: torrent?.progress ?? null,
          torrentState: torrent?.state ?? null,
          replacement: replacements.get(row.id) ?? null,
          createdAt: row.createdAt,
        };
      }),
    };
  }

  /** 读取已确认归属的文件清单。 */
  async listFiles(id: string) {
    const row = await (await this.database.getRepository(RssMediaRecord)).findOneBy({ id });
    if (!row) throw new NotFoundException('RSS 下载记录不存在');
    if (!row.torrentHash || (await this.replacements.get(id).catch(() => undefined))?.status === 'removed') return { items: [] };
    const qb = await this.qbittorrent.connect();
    const [torrent] = await qb.torrents({ hashes: row.torrentHash });
    if (!torrent || !ownsRssTorrent(row, torrent)) throw new ConflictException('无法核对 qBittorrent 任务归属');
    return { items: await qb.files(row.torrentHash) };
  }

  /** 按哈希批量回查，qBittorrent 暂不可用时仍可查看数据库记录。 */
  private async progress(rows: RssMediaRecord[]) {
    return (await this.progressWithStatus(rows)).torrents;
  }

  /** 按哈希批量回查并标记 qBittorrent 是否可达，供活跃任务列表降级提示。 */
  private async progressWithStatus(rows: RssMediaRecord[]): Promise<{
    torrents: Map<string, QBittorrentQueueTorrent>;
    qbAvailable: boolean;
  }> {
    const torrents = new Map<string, QBittorrentQueueTorrent>();
    const known = rows.filter(row => row.torrentHash);
    if (!known.length) return { torrents, qbAvailable: true };
    try {
      const qb = await this.qbittorrent.connect();
      for (let offset = 0; offset < known.length; offset += 100) {
        const batch = known.slice(offset, offset + 100);
        const hashes = [...new Set(batch.map(row => row.torrentHash))].join('|');
        const upstream = new Map((await qb.torrents({ hashes })).map(torrent => [torrent.hash, torrent]));
        for (const row of batch) {
          const torrent = upstream.get(row.torrentHash!);
          if (torrent && ownsRssTorrent(row, torrent)) torrents.set(row.id, torrent);
        }
      }
      return { torrents, qbAvailable: true };
    } catch {
      return { torrents, qbAvailable: false };
    }
  }

  /** 重试有明确失败结果的 RSS 记录：未建哈希的动态签名链接若已满 4 分 30 秒则不反拉订阅，直接跳过并删除对应记录。 */
  async retry(id: string) {
    const result = await this.database.withAdvisoryLock(rssDownloadQueueLock, async () => {
      const repository = await this.database.getRepository(RssMediaRecord);
      const row = await repository.findOneBy({ id });
      if (!row) throw new NotFoundException('RSS 下载记录不存在');
      if (row.status !== 'failed' || row.source !== 'rss') throw new ConflictException('只有失败的订阅下载记录可以重试');
      if (!row.torrentHash) {
        const urlCheck = await this.evaluateDynamicRecordUrl(row);
        if (urlCheck.expired) {
          const purged = await this.purgeExpiredDynamicRecords(row.mediaId, [{
            recordId: row.id,
            feedId: urlCheck.feedId,
            cursorVersion: urlCheck.cursorVersion,
          }]);
          return { id, skippedExpired: true, deletedRecord: true, deletedMedia: purged.deletedMedia };
        }
        await repository.update({ id }, {
          status: 'pending',
          message: null,
          ...(urlCheck.url && urlCheck.url !== row.torrentURL ? { torrentURL: urlCheck.url } : {}),
        });
      } else {
        await repository.update({ id }, { status: 'submitting', message: null });
      }
      await this.delivery.queue.discard(id).catch(() => undefined);
      await this.delivery.queue.enqueue(id, rssQueuePhase(row)).catch(() => undefined);
      return { id };
    });
    if (!result) throw new ConflictException('下载队列正在处理，请稍后重试');
    return result;
  }

  /** 删除全集、电影或成人(AV)下载记录并重算媒体的完结标记和完结时间。 */
  async deleteSeasonRecord(id: string) {
    const result = await this.database.withAdvisoryLock(rssDownloadQueueLock, async () => {
      await this.database.transaction(async manager => {
        await manager.getRepository(SystemConfig).findOne({
          where: { name: rssDownloadConfigName }, lock: { mode: 'pessimistic_write' },
        });
        const downloads = manager.getRepository(RssMediaRecord);
        const row = await downloads.findOneBy({ id });
        if (!row || (row.type !== 'season' && row.type !== 'movie' && row.type !== 'av')) {
          throw new NotFoundException('RSS 全集、电影或成人下载记录不存在');
        }
        if (row.status === 'candidate') throw new ConflictException('待追更候选记录不能单独删除，请直接追更或删除该媒体');
        if (row.status === 'submitting') throw new ConflictException('任务正在提交，请稍后重试');
        await downloads.delete({ id, type: row.type });
        const oldestEnded = await downloads.findOne({
          where: { mediaId: row.mediaId, type: row.type, status: Not('candidate') },
          select: { createdAt: true },
          order: { createdAt: 'ASC' },
        });
        await manager.getRepository(RssMedia).update({ id: row.mediaId }, {
          isEnded: Boolean(oldestEnded),
          endedAt: oldestEnded?.createdAt ?? null,
        });
      });
      await this.delivery.queue.discard(id).catch(() => undefined);
      await this.replacements.delete(id).catch(() => this.logger.warn('记录清理后缓存失效失败'));
      return { id };
    });
    if (!result) throw new ConflictException('下载队列正在处理，请稍后重试');
    return result;
  }

  /** 在共用锁内领取 Redis 任务，持久化状态后再释放租约。 */
  async runOnce(): Promise<boolean> {
    if (this.stopped || !(await this.configs.get<RssDownloadSettings>(rssDownloadConfigName))?.enabled) return false;
    return await this.database.withAdvisoryLock(rssDownloadQueueLock, async () => {
      const queue = this.delivery.queue;
      const lease = await queue.claim(leaseMs);
      if (!lease) return false;
      const repository = await this.database.getRepository(RssMediaRecord);
      const row = await repository.findOne({ where: { id: lease.id }, relations: { media: true } });
      if (!row || !runnableRssStatuses.includes(row.status)) return queue.finish(lease);
      let result: WorkResult = { delayMs: pollDelay };
      const { settings } = await this.preferences.snapshot();
      if (settings.enabled && !this.stopped) {
        const fileCheck = rssQueuePhase(row) === 'files' ? await queue.fileCheckWindow(row.id) : null;
        if (fileCheck && fileCheck.remainingMs <= 0) {
          result = await this.finishFileCheckTimeout(repository, row, lease);
        } else if (fileCheck && fileCheck.waitMs > 0) {
          result = { delayMs: fileCheck.waitMs, message: '等待首次检查任务状态和文件清单' };
        } else {
          try {
            result = await this.process(repository, row, lease, settings, await this.qbittorrent.connect());
          } catch {
            const persisted = await repository.findOneBy({ id: row.id });
            if (!persisted || !runnableRssStatuses.includes(persisted.status)) return queue.finish(lease);
            Object.assign(row, persisted);
            result = await this.defer(
              repository,
              row,
              lease,
              'qBittorrent 操作暂不可用，将继续核对',
              rssQueuePhase(row) === 'files' ? undefined : maxMetadataProbes,
            );
          }
          if (fileCheck && rssQueuePhase(row) === 'files' && typeof result.delayMs === 'number' && result.delayMs > 0) {
            const { remainingMs } = await queue.fileCheckWindow(row.id);
            result = remainingMs <= 0
              ? await this.finishFileCheckTimeout(repository, row, lease, result.message)
              : { ...result, delayMs: Math.min(result.delayMs, remainingMs) };
          }
        }
      }
      if (!runnableRssStatuses.includes(row.status)) return queue.finish(lease);
      return queue.reschedule(lease, { ...result, phase: rssQueuePhase(row), message: result.message ?? '' });
    }) ?? false;
  }

  /** 核对上游任务、保存选集并启动；统一使用记录固化的单一 qbCategory 分类，电影与成人(AV)均全文件下载且不改目录名。 */
  private async process(
    repository: DownloadRepository,
    row: RssMediaRecord,
    lease: RssQueueLease,
    settings: RssDownloadSettings,
    qb: QBittorrentDownloadClient,
  ): Promise<WorkResult> {
    if (!row.media || row.source !== 'rss') return this.finish(repository, row, lease, 'failed', '下载记录缺少媒体关联');
    if (row.media.status === 'blocked') return this.finish(repository, row, lease, 'skipped', '媒体已屏蔽，已跳过下载');
    const tag = temporaryRssTag(row);
    const rssTag = row.rssName?.trim();
    if (!rssTag || rssTag === tag || /[,\u0000-\u001f\u007f]/u.test(rssTag)) {
      return this.finish(repository, row, lease, 'failed', '订阅名称无法作为单个 qBittorrent 标签');
    }
    if (row.status === 'submitting' && !row.torrentHash) return { delayMs: '+inf', message: '等待 qBittorrent 新增回调' };
    const matches = row.torrentHash
      ? (await qb.torrents({ hashes: row.torrentHash })).filter(torrent => ownsRssTorrent(row, torrent))
      : (await qb.torrents({ tag })).filter(torrent => torrent.tags.includes(tag));
    if (matches.length > 1) return this.finish(repository, row, lease, 'needs_review', '临时标签关联多个 qBittorrent 任务');
    const torrent = matches[0];
    if (!torrent) {
      if (row.torrentHash) return this.defer(repository, row, lease, '无法按哈希核对 qBittorrent 任务归属', maxProbes);
      return this.add(repository, row, lease, settings, qb);
    }
    if (!row.torrentHash) {
      if (await repository.existsBy({ torrentHash: torrent.hash })) {
        return this.finish(repository, row, lease, 'needs_review', '该哈希已关联其他任务');
      }
      await this.delivery.queue.fileCheckWindow(row.id);
      await this.save(repository, row, lease, { torrentHash: torrent.hash, status: 'submitting' });
      return { delayMs: rssFileCheckIntervalMs, message: '等待首次检查任务状态和文件清单' };
    }
    if (!stoppedState.test(torrent.state) && !runningState.test(torrent.state)) {
      return this.deferFileReadiness(repository, row, lease, '等待 qBittorrent 任务停止（' + torrent.state + '）');
    }

    const isFullTorrent = row.type === 'movie' || row.type === 'av';
    const isSeason = row.type === 'season';
    const category = await this.resolveMediaCategory(row.media);
    if (!category || torrent.category !== category || !(await qb.categories()).includes(category)) {
      return this.defer(repository, row, lease, '下载分类不可用或与已添加任务不符', maxProbes);
    }

    let activeTorrent = torrent;
    let files = await qb.files(activeTorrent.hash);
    if (!files.length) return this.deferFileReadiness(repository, row, lease, '等待 qBittorrent 提供文件清单');
    if (runningState.test(activeTorrent.state)) {
      if (isFullTorrent) {
        if (!row.torrentFiles) {
          const enabledIndexes = files.filter(file => file.priority > 0).map(file => file.index);
          await this.save(repository, row, lease, {
            torrentFiles: enabledIndexes.length ? enabledIndexes : files.map(file => file.index),
          });
        }
        return this.finish(
          repository,
          row,
          lease,
          observedTorrentStatus(activeTorrent, files, row.torrentFiles ?? [], true) ?? 'added',
          null,
        );
      }
      if (!row.torrentFiles || !hasExpectedFilePriorities(files, row.torrentFiles)) {
        await this.confirmLease(lease);
        await qb.stop(activeTorrent.hash);
        return this.finish(repository, row, lease, 'needs_review', '启动后文件优先级与已核对选集不一致，任务已停止');
      }
      return this.finish(repository, row, lease, observedTorrentStatus(activeTorrent, files, row.torrentFiles) ?? 'added', null);
    }

    // 选集前：分集归入 mixed_dir（.Mixed），全集补中文前缀；电影与成人(AV)均保留原种子目录不改名（同分类下与剧集物理隔离）。
    if (!row.torrentFiles) {
      const targetDir = !isSeason && !isFullTorrent ? await this.resolveEpisodeMixedDir(row.media, lease) : null;
      const renamePlan = targetDir
        ? planEpisodeDirectoryRename(activeTorrent, files, targetDir)
        : (isSeason && row.media.isEnded)
          ? planSeasonDirectoryRename(activeTorrent, files, row.media)
          : null;
      if (renamePlan) {
        const directoryLabel = isSeason ? '全集保存目录' : '分集保存目录';
        const waiting = '等待 qBittorrent 更新' + directoryLabel;
        if (renamePlan.status === 'rename') {
          let rejected = false;
          try {
            if (renamePlan.kind === 'folder') {
              await this.confirmLease(lease);
              await qb.renameFolder(activeTorrent.hash, renamePlan.oldPath, renamePlan.newPath);
            } else {
              for (const entry of renamePlan.entries) {
                await this.confirmLease(lease);
                await qb.renameFile(activeTorrent.hash, entry.oldPath, entry.newPath);
              }
            }
          } catch (error) {
            if (error instanceof QBittorrentRenameRejected) {
              rejected = true;
              this.logger.warn(`${directoryLabel}重命名被 qBittorrent 拒绝（${row.id}），降级保留原目录`);
            } else {
              throw error;
            }
          }
          if (!rejected) {
            const [reloaded] = await qb.torrents({ hashes: activeTorrent.hash });
            if (!reloaded || !ownsRssTorrent(row, reloaded)) {
              return this.deferFileReadiness(repository, row, lease, waiting);
            }
            const reloadedFiles = await qb.files(reloaded.hash);
            const prefixReadback = targetDir ? null : planSeasonDirectoryRename(reloaded, reloadedFiles, row.media);
            const verified = targetDir
              ? planEpisodeDirectoryRename(reloaded, reloadedFiles, targetDir).status === 'aligned'
              : renamePlan.kind === 'folder' && prefixReadback?.status === 'aligned' && prefixReadback.root === renamePlan.newPath;
            if (!reloadedFiles.length || !stoppedState.test(reloaded.state) || !verified) {
              return this.deferFileReadiness(repository, row, lease, waiting);
            }
            activeTorrent = reloaded;
            files = reloadedFiles;
          }
        } else if (renamePlan.status === 'wait') {
          return this.deferFileReadiness(repository, row, lease, waiting);
        } else if (renamePlan.status === 'skip') {
          this.logger.warn(`保留${directoryLabel}（${row.id}）：${renamePlan.reason}`);
        }
      }
    }

    if (isFullTorrent) {
      // 电影与成人(AV)默认全文件下载，不调用 filePrio 修改文件优先级，完整保留外挂字幕、特典与图片。
      if (!row.torrentFiles) {
        const enabledIndexes = files.filter(file => file.priority > 0).map(file => file.index);
        await this.save(repository, row, lease, {
          episodes: '',
          torrentFiles: enabledIndexes.length ? enabledIndexes : files.map(file => file.index),
        });
      }
    } else if (!row.torrentFiles || !hasExpectedFilePriorities(files, row.torrentFiles)) {
      let selection;
      try {
        selection = planTorrentFiles(
          files,
          { seasonNumber: row.media.seasonNumber, episodes: row.episodes, type: row.type },
          settings.excludeExtraVideos ?? true,
        );
      } catch (error) {
        return this.finish(repository, row, lease, 'failed', error instanceof Error ? error.message : '文件匹配失败');
      }
      await this.confirmLease(lease);
      await qb.setPriority(activeTorrent.hash, selection.disabled, 0);
      await this.confirmLease(lease);
      await qb.setPriority(activeTorrent.hash, selection.enabled, 1);
      if (!hasExpectedFilePriorities(await qb.files(activeTorrent.hash), selection.enabled)) {
        return this.defer(repository, row, lease, '文件优先级回读不一致，暂不启动下载', maxProbes);
      }
      await this.save(repository, row, lease, { episodes: selection.episodes, torrentFiles: selection.enabled });
    }

    if (isFullTorrent || isSeason) {
      await this.persistRootDir(row.media, files, lease);
    }

    const [current] = await qb.torrents({ hashes: activeTorrent.hash });
    if (!current || !ownsRssTorrent(row, current) || current.category !== category || runningState.test(current.state)) {
      return this.defer(repository, row, lease, '任务归属、分类或停止状态变化，等待核对', maxProbes);
    }
    if (!stoppedState.test(current.state)) {
      return this.deferFileReadiness(repository, row, lease, '等待 qBittorrent 任务停止（' + current.state + '）');
    }
    await this.finalizeTag(qb, current, tag, rssTag, lease);
    if (row.message) await this.save(repository, row, lease, { message: null });
    if (
      activeTorrent.progress === 1
      && row.torrentFiles
      && observedTorrentStatus(activeTorrent, await qb.files(activeTorrent.hash), row.torrentFiles, isFullTorrent) === 'completed'
    ) {
      return this.finish(repository, row, lease, 'completed', null);
    }
    if (this.stopped || !(await this.preferences.snapshot()).settings.enabled) return { delayMs: retryDelay };
    if (lease.phase === 'starting' && lease.probes >= maxProbes) {
      return this.finish(repository, row, lease, 'needs_review', '无法确认 qBittorrent 启动结果');
    }
    await this.confirmLease(lease);
    await qb.start(activeTorrent.hash);
    return { delayMs: retryDelay, probe: true };
  }

  /** 全集、电影或成人(AV)任务持久化种子唯一的顶层目录名（或单文件名），供媒体识别与到期定向清理精确核对。 */
  private async persistRootDir(media: RssMedia, files: Array<{ name: string }>, lease: RssQueueLease): Promise<void> {
    const rootDir = extractTorrentRootDir(files);
    if (!rootDir || media.rootDir === rootDir) return;
    await this.confirmLease(lease);
    const mediaRepo = await this.database.getRepository(RssMedia);
    await mediaRepo.update({ id: media.id }, { rootDir });
    media.rootDir = rootDir;
  }

  /** 优先复用已固化的分集混合目录；首次处理分集时基于媒体信息生成并原子写入 rss_media.mixed_dir。 */
  private async resolveEpisodeMixedDir(media: RssMedia, lease: RssQueueLease): Promise<string | null> {
    const existing = media.mixedDir?.trim();
    if (existing) return existing;
    const generated = episodeSaveDirectoryName(media);
    if (!generated) return null;
    await this.confirmLease(lease);
    const mediaRepo = await this.database.getRepository(RssMedia);
    const updated = await mediaRepo.update({ id: media.id, mixedDir: IsNull() }, { mixedDir: generated });
    if (updated.affected === 1) {
      media.mixedDir = generated;
      return generated;
    }
    const latest = await mediaRepo.findOneBy({ id: media.id });
    const resolved = latest?.mixedDir?.trim() || generated;
    media.mixedDir = resolved;
    return resolved;
  }

  /** 已选文件入库后切换标签，使重启时可从数据库选集确认归属。 */
  private async finalizeTag(
    qb: QBittorrentDownloadClient,
    torrent: QBittorrentQueueTorrent,
    temporary: string,
    permanent: string,
    lease: RssQueueLease,
  ) {
    if (!torrent.tags.includes(permanent)) {
      await this.confirmLease(lease);
      await qb.addTag(torrent.hash, permanent);
    }
    const [tagged] = await qb.torrents({ hashes: torrent.hash });
    if (!tagged || tagged.hash !== torrent.hash || !tagged.tags.includes(permanent)) throw new Error('未能确认订阅标签');
    if (tagged.tags.includes(temporary)) {
      if ((await qb.torrents({ tag: temporary })).some(task => task.hash !== torrent.hash && task.tags.includes(temporary))) {
        throw new Error('临时标签关联多条任务');
      }
      await this.confirmLease(lease);
      await qb.deleteTemporaryTag(temporary);
      if ((await qb.tags()).includes(temporary)) throw new Error('未能确认临时标签已清理');
    }
  }

  /** 在 Redis 预留添加间隔并先写入提交意图，再按所属作品规则当前的 qbCategory 向 qBittorrent 发送。 */
  private async add(
    repository: DownloadRepository,
    row: RssMediaRecord,
    lease: RssQueueLease,
    settings: RssDownloadSettings,
    qb: QBittorrentDownloadClient,
  ): Promise<WorkResult> {
    const rawUrl = row.torrentURL;
    if (!rawUrl || !hasRssTorrent({ torrentURL: rawUrl })) return this.finish(repository, row, lease, 'failed', '种子地址无效');
    const urlCheck = await this.evaluateDynamicRecordUrl(row);
    if (urlCheck.expired) {
      await this.confirmLease(lease);
      await this.purgeExpiredDynamicRecords(row.mediaId, [{
        recordId: row.id,
        feedId: urlCheck.feedId,
        cursorVersion: urlCheck.cursorVersion,
      }]);
      row.status = 'skipped';
      return { delayMs: 0 };
    }
    const url = urlCheck.url;
    if (lease.attempts >= maxAddAttempts) return this.finish(repository, row, lease, 'failed', 'qBittorrent 多次拒绝添加');
    const category = await this.resolveMediaCategory(row.media);
    if (!category || !(await qb.categories()).includes(category)) {
      return this.defer(repository, row, lease, '下载分类不可用，请检查规则分类', maxProbes);
    }
    const magnet = /^magnet:\?/iu.test(url);
    if (magnet) {
      const xt = new URL(url).searchParams.getAll('xt').find(value => /^urn:btih:[a-f0-9]{40}$/iu.test(value));
      if (xt && (await qb.torrents({ hashes: xt.slice('urn:btih:'.length).toLowerCase() })).length) {
        return this.finish(repository, row, lease, 'skipped', 'qBittorrent 已存在相同磁力任务');
      }
    }
    const mode = await qb.addMode(magnet);
    if (this.stopped || !(await this.preferences.snapshot()).settings.enabled) return { delayMs: retryDelay };
    const available = await this.delivery.queue.reserveAddition(lease, settings.queueAddIntervalSeconds * 1000);
    if (available !== 0) return { delayMs: available > 0 ? Math.max(1, available - Date.now()) : retryDelay };
    await this.save(repository, row, lease, { status: 'submitting' });
    await this.alerts?.report(
      {
        kind: 'download',
        id: row.id,
        subject: row.media?.nameZh || row.media?.name || row.title || row.id,
        reason: rssAddUnconfirmedReason,
        awaitingAdd: true,
      },
      rssAddAlertDelayMs,
    );
    let hash: string | null = null;
    try {
      await this.confirmLease(lease);
      hash = await qb.add(url, category, temporaryRssTag(row), mode);
    } catch (error) {
      if (error instanceof QBittorrentAddRejected) {
        if (lease.attempts + 1 >= maxAddAttempts) return this.finish(repository, row, lease, 'failed', 'qBittorrent 多次拒绝添加');
        await this.save(repository, row, lease, { status: 'pending' });
        return { delayMs: retryDelay, message: error.message };
      }
    }
    if (hash) {
      if (await repository.existsBy({ torrentHash: hash })) {
        return this.finish(repository, row, lease, 'needs_review', '返回的哈希已关联其他任务');
      }
      await this.delivery.queue.fileCheckWindow(row.id);
      await this.save(repository, row, lease, { torrentHash: hash });
      return { delayMs: rssFileCheckIntervalMs, message: '等待首次检查任务状态和文件清单' };
    }
    return { delayMs: '+inf', message: '等待 qBittorrent 新增回调' };
  }

  /** 不能确认添加或启动结果时回查，达到上限后保留记录待核对。 */
  private async defer(
    repository: DownloadRepository,
    row: RssMediaRecord,
    lease: RssQueueLease,
    message: string,
    max?: number,
  ): Promise<WorkResult> {
    if (row.status === 'submitting' && !row.torrentHash) return { delayMs: '+inf', message };
    if (max !== undefined && lease.probes + 1 >= max) {
      return this.finish(repository, row, lease, row.status === 'submitting' ? 'needs_review' : 'failed', message);
    }
    return { delayMs: retryDelay, message, probe: true };
  }

  /** 选集已保存但仍未就绪时，继续沿用首次确认哈希的等待窗口。 */
  private async deferFileReadiness(
    repository: DownloadRepository,
    row: RssMediaRecord,
    lease: RssQueueLease,
    message: string,
  ): Promise<WorkResult> {
    if (!row.torrentFiles?.length) return this.defer(repository, row, lease, message);
    const { remainingMs } = await this.delivery.queue.fileCheckWindow(row.id);
    if (remainingMs <= 0) return this.finishFileCheckTimeout(repository, row, lease, message);
    return { delayMs: Math.min(rssFileCheckIntervalMs, remainingMs), message, probe: true };
  }

  /** 文件检查窗口到期时保留最近原因，供管理员核对原任务。 */
  private finishFileCheckTimeout(repository: DownloadRepository, row: RssMediaRecord, lease: RssQueueLease, reason?: string) {
    return this.finish(
      repository,
      row,
      lease,
      'needs_review',
      '等待文件检查超时：' + (reason || lease.message || '尚未确认任务状态和文件清单'),
    );
  }

  /** 保存终态后由执行循环清除本次任务。 */
  private async finish(
    repository: DownloadRepository,
    row: RssMediaRecord,
    lease: RssQueueLease,
    status: RssMediaRecord['status'],
    message: string | null,
  ): Promise<WorkResult> {
    await this.save(repository, row, lease, { status, message });
    if ((status === 'failed' || status === 'needs_review') && message) {
      await this.alerts?.report({
        kind: 'download',
        id: row.id,
        subject: row.media?.nameZh || row.media?.name || row.title || row.id,
        reason: message,
      });
    }
    return { delayMs: 0 };
  }

  /** 持久化业务状态之前刷新租约，失效执行者不再写入。 */
  private async save(repository: DownloadRepository, row: RssMediaRecord, lease: RssQueueLease, changes: Partial<RssMediaRecord>) {
    await this.confirmLease(lease);
    if ((await repository.update({ id: row.id, status: row.status }, changes)).affected !== 1) {
      throw new Error('RSS 下载记录已变化');
    }
    Object.assign(row, changes);
  }

  /** 写入数据库或修改 qBittorrent 之前确认执行权未过期。 */
  private async confirmLease(lease: RssQueueLease) {
    if (!await this.delivery.queue.renew(lease, leaseMs)) throw new Error('RSS 下载租约已失效');
  }

  /** 空闲时等待下一次领取，已处理任务后可继续领取。 */
  private schedule(wait: number) {
    if (this.stopped) return;
    this.timer = setTimeout(async () => {
      let worked = false;
      try { worked = await this.runOnce(); }
      catch { this.logger.warn('RSS 下载队列暂不可用，将稍后重试'); }
      finally { this.schedule(worked ? 0 : pollDelay); }
    }, wait).unref();
  }
}
