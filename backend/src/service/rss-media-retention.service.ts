import { ConflictException, Injectable, Logger, NotFoundException, OnApplicationBootstrap, OnApplicationShutdown, OnModuleInit, Optional } from '@nestjs/common';
import { LessThanOrEqual } from 'typeorm';
import type { Repository } from 'typeorm';
import { MediaRecognitionRecord } from '../model/media-recognition.entity';
import type { RssDownloadSettings } from '../model/rss-download-preferences.model';
import { rssDownloadQueueLock } from '../model/rss-download-queue.model';
import type { QBittorrentQueueTorrent } from '../model/rss-download-queue.model';
import { RssDownloadRule } from '../model/rss-download-rule.entity';
import { RssMediaRecord } from '../model/rss-media-record.entity';
import { RssMedia } from '../model/rss-media.entity';
import { rssDownloadConfigName } from '../model/rss-media.model';
import { SystemConfig } from '../model/system-config.entity';
import { dailyTimeToCron } from '../util/cron';
import { extractPathSeasons, extractPathYears, jellyfinSearchTerms, pathMatchesAvCode, pathMatchesMediaName, pathMatchesMediaYear, relativeMovieLibraryPath, relativeSeriesLibraryPath, sameSeasonSet } from '../util/jellyfin-media-match';
import { libraryForSavePath } from '../util/media-completion-path';
import { defaultRetentionCheckTime, defaultRetentionDays, defaultRssDownloadSettings, nextDailyCheckTime } from '../util/rss-download-match';
import { hasOwnContentPath } from '../util/rss-download-replacement';
import { normalizeSeasons } from '../util/rss-media-title';
import { ownsRssTorrent, temporaryRssTag } from '../util/rss-queue-records';
import { DatabaseService } from './database.service';
import { JellyfinService } from './jellyfin.service';
import type { JellyfinClient, JellyfinMovieSummary, JellyfinSeriesSummary } from './jellyfin.service';
import { QBittorrentDownloadService } from './qbittorrent-download.service';
import type { QBittorrentDownloadClient } from './qbittorrent-download.service';
import { RssDownloadPreferencesService } from './rss-download-preferences.service';
import { RssQueueDeliveryService } from './rss-queue-delivery.service';
import { RssReplacementCacheService } from './rss-replacement-cache.service';
import { ScheduledTaskService } from './scheduled-task.service';
import { SystemConfigService } from './system-config.service';
import { WorkflowNotificationService } from './workflow-notification.service';

export const rssRetentionTaskKey = 'rss.retention';
const defaultRssRetentionCron = '0 3 * * *';
const configRetryDelayMs = 60_000;
const maxCleanupNoteLength = 255;

type TorrentCheckResult = { ok: true } | { ok: false; reason: string };

/** 截断清理提示以匹配数据库字段长度上限。 */
function truncateNote(value: string | null): string | null {
  if (!value) return null;
  return value.length > maxCleanupNoteLength ? value.slice(0, maxCleanupNoteLength) : value;
}

/** 统一负责完结剧集到期自动清理、一键屏蔽清理与 Jellyfin 媒体联动删除。 */
@Injectable()
export class RssMediaRetentionService implements OnModuleInit, OnApplicationBootstrap, OnApplicationShutdown {
  private readonly logger = new Logger(RssMediaRetentionService.name);
  private timer?: NodeJS.Timeout;
  private running = false;
  private stopped = false;

  /** 注入共享数据库、配置、qBittorrent、Jellyfin、队列缓存与统一调度中心。 */
  constructor(
    private readonly database: DatabaseService,
    private readonly configs: SystemConfigService,
    private readonly preferences: RssDownloadPreferencesService,
    private readonly qbittorrent: QBittorrentDownloadService,
    private readonly jellyfin: JellyfinService,
    private readonly replacements: RssReplacementCacheService,
    private readonly delivery: RssQueueDeliveryService,
    private readonly alerts?: WorkflowNotificationService,
    @Optional() private readonly scheduler?: ScheduledTaskService,
  ) {}

  /** 向统一调度中心注册完结剧集到期自动清理任务。 */
  onModuleInit(): void {
    this.scheduler?.register({
      taskKey: rssRetentionTaskKey,
      name: '完结剧集到期自动清理',
      moduleName: 'RSS 下载',
      modulePath: '/admin/rss-download',
      description: '按 Cron 计划巡检满保留天数的已完结剧季与电影，清理 qBittorrent 任务并联动删除 Jellyfin 媒体。',
      defaultEnabled: false,
      defaultCron: defaultRssRetentionCron,
      resolveLegacyConfig: async () => {
        const settings = await this.configs.get<RssDownloadSettings>(rssDownloadConfigName);
        if (!settings) return null;
        return {
          enabled: Boolean(settings.retentionCleanupEnabled),
          cron: dailyTimeToCron(settings.retentionCheckTime, defaultRssRetentionCron),
        };
      },
      onConfigSaved: async entry => {
        // 同步回写保留状态展示所需的 retentionCleanupEnabled 开关。
        await this.configs.update<RssDownloadSettings>(rssDownloadConfigName, current => ({
          ...(current ?? defaultRssDownloadSettings),
          retentionCleanupEnabled: entry.enabled,
        }), { ...defaultRssDownloadSettings });
      },
      handler: async ({ trigger }) => this.runExpiredCleanupWithSummary(new Date(), { force: trigger === 'manual' }),
    });
  }

  /** 启动后若未接入统一调度中心则按持久化配置排定下一次每日清理检查，避免白天重启立即删文件。 */
  onApplicationBootstrap(): void {
    if (!this.scheduler) void this.scheduleNext();
  }

  /** 应用退出时取消未触发的定时任务。 */
  onApplicationShutdown(): void {
    this.stopped = true;
    clearTimeout(this.timer);
  }

  /** 管理员修改下载配置后立即按最新开关和时刻重新排程。 */
  async reschedule(): Promise<void> {
    if (this.stopped) return;
    if (this.scheduler) {
      await this.scheduler.reschedule(rssRetentionTaskKey);
      return;
    }
    clearTimeout(this.timer);
    this.timer = undefined;
    await this.scheduleNext();
  }

  /** 执行一轮完结到期自动清理；不依赖 qBittorrent 种子状态，满保留天数即执行清理并联动删除 Jellyfin 媒体。 */
  async runExpiredCleanupOnce(now: Date = new Date()): Promise<boolean> {
    const result = await this.runExpiredCleanupWithSummary(now, { force: false });
    return result.status === 'succeeded';
  }

  /** 执行一轮完结到期清理并返回结构化结果摘要；手动立即执行时可忽略定时开关。 */
  async runExpiredCleanupWithSummary(
    now: Date = new Date(),
    options?: { force?: boolean },
  ): Promise<{ status: 'succeeded' | 'skipped'; summary: string }> {
    const force = Boolean(options?.force);
    if (this.stopped) return { status: 'skipped', summary: '服务正在停止，已跳过' };
    if (!force && !(await this.configs.get<RssDownloadSettings>(rssDownloadConfigName))?.retentionCleanupEnabled) {
      return { status: 'skipped', summary: '到期自动清理未开启，已跳过' };
    }
    // 复用队列咨询锁，避免与新任务入队、整季替换或手动屏蔽并发操作同一批种子。
    const outcome = await this.database.withAdvisoryLock(rssDownloadQueueLock, async () => {
      if (this.stopped) return { status: 'skipped' as const, summary: '服务正在停止，已跳过' };
      const { settings } = await this.preferences.snapshot();
      if (!force && !settings.retentionCleanupEnabled) {
        return { status: 'skipped' as const, summary: '到期自动清理未开启，已跳过' };
      }
      const fallbackDays = settings.retentionDays ?? defaultRetentionDays;
      const ruleDaysById = new Map<string, number>();
      try {
        const ruleRepo = await this.database.getRepository(RssDownloadRule);
        const rules = await ruleRepo.find({ select: { id: true, retentionDays: true } });
        for (const rule of rules) {
          if (typeof rule.retentionDays === 'number' && rule.retentionDays >= 1) {
            ruleDaysById.set(rule.id, rule.retentionDays);
          }
        }
      } catch {
        // 测试桩未提供规则表仓储时安全回退全局兜底保留天数。
      }
      const minRetentionDays = Math.min(fallbackDays, ...ruleDaysById.values());
      const minCutoff = new Date(now.getTime() - minRetentionDays * 86_400_000);
      const mediaRepo = await this.database.getRepository(RssMedia);
      const candidates = await mediaRepo.find({
        where: { status: 'active', isEnded: true, endedAt: LessThanOrEqual(minCutoff) },
        order: { endedAt: 'ASC', id: 'ASC' },
      });
      const dueList = candidates.filter(media => {
        if (!media.endedAt) return false;
        const effectiveDays = (media.ruleId ? ruleDaysById.get(media.ruleId) : undefined) ?? fallbackDays;
        return media.endedAt.getTime() <= now.getTime() - effectiveDays * 86_400_000;
      });
      if (!dueList.length) {
        return { status: 'succeeded' as const, summary: '本轮无到期可清理的完结媒体' };
      }

      const recordRepo = await this.database.getRepository(RssMediaRecord);
      let qb: QBittorrentDownloadClient | undefined;
      let library: QBittorrentQueueTorrent[] | undefined;
      let processed = 0;
      let failed = 0;

      for (const media of dueList) {
        if (this.stopped) break;
        try {
          const result = await this.cleanExpiredMedia(mediaRepo, recordRepo, media, qb, library, now);
          qb = result.qb;
          library = result.library;
          processed++;
        } catch {
          failed++;
          this.logger.warn('单部完结剧集到期清理暂不可用，将在下次巡检重试');
          await this.saveCleanupNote(mediaRepo, media, '到期清理暂不可用，将在下次巡检重试', false).catch(() => undefined);
        }
      }
      return {
        status: 'succeeded' as const,
        summary: `到期 ${dueList.length} 部，已处理 ${processed} 部，失败 ${failed} 部`,
      };
    });
    return outcome ?? { status: 'skipped', summary: '下载队列正在处理中，本轮已跳过' };
  }

  /** 屏蔽指定剧季：立即阻断再入库，清理关联分集/全集任务与记录，并联动删除 Jellyfin 对应媒体。 */
  async blockMedia(mediaId: string, now: Date = new Date()) {
    const outcome = await this.database.withAdvisoryLock(rssDownloadQueueLock, async () => {
      const mediaRepo = await this.database.getRepository(RssMedia);
      const recordRepo = await this.database.getRepository(RssMediaRecord);
      const media = await mediaRepo.findOneBy({ id: mediaId });
      if (!media) throw new NotFoundException('RSS 媒体记录不存在');

      const records = await recordRepo.find({ where: { mediaId } });
      const submittingWithoutHash = records.filter(row => row.status === 'submitting' && !row.torrentHash);
      let qb: QBittorrentDownloadClient | undefined;
      if (submittingWithoutHash.length) {
        try {
          qb = await this.qbittorrent.connect();
        } catch {
          throw new ConflictException('该剧季有下载任务正在提交中，且 qBittorrent 暂不可用，请稍后重试屏蔽');
        }
        for (const row of submittingWithoutHash) {
          const tag = temporaryRssTag(row);
          const tasks = (await qb.torrents({ tag })).filter(task => task.tags.includes(tag));
          if (tasks.length !== 1) {
            throw new ConflictException('该剧季有下载任务正在提交中，请稍后重试屏蔽');
          }
          const boundHash = tasks[0].hash;
          const ownerCount = await recordRepo.countBy({ torrentHash: boundHash });
          if (ownerCount > 0) throw new ConflictException('正在提交的任务哈希已关联其他记录，请稍后人工核对');
          await recordRepo.update({ id: row.id }, { torrentHash: boundHash });
          row.torrentHash = boundHash;
        }
      }

      const wasAlreadyBlocked = media.status === 'blocked';
      const wasCandidate = media.status === 'candidate';
      const statusUpdatedAt = wasAlreadyBlocked && media.statusUpdatedAt ? media.statusUpdatedAt : now;
      // 锁定配置行先落库 blocked 状态，与并发 RSS 扫描及手动导入事务严格互斥，第一时间阻断再入库。
      await this.database.transaction(async manager => {
        await manager.getRepository(SystemConfig).findOne({
          where: { name: rssDownloadConfigName }, lock: { mode: 'pessimistic_write' },
        });
        await manager.getRepository(RssMedia).update({ id: mediaId }, {
          status: 'blocked', statusUpdatedAt,
        });
      });

      let deletedRecords = 0;
      let deletedTorrents = 0;
      const failures: string[] = [];
      const pathsToRefresh: string[] = [];

      const unhashed = records.filter(row => !row.torrentHash);
      for (const row of unhashed) {
        await this.discardRecordArtifacts(row.id);
        await recordRepo.delete({ id: row.id });
        deletedRecords++;
      }

      const hashed = records.filter((row): row is RssMediaRecord & { torrentHash: string } => Boolean(row.torrentHash));
      if (hashed.length) {
        let library: QBittorrentQueueTorrent[] | null = null;
        try {
          qb ??= await this.qbittorrent.connect();
          library = await qb.torrents();
        } catch {
          failures.push('qBittorrent 暂不可用，已屏蔽但仍有任务待清理');
        }

        if (qb && library) {
          let currentLibrary: QBittorrentQueueTorrent[] = library;
          for (const row of hashed) {
            const task = currentLibrary.find(item => item.hash === row.torrentHash);
            if (!task) {
              await this.discardRecordArtifacts(row.id);
              await recordRepo.delete({ id: row.id });
              deletedRecords++;
              continue;
            }
            const verdict = await this.verifyTorrentForCleanup(recordRepo, row, task);
            if (!verdict.ok) {
              failures.push(verdict.reason);
              continue;
            }
            this.collectRefreshPaths(pathsToRefresh, task);
            try {
              await qb.deleteTorrentWithFiles(task.hash);
              const stillThere = await qb.torrents({ hashes: task.hash });
              if (stillThere.length) {
                failures.push('qBittorrent 未能确认任务已移除，请稍后重试清理');
                continue;
              }
            } catch {
              failures.push('删除 qBittorrent 任务或文件失败，请稍后重试清理');
              continue;
            }
            await this.discardRecordArtifacts(row.id);
            await recordRepo.delete({ id: row.id });
            currentLibrary = currentLibrary.filter(item => item.hash !== task.hash);
            deletedRecords++;
            deletedTorrents++;
          }
        }
      }

      const remaining = await recordRepo.find({ where: { mediaId }, order: { createdAt: 'ASC' } });
      const endRecordType = media.type === 'av' ? 'av' : media.type === 'movie' ? 'movie' : 'season';
      const oldestEnded = remaining.find(row => row.type === endRecordType) ?? null;
      const isEnded = Boolean(oldestEnded);
      const endedAt = oldestEnded?.createdAt ?? null;
      // 待追更候选媒体从未落盘至 qBittorrent 与 Jellyfin，无须调用 Jellyfin 清理；其余状态无残留失败时执行清理。
      const skipJellyfin = wasCandidate && hashed.length === 0;
      const treatMissingAsClean = wasAlreadyBlocked && pathsToRefresh.length === 0;
      const jellyfinNote = failures.length === 0 && !skipJellyfin
        ? await this.cleanupJellyfinMedia(media, pathsToRefresh, treatMissingAsClean)
        : null;
      const cleanupNote = truncateNote(failures[0] ?? jellyfinNote);

      await mediaRepo.update({ id: mediaId }, {
        status: 'blocked', statusUpdatedAt, isEnded, endedAt, cleanupNote,
      });

      return {
        id: mediaId, status: 'blocked' as const, statusUpdatedAt, isEnded, endedAt, cleanupNote,
        deletedRecords, deletedTorrents, remainingRecords: remaining.length,
      };
    });
    if (!outcome) throw new ConflictException('下载队列正在处理，请稍后重试');
    return outcome;
  }

  /** 彻底删除指定媒体记录：先核对并清理 qBittorrent 任务、本地文件与下载记录，再联动清理 Jellyfin 并移除 rss_media。 */
  async deleteMedia(mediaId: string) {
    const outcome = await this.database.withAdvisoryLock(rssDownloadQueueLock, async () => {
      const mediaRepo = await this.database.getRepository(RssMedia);
      const recordRepo = await this.database.getRepository(RssMediaRecord);
      const media = await mediaRepo.findOneBy({ id: mediaId });
      if (!media) throw new NotFoundException('RSS 媒体记录不存在');

      const records = await recordRepo.find({ where: { mediaId } });
      if (records.some(row => row.status === 'submitting')) {
        throw new ConflictException('该媒体有下载任务正在提交中，请稍后重试删除');
      }

      let deletedRecords = 0;
      let deletedTorrents = 0;
      const failures: string[] = [];
      const pathsToRefresh: string[] = [];

      const unhashed = records.filter(row => !row.torrentHash);
      for (const row of unhashed) {
        await this.discardRecordArtifacts(row.id);
        await recordRepo.delete({ id: row.id });
        deletedRecords++;
      }

      const hashed = records.filter((row): row is RssMediaRecord & { torrentHash: string } => Boolean(row.torrentHash));
      if (hashed.length) {
        let qb: QBittorrentDownloadClient | null = null;
        let library: QBittorrentQueueTorrent[] | null = null;
        try {
          qb = await this.qbittorrent.connect();
          library = await qb.torrents();
        } catch {
          failures.push('qBittorrent 暂不可用，仍有任务待清理，未删除媒体记录');
        }

        if (qb && library) {
          let currentLibrary: QBittorrentQueueTorrent[] = library;
          for (const row of hashed) {
            const task = currentLibrary.find(item => item.hash === row.torrentHash);
            if (!task) {
              await this.discardRecordArtifacts(row.id);
              await recordRepo.delete({ id: row.id });
              deletedRecords++;
              continue;
            }
            const verdict = await this.verifyTorrentForCleanup(recordRepo, row, task);
            if (!verdict.ok) {
              failures.push(verdict.reason);
              continue;
            }
            this.collectRefreshPaths(pathsToRefresh, task);
            try {
              await qb.deleteTorrentWithFiles(task.hash);
              const stillThere = await qb.torrents({ hashes: task.hash });
              if (stillThere.length) {
                failures.push('qBittorrent 未能确认任务已移除，请稍后重试删除');
                continue;
              }
            } catch {
              failures.push('删除 qBittorrent 任务或文件失败，请稍后重试删除');
              continue;
            }
            await this.discardRecordArtifacts(row.id);
            await recordRepo.delete({ id: row.id });
            currentLibrary = currentLibrary.filter(item => item.hash !== task.hash);
            deletedRecords++;
            deletedTorrents++;
          }
        }
      }

      const endRecordType = media.type === 'av' ? 'av' : media.type === 'movie' ? 'movie' : 'season';
      if (failures.length > 0) {
        const remaining = await recordRepo.find({ where: { mediaId }, order: { createdAt: 'ASC' } });
        const oldestEnded = remaining.find(row => row.type === endRecordType) ?? null;
        const cleanupNote = truncateNote(failures[0]);
        await mediaRepo.update({ id: mediaId }, {
          isEnded: Boolean(oldestEnded),
          endedAt: oldestEnded?.createdAt ?? null,
          cleanupNote,
        });
        return {
          id: mediaId, deleted: false, deletedRecords, deletedTorrents,
          remainingRecords: remaining.length, cleanupNote,
        };
      }

      // 待追更候选媒体从未落盘至 qBittorrent 与 Jellyfin，跳过 Jellyfin 清理直接删库；其余状态未匹配视为无残留。
      const skipJellyfin = media.status === 'candidate' && hashed.length === 0;
      const jellyfinNote = skipJellyfin ? null : truncateNote(await this.cleanupJellyfinMedia(media, pathsToRefresh, true));

      // 锁定配置行互斥并发 RSS 扫描与手动导入，复查确认无新增关联记录后再删除 rss_media，避免外键冲突。
      const removed = await this.database.transaction(async manager => {
        await manager.getRepository(SystemConfig).findOne({
          where: { name: rssDownloadConfigName }, lock: { mode: 'pessimistic_write' },
        });
        const txRecords = manager.getRepository(RssMediaRecord);
        const remaining = await txRecords.find({ where: { mediaId }, order: { createdAt: 'ASC' } });
        if (remaining.length > 0) {
          const oldestEnded = remaining.find(row => row.type === endRecordType) ?? null;
          const raceNote = '删除期间有新任务入库，请重试删除';
          await manager.getRepository(RssMedia).update({ id: mediaId }, {
            isEnded: Boolean(oldestEnded),
            endedAt: oldestEnded?.createdAt ?? null,
            cleanupNote: raceNote,
          });
          return { deleted: false, remainingRecords: remaining.length, cleanupNote: raceNote };
        }
        await manager.getRepository(RssMedia).delete({ id: mediaId });
        return { deleted: true, remainingRecords: 0, cleanupNote: jellyfinNote };
      });

      return {
        id: mediaId,
        deleted: removed.deleted,
        deletedRecords,
        deletedTorrents,
        remainingRecords: removed.remainingRecords,
        cleanupNote: removed.cleanupNote,
      };
    });
    if (!outcome) throw new ConflictException('下载队列正在处理，请稍后重试');
    return outcome;
  }

  /** 清理单部到期完结剧集：有对应 qBittorrent 任务则核对删除，随后统一执行 Jellyfin 搜索删除并标记 cleaned。 */
  private async cleanExpiredMedia(
    mediaRepo: Repository<RssMedia>,
    recordRepo: Repository<RssMediaRecord>,
    media: RssMedia,
    qb: QBittorrentDownloadClient | undefined,
    library: QBittorrentQueueTorrent[] | undefined,
    now: Date,
  ): Promise<{ qb: QBittorrentDownloadClient | undefined; library: QBittorrentQueueTorrent[] | undefined }> {
    const records = await recordRepo.find({ where: { mediaId: media.id } });
    const targets = records.filter((row): row is RssMediaRecord & { torrentHash: string } => Boolean(row.torrentHash));
    const pathsToRefresh: string[] = [];
    let currentQb = qb;
    let currentLibrary = library;

    if (targets.length) {
      if (!currentQb || !currentLibrary) {
        try {
          currentQb = await this.qbittorrent.connect();
          currentLibrary = await currentQb.torrents();
        } catch {
          await this.saveCleanupNote(mediaRepo, media, 'qBittorrent 暂不可用，将在下次巡检重试', false);
          return { qb: currentQb, library: currentLibrary };
        }
      }

      const presentTargets: Array<{ record: RssMediaRecord & { torrentHash: string }; task: QBittorrentQueueTorrent }> = [];

      // 先完成该剧季全部现存任务的归属核对，任一任务归属异常则跳过整部剧集，防止误删。
      for (const record of targets) {
        const task = currentLibrary.find(item => item.hash === record.torrentHash);
        if (!task) continue;
        const verdict = await this.verifyTorrentForCleanup(recordRepo, record, task);
        if (!verdict.ok) {
          await this.saveCleanupNote(mediaRepo, media, verdict.reason);
          return { qb: currentQb, library: currentLibrary };
        }
        presentTargets.push({ record, task });
      }

      for (const { record, task } of presentTargets) {
        this.collectRefreshPaths(pathsToRefresh, task);
        try {
          await currentQb.deleteTorrentWithFiles(task.hash);
          if ((await currentQb.torrents({ hashes: task.hash })).length) throw new Error('任务仍存在');
        } catch {
          await this.saveCleanupNote(mediaRepo, media, 'qBittorrent 未能确认任务移除，将在下次巡检重试');
          return { qb: currentQb, library: currentLibrary };
        }
        await this.discardRecordArtifacts(record.id);
        currentLibrary = currentLibrary.filter(item => item.hash !== task.hash);
      }
    }

    const jellyfinNote = await this.cleanupJellyfinMedia(media, pathsToRefresh);
    // 保留 isEnded=true 与 endedAt，防止后续 RSS 扫描重新抓回同一季。
    const saved = await mediaRepo.update({ id: media.id }, {
      status: 'cleaned', statusUpdatedAt: now, cleanupNote: truncateNote(jellyfinNote),
    });
    if (saved.affected === 1 && jellyfinNote) await this.reportCleanup(media, jellyfinNote);
    return { qb: currentQb, library: currentLibrary };
  }

  /** 按名称搜索 Jellyfin（中文优先、英文兜底），核对路径的名称、季号与年份后唯一命中即删除，异常时降级刷新。 */
  private async cleanupJellyfinMedia(
    media: RssMedia,
    fallbackPaths: string[],
    treatMissingAsClean = false,
  ): Promise<string | null> {
    let client: JellyfinClient;
    try {
      client = await this.jellyfin.connect();
    } catch (error) {
      const text = error instanceof Error ? error.message : '';
      if (text.includes('请先配置 Jellyfin')) return null;
      return '无法连接 Jellyfin 清理媒体';
    }

    let libraries;
    try {
      libraries = await client.libraries();
    } catch {
      return '无法读取 Jellyfin 媒体库列表';
    }

    let boundLibraryId = '';
    if (media.ruleId) {
      try {
        const ruleRepo = await this.database.getRepository(RssDownloadRule);
        if (typeof ruleRepo?.findOneBy === 'function') {
          const rule = await ruleRepo.findOneBy({ id: media.ruleId });
          boundLibraryId = rule?.jellyfinLibraryId?.trim() ?? '';
        } else if (typeof ruleRepo?.find === 'function') {
          const rules = await ruleRepo.find();
          boundLibraryId = rules.find(item => item.id === media.ruleId)?.jellyfinLibraryId?.trim() ?? '';
        }
      } catch {
        boundLibraryId = '';
      }
    }
    const boundLibraries = boundLibraryId ? libraries.filter(library => library.id === boundLibraryId) : [];
    // 若媒体已绑定明确目标库且该库仍存在于 Jellyfin，严格限定在该库内检索删除；若该库已被删则按媒体类型降级核对。
    const scopedLibraries = boundLibraries.length ? boundLibraries : libraries;

    const fallbackRefresh = async (reason: string, extraPaths: string[] = []): Promise<string> => {
      const matchedLibraries = new Set<string>();
      for (const path of [...fallbackPaths, ...extraPaths]) {
        const library = libraryForSavePath(libraries, path);
        if (library) matchedLibraries.add(library.id);
      }
      if (!matchedLibraries.size && boundLibraries.length && (fallbackPaths.length > 0 || extraPaths.length > 0)) {
        matchedLibraries.add(boundLibraries[0].id);
      }
      if (!matchedLibraries.size) return reason;
      try {
        for (const libraryId of matchedLibraries) await client.refreshLibrary(libraryId);
        return reason + '，已降级刷新媒体库';
      } catch {
        return reason + '，且 Jellyfin 媒体库刷新失败';
      }
    };

    const deleteExactMatches = async (matches: Array<{ id: string; path: string }>): Promise<string | null> => {
      const failedPaths: string[] = [];
      for (const match of matches) {
        try {
          await client.deleteItem(match.id);
          await this.markRecognitionRemoved(match.id);
        } catch {
          failedPaths.push(match.path);
        }
      }
      if (failedPaths.length) {
        return fallbackRefresh('部分或全部 Jellyfin 媒体删除失败', failedPaths);
      }
      return null;
    };

    if (media.type === 'av') {
      const code = media.name?.trim().toUpperCase() ?? '';
      if (!code) {
        return fallbackRefresh('成人(AV)记录缺少明确番号，跳过 Jellyfin 自动删除');
      }
      let avSearchResults: JellyfinMovieSummary[] = [];
      try {
        avSearchResults = await client.searchMovies(code);
      } catch {
        return fallbackRefresh('搜索 Jellyfin 成人(AV)条目失败');
      }
      const matchAndDeleteAv = async (items: JellyfinMovieSummary[]): Promise<{ handled: boolean; note: string | null }> => {
        const matches = items.flatMap(item => {
          const located = relativeMovieLibraryPath(scopedLibraries, item.path);
          if (!located) return [];
          if (!pathMatchesAvCode(located.relativePath, code, media.rootDir)) return [];
          return [{ id: item.id, path: item.path! }];
        });
        if (!matches.length) return { handled: false, note: null };
        return { handled: true, note: await deleteExactMatches(matches) };
      };
      const avSearchOutcome = await matchAndDeleteAv(avSearchResults);
      if (avSearchOutcome.handled) return avSearchOutcome.note;

      const avMovieLibraries = scopedLibraries.filter(library => library.mediaType === 'movie');
      if (avMovieLibraries.length) {
        const allMovies: JellyfinMovieSummary[] = [];
        try {
          const seen = new Set<string>();
          for (const library of avMovieLibraries) {
            for (const item of await client.listMovies(library.id)) {
              if (seen.has(item.id)) continue;
              seen.add(item.id);
              allMovies.push(item);
            }
          }
        } catch {
          return fallbackRefresh('读取 Jellyfin 电影库条目列表失败');
        }
        const avFallbackOutcome = await matchAndDeleteAv(allMovies);
        if (avFallbackOutcome.handled) return avFallbackOutcome.note;
      }

      if (treatMissingAsClean) return null;
      return fallbackRefresh('未在目标 Jellyfin 电影库匹配到对应番号条目');
    }

    if (media.type === 'movie') {
      if (media.releaseYear === null) {
        return fallbackRefresh('电影缺少发行年份，跳过 Jellyfin 自动删除');
      }
      let movieSearchResults: JellyfinMovieSummary[] = [];
      try {
        for (const term of jellyfinSearchTerms(media.name, media.nameZh)) {
          movieSearchResults = await client.searchMovies(term);
          if (movieSearchResults.length) break;
        }
      } catch {
        return fallbackRefresh('搜索 Jellyfin 电影失败');
      }
      const matchAndDeleteMovies = async (items: JellyfinMovieSummary[]): Promise<{ handled: boolean; note: string | null }> => {
        const matches = items.flatMap(item => {
          const located = relativeMovieLibraryPath(scopedLibraries, item.path);
          if (!located) return [];
          if (!pathMatchesMediaName(located.relativePath, media.name, media.nameZh)) return [];
          if (!pathMatchesMediaYear(located.relativePath, media.releaseYear!)) return [];
          return [{ id: item.id, path: item.path! }];
        });
        if (!matches.length) return { handled: false, note: null };
        return { handled: true, note: await deleteExactMatches(matches) };
      };
      const movieSearchOutcome = await matchAndDeleteMovies(movieSearchResults);
      if (movieSearchOutcome.handled) return movieSearchOutcome.note;

      const movieLibraries = scopedLibraries.filter(library => library.mediaType === 'movie');
      if (movieLibraries.length) {
        const allMovies: JellyfinMovieSummary[] = [];
        try {
          const seen = new Set<string>();
          for (const library of movieLibraries) {
            for (const item of await client.listMovies(library.id)) {
              if (seen.has(item.id)) continue;
              seen.add(item.id);
              allMovies.push(item);
            }
          }
        } catch {
          return fallbackRefresh('读取 Jellyfin 电影列表失败');
        }
        const movieFallbackOutcome = await matchAndDeleteMovies(allMovies);
        if (movieFallbackOutcome.handled) return movieFallbackOutcome.note;
      }

      if (treatMissingAsClean) return null;
      return fallbackRefresh('未在 Jellyfin 匹配到对应电影');
    }

    const normalizedSeasons = normalizeSeasons(media.seasonNumber);
    const targetSeasons = normalizedSeasons ? normalizedSeasons.split(',') : [];
    if (!targetSeasons.length) {
      return fallbackRefresh('媒体季号无效，跳过 Jellyfin 自动删除');
    }
    const allLaterSeasons = targetSeasons.every(season => Number(season) > 1);
    if (media.releaseYear === null && !allLaterSeasons) {
      return fallbackRefresh('媒体缺少发行年份，跳过 Jellyfin 自动删除');
    }

    let searchResults: Awaited<ReturnType<JellyfinClient['searchSeries']>> = [];
    try {
      for (const term of jellyfinSearchTerms(media.name, media.nameZh)) {
        searchResults = await client.searchSeries(term);
        if (searchResults.length) break;
      }
    } catch {
      return fallbackRefresh('搜索 Jellyfin 媒体失败');
    }

    const matchAndDelete = async (items: JellyfinSeriesSummary[]): Promise<{ handled: boolean; note: string | null }> => {
      const nameCandidates = items.flatMap(item => {
        const located = relativeSeriesLibraryPath(scopedLibraries, item.path);
        if (!located) return [];
        if (!pathMatchesMediaName(located.relativePath, media.name, media.nameZh)) return [];
        return [{
          id: item.id, path: item.path!, library: located.library,
          relativePath: located.relativePath,
          seasons: extractPathSeasons(located.relativePath),
        }];
      });

      // 第一层：严格年份优先（分支 A 路径带季号、分支 B 路径不带季号）。
      const strictCandidates = media.releaseYear === null
        ? []
        : nameCandidates.filter(item => pathMatchesMediaYear(item.relativePath, media.releaseYear!));

      // 分支 A：路径已精确核对名称、年份与季号集合，允许多版本或分集/全集目录一并删除。
      const exactMatches = strictCandidates.filter(item => item.seasons.length > 0 && sameSeasonSet(item.seasons, targetSeasons));
      if (exactMatches.length) {
        return { handled: true, note: await deleteExactMatches(exactMatches) };
      }

      // 分支 B：路径本身未带季号时，仅在严格年份唯一命中单部剧集时核对其子季目录，避免跨季误删。
      const seasonlessMatches = strictCandidates.filter(item => item.seasons.length === 0);
      if (seasonlessMatches.length > 1) {
        return { handled: true, note: await fallbackRefresh('Jellyfin 命中多条同名媒体，跳过自动删除', seasonlessMatches.map(item => item.path)) };
      }
      if (seasonlessMatches.length === 1) {
        const target = seasonlessMatches[0];
        try {
          const seasons = await client.seriesSeasons(target.id);
          const targetSet = new Set(targetSeasons);
          const seasonCode = (value: number | null) => value === null ? null : String(value).padStart(2, '0');
          const hasOtherSeasons = seasons.some(season => {
            const code = seasonCode(season.seasonNumber);
            return code === null || !targetSet.has(code);
          });
          if (!seasons.length || !hasOtherSeasons) {
            return { handled: true, note: await this.deleteJellyfinSeries(client, target.id, fallbackRefresh, [target.path]) };
          }
          const matchedSeasons = seasons.filter(season => {
            const code = seasonCode(season.seasonNumber);
            return code !== null && targetSet.has(code);
          });
          const matchedCodes = new Set(matchedSeasons.map(season => seasonCode(season.seasonNumber)!));
          const allIsolated = targetSeasons.every(season => matchedCodes.has(season))
            && matchedSeasons.every(season => hasOwnContentPath(season.path, target.path));
          if (!allIsolated) {
            return { handled: true, note: await fallbackRefresh('Jellyfin 剧集包含其他季且无法隔离目标季目录，跳过自动删除', [target.path]) };
          }
          for (const season of matchedSeasons) {
            await client.deleteItem(season.id);
          }
          await client.refreshLibrary(target.library.id).catch(() => undefined);
          return { handled: true, note: null };
        } catch {
          return { handled: true, note: await fallbackRefresh('删除 Jellyfin 目标季失败', [target.path]) };
        }
      }

      // 第二层：目标季号全部 > 01 且严格年份未命中时，仅在分支 A（路径带明确季号）放宽年份，
      // 若命中多条记录则要求目录中独立年份唯一，防止跨年代同名翻拍剧误删。
      if (allLaterSeasons) {
        const relaxedExactMatches = nameCandidates.filter(item => item.seasons.length > 0 && sameSeasonSet(item.seasons, targetSeasons));
        if (relaxedExactMatches.length) {
          const distinctYears = new Set(relaxedExactMatches.flatMap(item => extractPathYears(item.relativePath)));
          if (relaxedExactMatches.length > 1 && distinctYears.size > 1) {
            return { handled: true, note: await fallbackRefresh('后续季放宽年份后命中多个不同年份的 Jellyfin 媒体，跳过自动删除', relaxedExactMatches.map(item => item.path)) };
          }
          return { handled: true, note: await deleteExactMatches(relaxedExactMatches) };
        }
      }

      return { handled: false, note: null };
    };

    const searchOutcome = await matchAndDelete(searchResults);
    if (searchOutcome.handled) return searchOutcome.note;

    // Jellyfin SearchTerm 仅检索刮削元数据名称（不检索磁盘路径），译名/简繁不同时兜底按目标剧集库全量路径核对。
    const seriesLibraries = scopedLibraries.filter(library => library.mediaType === 'series');
    if (seriesLibraries.length) {
      let allSeries: JellyfinSeriesSummary[] = [];
      try {
        const seen = new Set<string>();
        for (const library of seriesLibraries) {
          for (const item of await client.listSeries(library.id)) {
            if (seen.has(item.id)) continue;
            seen.add(item.id);
            allSeries.push(item);
          }
        }
      } catch {
        return fallbackRefresh('读取 Jellyfin 剧集列表失败');
      }
      const fallbackOutcome = await matchAndDelete(allSeries);
      if (fallbackOutcome.handled) return fallbackOutcome.note;
    }

    if (treatMissingAsClean) return null;
    return fallbackRefresh('未在 Jellyfin 匹配到对应媒体');
  }

  /** 删除唯一确认的 Jellyfin 剧集条目，并同步标记本地识别记录为 removed。 */
  private async deleteJellyfinSeries(
    client: JellyfinClient,
    seriesId: string,
    fallbackRefresh: (reason: string, extraPaths?: string[]) => Promise<string>,
    extraPaths: string[],
  ): Promise<string | null> {
    try {
      await client.deleteItem(seriesId);
    } catch {
      return fallbackRefresh('删除 Jellyfin 媒体失败', extraPaths);
    }
    await this.markRecognitionRemoved(seriesId);
    return null;
  }

  /** 将已被删除的 Jellyfin 剧集在媒体识别表中标记为已移除，失败不影响清理主流程。 */
  private async markRecognitionRemoved(jellyfinItemId: string): Promise<void> {
    try {
      const repository = await this.database.getRepository(MediaRecognitionRecord);
      await repository.update({ jellyfinItemId }, { status: 'removed', message: '已随 RSS 清理或屏蔽从 Jellyfin 删除' });
    } catch {
      // 识别记录同步失败不影响清理结果。
    }
  }

  /** 仅核对任务哈希唯一性与工具箱归属，不再校验本地保存路径或跨任务路径重叠。 */
  private async verifyTorrentForCleanup(
    recordRepo: Repository<RssMediaRecord>,
    record: RssMediaRecord & { torrentHash: string },
    target: QBittorrentQueueTorrent,
  ): Promise<TorrentCheckResult> {
    if (await recordRepo.countBy({ torrentHash: record.torrentHash }) !== 1) {
      return { ok: false, reason: '种子哈希与多条下载记录关联，跳过自动删除' };
    }
    if (!ownsRssTorrent(record, target)) {
      return { ok: false, reason: '无法确认 qBittorrent 任务归属，跳过自动删除' };
    }
    return { ok: true };
  }

  /** 收集已删任务对应的本地保存路径，供 Jellyfin 降级刷新定位媒体库。 */
  private collectRefreshPaths(bucket: string[], task: QBittorrentQueueTorrent): void {
    const candidate = task.savePath?.trim() || task.contentPath?.trim();
    if (candidate && !bucket.includes(candidate)) bucket.push(candidate);
  }

  /** 清理单条下载记录在 Redis 中的队列调度项和替换缓存。 */
  private async discardRecordArtifacts(recordId: string): Promise<void> {
    await this.delivery.queue.discard(recordId).catch(() => undefined);
    await this.replacements.delete(recordId).catch(() => undefined);
  }

  /** 仅在提示文本实际变化时落库，减少无意义写操作。 */
  private async saveCleanupNote(mediaRepo: Repository<RssMedia>, media: RssMedia, note: string, immediate = true): Promise<void> {
    const next = truncateNote(note);
    const repeated = media.cleanupNote === next;
    if (!repeated) {
      const saved = await mediaRepo.update({ id: media.id }, { cleanupNote: next });
      if (saved.affected !== 1) return;
      media.cleanupNote = next;
    }
    if (immediate || repeated) await this.reportCleanup(media, next ?? note);
  }

  /** 到期清理的异常按媒体登记，管理员手动屏蔽继续以页面操作结果为准。 */
  private async reportCleanup(media: RssMedia, reason: string) {
    const name = media.nameZh || media.name || media.id;
    const subject = media.type === 'av'
      ? `${name}（成人AV）`
      : media.type === 'movie'
        ? `${name}（电影）`
        : `${name}（S${media.seasonNumber}）`;
    await this.alerts?.report({ kind: 'retention', id: media.id, subject, reason });
  }

  /** 执行一轮每日定时巡检，并在结束后重新排定次日检查时刻。 */
  private async runScheduledRound(): Promise<void> {
    if (this.stopped) return;
    if (this.running) {
      await this.scheduleNext();
      return;
    }
    this.running = true;
    try {
      await this.runExpiredCleanupOnce();
    } catch {
      this.logger.warn('完结剧集到期自动清理本轮异常，将在下一轮重试');
    } finally {
      this.running = false;
      await this.scheduleNext();
    }
  }

  /** 读取当前开关与每日检查时刻，安排非阻塞的每日定时器。 */
  private async scheduleNext(): Promise<void> {
    if (this.stopped) return;
    clearTimeout(this.timer);
    this.timer = undefined;
    try {
      const settings = await this.configs.get<RssDownloadSettings>(rssDownloadConfigName);
      if (this.stopped || !settings?.retentionCleanupEnabled) return;
      const now = new Date();
      const next = nextDailyCheckTime(now, settings.retentionCheckTime ?? defaultRetentionCheckTime);
      const delayMs = Math.max(1000, next.getTime() - now.getTime());
      this.timer = setTimeout(() => { void this.runScheduledRound(); }, delayMs).unref();
    } catch {
      if (this.stopped) return;
      this.logger.warn('无法读取到期自动清理配置，将稍后重试排程');
      this.timer = setTimeout(() => { void this.scheduleNext(); }, configRetryDelayMs).unref();
    }
  }
}
