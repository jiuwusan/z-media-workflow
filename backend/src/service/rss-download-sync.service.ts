import { randomUUID } from 'node:crypto';
import {
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
  OnApplicationBootstrap,
  OnApplicationShutdown,
  OnModuleInit,
  Optional,
  ServiceUnavailableException,
} from '@nestjs/common';
import type { FindOptionsWhere, Repository } from 'typeorm';
import type { MediaCompletionJob } from '../model/media-recognition.model';
import type { RssDownloadSettings } from '../model/rss-download-preferences.model';
import { rssDownloadQueueLock } from '../model/rss-download-queue.model';
import type { QBittorrentQueueTorrent } from '../model/rss-download-queue.model';
import { RssDownloadRule } from '../model/rss-download-rule.entity';
import { RssMediaRecord } from '../model/rss-media-record.entity';
import { RssMedia } from '../model/rss-media.entity';
import { rssDownloadConfigName } from '../model/rss-media.model';
import { SystemConfig } from '../model/system-config.entity';
import { completionDoneKey, completionDueKey, completionJobsKey, receiveTorrentEvent } from '../util/media-completion-queue';
import { extractTorrentRootDir, isMainTorrentVideo } from '../util/rss-download-files';
import { defaultRssDownloadSettings, matchesBlockedRssMedia, resolveRssMedia, rssMediaType } from '../util/rss-download-match';
import { isAdultRssItem, isMovieCollectionYear, normalizeReleaseYear } from '../util/rss-media-title';
import { ownsRssTorrent, rssQueuePhase, rssRecordPages, startedRssStatuses, temporaryRssTag } from '../util/rss-queue-records';
import {
  inferManualTvRecordType,
  manualMovieSelection,
  manualTorrentSelection,
  observedTorrentStatus,
  resolveManualCategoryRule,
} from '../util/rss-torrent-sync';
import { DatabaseService } from './database.service';
import { QBittorrentDownloadService } from './qbittorrent-download.service';
import type { QBittorrentDownloadClient } from './qbittorrent-download.service';
import { RedisService } from './redis.service';
import { RssDownloadReplacementService } from './rss-download-replacement.service';
import { RssMediaRecognitionService } from './rss-media-recognition.service';
import { RssQueueDeliveryService } from './rss-queue-delivery.service';
import { ScheduledTaskService } from './scheduled-task.service';
import { SystemConfigService } from './system-config.service';
import { rssAddUnconfirmedReason, WorkflowNotificationService } from './workflow-notification.service';

export const rssSyncFallbackTaskKey = 'rss.sync_fallback';
const defaultRssSyncFallbackCron = '*/5 * * * *';
const manualKey = 'rss-download:manual-import';
const eventKey = 'rss-download:callback-inbox';
const fallbackDelay = 60_000;
const progressStates = ['added', 'downloading'] as const;
const queueTag = /^rss-([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/iu;
type ManualCandidate = { torrentHash: string; category: string; receivedAt: string; message?: string };
type TorrentEvent = { event: 'added' | 'completed'; torrentHash: string; category?: string; receivedAt?: number };

@Injectable()
export class RssDownloadSyncService implements OnModuleInit, OnApplicationBootstrap, OnApplicationShutdown {
  private readonly logger = new Logger(RssDownloadSyncService.name);
  private timer?: NodeJS.Timeout;
  private eventTimer?: NodeJS.Timeout;
  private eventCursor = '0';
  private stopped = false;

  constructor(
    private readonly database: DatabaseService,
    private readonly redis: RedisService,
    private readonly qbittorrent: QBittorrentDownloadService,
    private readonly configs: SystemConfigService,
    private readonly delivery: RssQueueDeliveryService,
    private readonly recognition: RssMediaRecognitionService,
    private readonly replacement: RssDownloadReplacementService,
    private readonly alerts?: WorkflowNotificationService,
    @Optional() private readonly scheduler?: ScheduledTaskService,
  ) {}

  /** 向统一调度中心注册分钟级 qBittorrent 下载状态补偿任务。 */
  onModuleInit(): void {
    this.scheduler?.register({
      taskKey: rssSyncFallbackTaskKey,
      name: 'qBittorrent 下载状态补偿',
      moduleName: 'RSS 下载',
      modulePath: '/admin/rss-download',
      description: '按分钟级 Cron 兜底核对未绑定添加请求、活跃下载进度及待导入手动种子，弥补回调偶发遗漏。',
      defaultEnabled: false,
      defaultCron: defaultRssSyncFallbackCron,
      resolveLegacyConfig: async () => {
        const settings = await this.configs.get<RssDownloadSettings>(rssDownloadConfigName);
        if (!settings) return null;
        return { enabled: Boolean(settings.syncFallbackEnabled), cron: defaultRssSyncFallbackCron };
      },
      onConfigSaved: async entry => {
        await this.configs.update<RssDownloadSettings>(rssDownloadConfigName, current => ({
          ...(current ?? defaultRssDownloadSettings),
          syncFallbackEnabled: entry.enabled,
        }), { ...defaultRssDownloadSettings });
      },
      handler: async ({ trigger }) => this.compensateWithSummary({ force: trigger === 'manual' }),
    });
  }

  /** 启动回调事件箱消费（始终运行）；未接入统一调度中心时保留兼容补偿循环。 */
  onApplicationBootstrap(): void {
    if (!this.scheduler) this.schedule();
    this.scheduleEvents();
  }

  /** 停止调度下一轮补偿。 */
  onApplicationShutdown(): void {
    this.stopped = true;
    clearTimeout(this.timer);
    clearTimeout(this.eventTimer);
  }

  /** 将回调先保存到 Redis，添加请求尚持有队列锁时也可接收。 */
  async receive(event: TorrentEvent): Promise<{ accepted: boolean }> {
    const receivedAt = Date.now();
    const job: MediaCompletionJob | null = event.event === 'completed'
      ? { id: randomUUID(), torrentHash: event.torrentHash, receivedAt, attempts: 0 } : null;
    await this.redis.evaluate(
      receiveTorrentEvent,
      [eventKey, completionJobsKey, completionDueKey, completionDoneKey + event.torrentHash],
      [event.event + ':' + event.torrentHash, JSON.stringify({ ...event, receivedAt }), job?.torrentHash ?? '', job ? JSON.stringify(job) : '', String(receivedAt)],
    );
    return { accepted: true };
  }

  /** 分批消费已接收的通知，暂时无法处理时保留到下一轮。 */
  async consumeEvents(): Promise<void> {
    const [next, entries] = await this.redis.evaluate(
      "return redis.call('HSCAN', KEYS[1], ARGV[1], 'COUNT', 100)", [eventKey], [this.eventCursor],
    ) as [string, string[]];
    this.eventCursor = next;
    for (let i = 0; i < entries.length && !this.stopped; i += 2) {
      const key = entries[i];
      try {
        await this.onEvent(JSON.parse(entries[i + 1]) as TorrentEvent);
        await this.redis.evaluate("return redis.call('HDEL', KEYS[1], ARGV[1])", [eventKey], [key]);
      } catch {
        // qBittorrent 或共享队列锁暂不可用时，保留已接收的事件。
      }
    }
  }

  /** 在共用队列锁内校验通知，清理必须在释放锁之后触发。 */
  async onEvent(event: TorrentEvent): Promise<{ accepted: boolean }> {
    const action = await this.database.withAdvisoryLock(rssDownloadQueueLock, async () => {
      const repository = await this.database.getRepository(RssMediaRecord);
      const qb = await this.qbittorrent.connect();
      const [torrent] = await qb.torrents({ hashes: event.torrentHash });
      if (!torrent || torrent.hash !== event.torrentHash) {
        if (event.receivedAt && Date.now() - event.receivedAt < fallbackDelay) {
          throw new ServiceUnavailableException('回调任务尚未可见，将继续核对');
        }
        return { accepted: false };
      }
      const records = await repository.findBy({ torrentHash: torrent.hash });
      if (records.length > 1) return { accepted: false };
      if (records[0]) {
        const row = records[0];
        await this.redis.evaluate("return redis.call('HDEL', KEYS[1], ARGV[1])", [manualKey], [torrent.hash]);
        if (event.event === 'added' && row.status === 'submitting') {
          if (!row.torrentFiles?.length && ownsRssTorrent(row, torrent)) await this.delivery.queue.scheduleFileCheck(row.id);
          return { accepted: true };
        }
        return { accepted: true, cleanup: await this.updateProgress(repository, row, qb, torrent) };
      }
      if (event.event === 'added') {
        const queueIds = torrent.tags.flatMap(tag => queueTag.exec(tag)?.[1] ?? []);
        if (queueIds.length) {
          const existing = queueIds.length === 1 && await repository.findOneBy({ id: queueIds[0] });
          return { accepted: Boolean(existing && await this.bind(repository, existing, torrent)) };
        }
        const category = (event.category ?? '').trim();
        if (category) {
          const rules = await this.loadAllRules();
          const resolved = resolveManualCategoryRule(category, rules);
          if (resolved.status !== 'ignore') {
            const candidate: ManualCandidate = { torrentHash: torrent.hash, category, receivedAt: new Date().toISOString() };
            await this.redis.evaluate(
              "return redis.call('HSETNX', KEYS[1], ARGV[1], ARGV[2])",
              [manualKey],
              [torrent.hash, JSON.stringify(candidate)],
            );
          }
        }
      }
      const manual = await this.lookupManual(torrent.hash);
      return manual ? { accepted: true, cleanup: await this.importManual(manual, qb, torrent) } : { accepted: false };
    });
    if (!action) throw new ConflictException('RSS 下载队列正在处理，可稍后重试通知');
    if (action.cleanup) await this.replacement.runOnce(action.cleanup);
    return { accepted: action.accepted };
  }

  /** 复查单条下载，保持已确认哈希和选集，结果不明时不再次下发。 */
  async recheck(id: string) {
    const result = await this.database.withAdvisoryLock(rssDownloadQueueLock, async () => {
      const repository = await this.database.getRepository(RssMediaRecord);
      const row = await repository.findOneBy({ id });
      if (!row) throw new NotFoundException('RSS 下载记录不存在');
      if (row.status === 'candidate') throw new ConflictException('待追更候选记录尚未提交下载，无需复查');
      const qb = await this.qbittorrent.connect();
      let cleanup: string | undefined;
      if (!row.torrentHash) await this.lookupByTag(repository, row, qb);
      else if (row.status === 'submitting' || row.status === 'needs_review') {
        const [torrent] = await qb.torrents({ hashes: row.torrentHash });
        if (torrent && ownsRssTorrent(row, torrent)) {
          if (row.status === 'needs_review') await repository.update({ id }, { status: 'submitting' });
          if (row.torrentFiles?.length) await this.delivery.queue.wake(id, rssQueuePhase(row));
          else await this.delivery.queue.scheduleFileCheck(id);
        }
      } else {
        const [torrent] = await qb.torrents({ hashes: row.torrentHash });
        if (torrent) {
          cleanup = await this.updateProgress(repository, row, qb, torrent);
          if (!cleanup && row.type === 'season' && await repository.existsBy({ id, status: 'completed' })) cleanup = id;
        }
      }
      return { row, cleanup };
    });
    if (!result) throw new ConflictException('RSS 下载队列正在处理，请稍后复查');
    if (result.cleanup) await this.replacement.runOnce(result.cleanup);
    return { id };
  }

  /** 提供管理员核对已通过新增分类条件的待导入记录。 */
  async manualPending(): Promise<{ items: ManualCandidate[] }> {
    const entries = await this.redis.evaluate("return redis.call('HVALS', KEYS[1])", [manualKey]) as string[];
    return {
      items: entries
        .map(value => JSON.parse(value) as ManualCandidate)
        .sort((a, b) => b.receivedAt.localeCompare(a.receivedAt)),
    };
  }

  /** 重新读取已登记的手动任务及文件，未知任务不得借复查导入。 */
  async recheckManual(hash: string) {
    if (!await this.lookupManual(hash)) throw new NotFoundException('待导入任务不存在');
    return this.onEvent({ event: 'completed', torrentHash: hash });
  }

  /** 读取当前全部下载规则，供手动添加种子的单 qb_category 分类归属核对。 */
  private async loadAllRules(): Promise<RssDownloadRule[]> {
    try {
      const repo = await this.database.getRepository(RssDownloadRule);
      return await repo.find({ order: { sortOrder: 'ASC', createdAt: 'ASC', id: 'ASC' } });
    } catch {
      return [];
    }
  }

  /** 用已有绑定、临时标签或订阅标签核对来源，再更新下载状态。 */
  private async updateProgress(
    repository: Repository<RssMediaRecord>,
    row: RssMediaRecord,
    qb: QBittorrentDownloadClient,
    torrent: QBittorrentQueueTorrent,
  ): Promise<string | undefined> {
    if (!startedRssStatuses.includes(row.status) || row.status === 'completed' || !ownsRssTorrent(row, torrent)) return;
    const wanted = row.torrentFiles ?? [];
    const files = torrent.progress === 1 ? await qb.files(torrent.hash) : [];
    const isFullDownload = row.type === 'movie' || row.type === 'av';
    const status = observedTorrentStatus(torrent, files, wanted, isFullDownload);
    if (status && status !== row.status) await repository.update({ id: row.id, status: row.status }, { status, message: null });
    return status === 'completed' && row.type === 'season' ? row.id : undefined;
  }

  /** 只有已发送添加请求的记录可从专属标签绑定唯一哈希。 */
  private async bind(repository: Repository<RssMediaRecord>, row: RssMediaRecord, torrent: QBittorrentQueueTorrent): Promise<boolean> {
    const tag = temporaryRssTag(row);
    if (row.torrentHash) return row.torrentHash === torrent.hash;
    if (!torrent.tags.includes(tag) || !['submitting', 'needs_review'].includes(row.status)) return false;
    const owners = await repository.findBy({ torrentHash: torrent.hash });
    if (owners.some(owner => owner.id !== row.id)) return false;
    await this.delivery.queue.scheduleFileCheck(row.id);
    await repository.update({ id: row.id }, { torrentHash: torrent.hash, status: 'submitting', message: null });
    return true;
  }

  /** 由共享补偿或管理员显式触发无哈希任务的单条回查。 */
  private async lookupByTag(repository: Repository<RssMediaRecord>, row: RssMediaRecord, qb: QBittorrentDownloadClient) {
    if (!['submitting', 'needs_review'].includes(row.status)) return;
    const tag = temporaryRssTag(row);
    const tasks = (await qb.torrents({ tag })).filter(torrent => torrent.tags.includes(tag));
    if (tasks.length === 1 && await this.bind(repository, row, tasks[0])) return;
    await this.delivery.queue.enqueue(row.id, 'awaiting_add', '+inf');
    const probes = await this.delivery.queue.countProbe(row.id);
    const needsReview = probes >= 12 || tasks.length > 1;
    if (needsReview) {
      const saved = await repository.update({ id: row.id }, { status: 'needs_review', message: rssAddUnconfirmedReason });
      if (saved.affected === 1 && row.source === 'rss') {
        await this.alerts?.report({ kind: 'download', id: row.id, subject: row.title || row.id, reason: rssAddUnconfirmedReason });
      }
      await this.delivery.queue.discard(row.id);
    }
  }

  /** 读取新增时登记的分类快照。 */
  private async lookupManual(hash: string): Promise<ManualCandidate | undefined> {
    const value = await this.redis.evaluate("return redis.call('HGET', KEYS[1], ARGV[1])", [manualKey], [hash]);
    return typeof value === 'string' ? JSON.parse(value) as ManualCandidate : undefined;
  }

  /** 基于统一单列 qb_category 定位所属规则，自动判别 movie / av / season / episode 并保留原 qBittorrent 文件选择入库。 */
  private async importManual(candidate: ManualCandidate, qb: QBittorrentDownloadClient, torrent: QBittorrentQueueTorrent) {
    const markForReview = async (message: string) => this.redis.evaluate(
      "return redis.call('HSET', KEYS[1], ARGV[1], ARGV[2])",
      [manualKey],
      [torrent.hash, JSON.stringify({ ...candidate, message })],
    );

    const rules = await this.loadAllRules();
    const resolved = resolveManualCategoryRule(candidate.category, rules);
    if (resolved.status === 'ignore') {
      await this.redis.evaluate("return redis.call('HDEL', KEYS[1], ARGV[1])", [manualKey], [torrent.hash]);
      return;
    }
    if (resolved.status === 'conflict') {
      await markForReview(resolved.reason);
      return;
    }

    const files = await qb.files(torrent.hash);
    if (!files.length) return;
    const title = (files.length === 1 ? files[0].name : torrent.contentPath)?.split(/[/\\]/u).filter(Boolean).at(-1);
    if (!title) return;

    const ensureAutoManagement = async () => {
      if (torrent.autoTmm !== true && typeof qb.setAutoManagement === 'function') {
        await qb.setAutoManagement(torrent.hash, true).catch(() => {
          this.logger.warn(`手动导入任务 ${torrent.hash} 开启自动 Torrent 管理失败`);
        });
      }
    };

    const { family, rule } = resolved;

    if (family === 'av') {
      // 成人(AV)分类全链路仅使用纯本地正则提取番号，严禁调用 DeepSeek AI。
      const avAnalysis = await this.recognition.inspect(title, false, undefined, { forceAv: true });
      const code = avAnalysis.name?.trim().toUpperCase() ?? '';
      if (avAnalysis.parseStatus !== 'parsed' || !code) {
        await markForReview(avAnalysis.parseError ?? '成人(AV)任务未提取到明确番号，禁止自动入库');
        return;
      }
      const selected = manualMovieSelection(files);
      if (!selected) {
        await markForReview('无法确认成人(AV)任务已选文件');
        return;
      }
      const status = observedTorrentStatus(torrent, files, selected.torrentFiles, true) ?? 'added';
      const outcome = await this.database.transaction(async manager => {
        await manager.getRepository(SystemConfig).findOne({
          where: { name: rssDownloadConfigName }, lock: { mode: 'pessimistic_write' },
        });
        const downloads = manager.getRepository(RssMediaRecord);
        const previous = await downloads.findOneBy({ torrentHash: torrent.hash });
        if (previous) return { id: previous.id };
        const media = manager.getRepository(RssMedia);
        const candidates = await media.findBy({ type: 'av', name: code });
        if (candidates.some(row => row.status === 'blocked')) return { blocked: true as const };
        if (candidates.length > 1) return;
        const identity = candidates[0];
        const createdAt = new Date();
        const rootDir = extractTorrentRootDir(files);
        const mediaId = identity?.id ?? (await media.insert({
          type: 'av',
          name: code,
          nameZh: null,
          releaseYear: null,
          seasonNumber: '',
          isEnded: true,
          createdAt,
          endedAt: createdAt,
          rootDir,
          ruleId: rule.id,
        })).identifiers[0].id;
        if (identity) {
          const changes: Partial<RssMedia> = {};
          if (!identity.isEnded) { changes.isEnded = true; changes.endedAt = createdAt; }
          if (rootDir && identity.rootDir !== rootDir) changes.rootDir = rootDir;
          if (!identity.ruleId) changes.ruleId = rule.id;
          if (Object.keys(changes).length) await media.update({ id: mediaId }, changes);
        }
        const inserted = await downloads.insert({
          mediaId,
          type: 'av',
          ...selected,
          title,
          rssName: null,
          rssLink: null,
          torrentURL: null,
          torrentHash: torrent.hash,
          reason: `新增时已选择分类 ${candidate.category}（归属规则「${rule.name}」）`,
          source: 'manual',
          status,
          message: null,
          createdAt,
        });
        const id: string = inserted.identifiers[0].id;
        return { id };
      });
      if (outcome && 'blocked' in outcome) { await markForReview('媒体已屏蔽，禁止入库'); return; }
      if (!outcome?.id) { await markForReview('存在多条相同番号记录'); return; }
      await ensureAutoManagement();
      await this.redis.evaluate("return redis.call('HDEL', KEYS[1], ARGV[1])", [manualKey], [torrent.hash]);
      return;
    }

    if (isAdultRssItem(title)) {
      await markForReview('成人(AV)资源请放入成人规则绑定的保存分类');
      return;
    }

    const analysis = await this.recognition.inspect(title, false);
    const hasName = Boolean(analysis.name || analysis.nameZh);
    const normalizedYear = normalizeReleaseYear(analysis.releaseYear);

    if (family === 'movie') {
      if (analysis.parseStatus !== 'parsed' || !hasName) {
        await markForReview(analysis.parseError ?? '无法从内容名称确认电影片名');
        return;
      }
      if (!normalizedYear) {
        await markForReview('标题缺少明确的发行年份，不允许入库');
        return;
      }
      if ((analysis.mediaType === 'series' || analysis.mediaType === 'variety') && analysis.seasonNumber !== null) {
        await markForReview('剧集或综艺请放入剧集库规则绑定的保存分类');
        return;
      }
      const selected = manualMovieSelection(files);
      if (!selected) {
        await markForReview('无法确认电影任务已选文件');
        return;
      }
      const movieAnalysis = {
        ...analysis,
        mediaType: 'movie' as const,
        releaseYear: normalizedYear,
        seasonNumber: null,
        episodes: '',
        isSeasonPackCandidate: false,
      };
      const status = observedTorrentStatus(torrent, files, selected.torrentFiles, true) ?? 'added';
      const outcome = await this.database.transaction(async manager => {
        await manager.getRepository(SystemConfig).findOne({
          where: { name: rssDownloadConfigName }, lock: { mode: 'pessimistic_write' },
        });
        const downloads = manager.getRepository(RssMediaRecord);
        const previous = await downloads.findOneBy({ torrentHash: torrent.hash });
        if (previous) return { id: previous.id };
        const media = manager.getRepository(RssMedia);
        const scopes: FindOptionsWhere<RssMedia>[] = [];
        if (movieAnalysis.name) scopes.push({ type: 'movie', name: movieAnalysis.name });
        if (movieAnalysis.nameZh) scopes.push({ type: 'movie', nameZh: movieAnalysis.nameZh });
        const candidates = scopes.length ? await media.findBy(scopes) : [];
        if (candidates.some(row => matchesBlockedRssMedia(row, movieAnalysis))) return { blocked: true as const };
        const identity = resolveRssMedia(candidates, movieAnalysis);
        if (identity === 'ambiguous') return;
        const createdAt = new Date();
        const rootDir = extractTorrentRootDir(files);
        const mediaId = identity?.id ?? (await media.insert({
          type: 'movie',
          name: movieAnalysis.name,
          nameZh: movieAnalysis.nameZh,
          releaseYear: movieAnalysis.releaseYear,
          seasonNumber: '',
          isEnded: true,
          createdAt,
          endedAt: createdAt,
          rootDir,
          ruleId: rule.id,
        })).identifiers[0].id;
        if (identity) {
          const changes: Partial<RssMedia> = {};
          if (!identity.isEnded) { changes.isEnded = true; changes.endedAt = createdAt; }
          if (rootDir && identity.rootDir !== rootDir) changes.rootDir = rootDir;
          if (!identity.ruleId) changes.ruleId = rule.id;
          if (Object.keys(changes).length) await media.update({ id: mediaId }, changes);
        }
        const inserted = await downloads.insert({
          mediaId,
          type: 'movie',
          ...selected,
          title,
          rssName: null,
          rssLink: null,
          torrentURL: null,
          torrentHash: torrent.hash,
          reason: `新增时已选择分类 ${candidate.category}（归属规则「${rule.name}」）`,
          source: 'manual',
          status,
          message: null,
          createdAt,
        });
        const id: string = inserted.identifiers[0].id;
        return { id };
      });
      if (outcome && 'blocked' in outcome) { await markForReview('媒体已屏蔽，禁止入库'); return; }
      if (!outcome?.id) { await markForReview('存在多个相符的电影记录'); return; }
      await ensureAutoManagement();
      await this.redis.evaluate("return redis.call('HDEL', KEYS[1], ARGV[1])", [manualKey], [torrent.hash]);
      return;
    }

    // 剧集库规则：在单分类下根据标题特征与文件勾选情况自动区分 season（全集）与 episode（分集）。
    const settings = await this.configs.get<RssDownloadSettings>(rssDownloadConfigName);
    const excludeExtraVideos = settings?.excludeExtraVideos ?? true;
    const allMainVideos = files.filter(file => isMainTorrentVideo(file.name, excludeExtraVideos));
    const enabledMainVideos = allMainVideos.filter(file => file.priority > 0);
    const isPartialSelection = enabledMainVideos.length > 0 && enabledMainVideos.length < allMainVideos.length;

    // 手动放入剧集库分类的整季目录（或整季包部分勾选补集）若仅因缺少分集号/Complete 被标为无冲突 needs_review，继续交由文件清单提取集号。
    const canProceedSeasonFolderNeedsReview = analysis.parseStatus === 'needs_review'
      && (analysis.mediaType === 'series' || analysis.mediaType === 'variety')
      && hasName
      && Boolean(normalizedYear && !isMovieCollectionYear(normalizedYear))
      && analysis.seasonNumber !== null
      && analysis.episodes === ''
      && !(analysis.parseError && /冲突|不一致|非目标|不支持/u.test(analysis.parseError));

    if ((analysis.parseStatus !== 'parsed' && !canProceedSeasonFolderNeedsReview) || !hasName) {
      await markForReview(analysis.parseError ?? '无法从内容名称确认媒体或季号');
      return;
    }
    if (!normalizedYear) {
      await markForReview('标题缺少明确的发行年份，不允许入库');
      return;
    }
    if (isMovieCollectionYear(normalizedYear)) {
      await markForReview(`${analysis.mediaType === 'variety' ? '综艺' : '剧集'}不支持年份区间`);
      return;
    }

    let normalizedAnalysis = { ...analysis, releaseYear: normalizedYear };
    let preselected: ReturnType<typeof manualTorrentSelection>;
    if (normalizedAnalysis.mediaType === 'movie') {
      // 目录未带 S01/Complete 被误判为电影时，若内部正片文件均能唯一解析出分集号，则按单季 S01 剧集兜底；真实电影仍提示放错分类。
      preselected = manualTorrentSelection(files, '01', excludeExtraVideos);
      if (!preselected) {
        await markForReview('电影请放入电影规则绑定的保存分类');
        return;
      }
      normalizedAnalysis = {
        ...normalizedAnalysis,
        mediaType: 'series',
        seasonNumber: '01',
        isSeasonPackCandidate: !isPartialSelection && enabledMainVideos.length >= 2,
      };
    }

    if (normalizedAnalysis.seasonNumber === null) {
      await markForReview('无法从内容名称确认媒体或季号');
      return;
    }
    if (normalizedAnalysis.seasonNumber.includes(',') && isPartialSelection) {
      await markForReview('多季合集暂不支持部分勾选分集导入，请全选或单季导入');
      return;
    }

    const recordType = inferManualTvRecordType(files, normalizedAnalysis, excludeExtraVideos);
    const selected = preselected ?? manualTorrentSelection(files, normalizedAnalysis.seasonNumber, excludeExtraVideos);
    if (!selected) {
      await markForReview('无法确认所选正片的集号');
      return;
    }

    const status = observedTorrentStatus(torrent, files, selected.torrentFiles) ?? 'added';
    const outcome = await this.database.transaction(async manager => {
      await manager.getRepository(SystemConfig).findOne({
        where: { name: rssDownloadConfigName }, lock: { mode: 'pessimistic_write' },
      });
      const downloads = manager.getRepository(RssMediaRecord);
      const previous = await downloads.findOneBy({ torrentHash: torrent.hash });
      if (previous) return { id: previous.id };
      const media = manager.getRepository(RssMedia);
      const manualType = rssMediaType(normalizedAnalysis.mediaType);
      const scopes: FindOptionsWhere<RssMedia>[] = [];
      if (normalizedAnalysis.name) scopes.push({ type: manualType, name: normalizedAnalysis.name });
      if (normalizedAnalysis.nameZh) scopes.push({ type: manualType, nameZh: normalizedAnalysis.nameZh });
      const candidates = scopes.length ? await media.findBy(scopes) : [];
      if (candidates.some(row => matchesBlockedRssMedia(row, normalizedAnalysis))) return { blocked: true as const };
      const identity = resolveRssMedia(candidates, normalizedAnalysis);
      if (identity === 'ambiguous') return;

      const whole = recordType === 'season';
      const createdAt = new Date();
      const rootDir = whole ? extractTorrentRootDir(files) : null;
      const mediaId = identity?.id ?? (await media.insert({
        type: manualType,
        name: normalizedAnalysis.name,
        nameZh: normalizedAnalysis.nameZh,
        releaseYear: normalizedAnalysis.releaseYear,
        seasonNumber: normalizedAnalysis.seasonNumber!,
        isEnded: whole,
        createdAt,
        endedAt: whole ? createdAt : null,
        rootDir,
        ruleId: rule.id,
      })).identifiers[0].id;
      if (identity) {
        const changes: Partial<RssMedia> = {};
        if (whole) {
          if (!identity.isEnded) { changes.isEnded = true; changes.endedAt = createdAt; }
          if (rootDir && identity.rootDir !== rootDir) changes.rootDir = rootDir;
        }
        if (!identity.ruleId) changes.ruleId = rule.id;
        if (Object.keys(changes).length) await media.update({ id: mediaId }, changes);
      }
      const inserted = await downloads.insert({
        mediaId,
        type: recordType,
        ...selected,
        title,
        rssName: null,
        rssLink: null,
        torrentURL: null,
        torrentHash: torrent.hash,
        reason: `新增时已选择分类 ${candidate.category}（归属规则「${rule.name}」）`,
        source: 'manual',
        status,
        message: null,
        createdAt,
      });
      const id: string = inserted.identifiers[0].id;
      return { id };
    });
    if (outcome && 'blocked' in outcome) { await markForReview('媒体已屏蔽，禁止入库'); return; }
    if (!outcome?.id) { await markForReview('存在多个相符的媒体季'); return; }
    await ensureAutoManagement();
    await this.redis.evaluate("return redis.call('HDEL', KEYS[1], ARGV[1])", [manualKey], [torrent.hash]);
    return status === 'completed' && recordType === 'season' ? outcome.id : undefined;
  }

  /** 同一轮补查未绑定的添加请求、已启动的下载与已登记的手动候选。 */
  async compensate(): Promise<void> {
    await this.compensateWithSummary({ force: false });
  }

  /** 执行状态补偿并返回结构化摘要；手动立即执行时可忽略定时开关。 */
  async compensateWithSummary(options?: { force?: boolean }): Promise<{ status: 'succeeded' | 'skipped'; summary: string }> {
    const force = Boolean(options?.force);
    const settings = await this.configs.get<RssDownloadSettings>(rssDownloadConfigName);
    if (!force && !settings?.syncFallbackEnabled) {
      return { status: 'skipped', summary: '下载状态补偿未开启，已跳过' };
    }
    const result = await this.database.withAdvisoryLock(rssDownloadQueueLock, async () => {
      const repository = await this.database.getRepository(RssMediaRecord);
      const qb = await this.qbittorrent.connect();
      const completed = new Set<string>();
      let checkedRecords = 0;
      let checkedManual = 0;
      for await (const page of rssRecordPages(repository, ['submitting', ...progressStates])) {
        if (this.stopped) break;
        const ids = [...new Set(page.filter(row => row.status !== 'submitting' && row.torrentHash).map(row => row.torrentHash))];
        const tasks = ids.length ? await qb.torrents({ hashes: ids.join('|') }) : [];
        for (const row of page) {
          checkedRecords++;
          if (!row.torrentHash) await this.lookupByTag(repository, row, qb);
          const torrent = tasks.find(task => task.hash === row.torrentHash);
          if (torrent) {
            const id = await this.updateProgress(repository, row, qb, torrent);
            if (id) completed.add(id);
          }
        }
      }
      let cursor = '0';
      do {
        const [next, values] = await this.redis.evaluate(
          "return redis.call('HSCAN', KEYS[1], ARGV[1], 'COUNT', 100)", [manualKey], [cursor],
        ) as [string, string[]];
        cursor = next;
        for (const hash of values.filter((_value, index) => index % 2 === 0)) {
          const candidate = await this.lookupManual(hash);
          if (!candidate || candidate.message) continue;
          checkedManual++;
          const [torrent] = await qb.torrents({ hashes: hash });
          if (torrent && torrent.hash === hash) {
            const id = await this.importManual(candidate, qb, torrent);
            if (id) completed.add(id);
          }
        }
      } while (cursor !== '0' && !this.stopped);
      return { completed, checkedRecords, checkedManual };
    });
    if (!result) return { status: 'skipped', summary: '下载队列正在处理中，本轮已跳过' };
    for (const id of result.completed) await this.replacement.runOnce(id);
    if (result.checkedRecords === 0 && result.checkedManual === 0) {
      return { status: 'succeeded', summary: '本轮无活跃任务或待导入手动种子' };
    }
    return {
      status: 'succeeded',
      summary: `核对 ${result.checkedRecords} 条活跃任务、${result.checkedManual} 条手动候选`,
    };
  }

  /** 共享补偿开关在每轮读取，关闭时保留回调和手动复查。 */
  private schedule(): void {
    if (this.stopped) return;
    this.timer = setTimeout(async () => {
      try { await this.compensate(); }
      catch { this.logger.warn('RSS 下载状态补偿暂不可用，将在下一轮重试'); }
      finally { this.schedule(); }
    }, fallbackDelay).unref();
  }

  /** 在无需打开补偿开关的情况下消费回调。 */
  private scheduleEvents(): void {
    if (this.stopped) return;
    this.eventTimer = setTimeout(async () => {
      try { await this.consumeEvents(); }
      catch { this.logger.warn('RSS 下载回调暂不可用，将在下一轮处理'); }
      finally { this.scheduleEvents(); }
    }, 2000).unref();
  }
}
