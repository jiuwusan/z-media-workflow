import { randomUUID } from 'node:crypto';
import { posix } from 'node:path';
import { BadRequestException, ConflictException, Injectable, Logger, NotFoundException, Optional, ServiceUnavailableException } from '@nestjs/common';
import { In, IsNull, LessThan, LessThanOrEqual, MoreThan, Not, Or } from 'typeorm';
import type { FindOptionsWhere, Repository } from 'typeorm';
import { MediaRecognitionRecord } from '../model/media-recognition.entity';
import {
  defaultRefreshWaitSeconds,
  defaultScheduledCheckEnabled,
  defaultScheduledCheckIntervalMinutes,
  maxScheduledCheckIntervalMinutes,
  mediaRecognitionConfigName,
  minScheduledCheckIntervalMinutes,
} from '../model/media-recognition.model';
import type {
  DeleteRecognitionRecordResult,
  EpisodeNumberRepairResult,
  JellyfinMedia,
  MediaCompletionJob,
  MediaRecognitionExtra,
  MediaRecognitionFallbackMetadata,
  MediaRecognitionSettings,
  RecognitionCheck,
  RecognitionLibrary,
  RecognitionProgress,
  RecognitionStatus,
} from '../model/media-recognition.model';
import { rssDownloadQueueLock } from '../model/rss-download-queue.model';
import type { QBittorrentQueueTorrent } from '../model/rss-download-queue.model';
import { RssDownloadRule } from '../model/rss-download-rule.entity';
import { RssMediaRecord } from '../model/rss-media-record.entity';
import { RssMedia } from '../model/rss-media.entity';
import { parseEpisodeNumberFromPath } from '../util/episode-number';
import { extractPathYears, relativeMovieLibraryPath, relativeSeriesLibraryPath } from '../util/jellyfin-media-match';
import { completedContentPath, libraryForSavePath, relatedMediaPath } from '../util/media-completion-path';
import {
  categoryRelocationsKey,
  completionJobsKey,
  manualDueKey,
  manualRecognitionMember,
  mediaRecognitionLibraryLock,
} from '../util/media-completion-queue';
import type { CategoryRelocationRecord } from '../util/media-completion-queue';
import { downloadRemotePoster } from '../util/rss-description';
import type { DownloadedPoster } from '../util/rss-description';
import { isMainTorrentVideo } from '../util/rss-download-files';
import { hasOwnContentPath, storageOverlaps } from '../util/rss-download-replacement';
import { extractAvCode, extractAvCodesFromProviderIds, isMovieCollectionYear, sameAvCode } from '../util/rss-media-title';
import { DatabaseService } from './database.service';
import { candidatePosterUrl, formatJellyfinLibraryName, JellyfinHttpError, JellyfinService } from './jellyfin.service';
import type { JellyfinCandidate, JellyfinClient, JellyfinEpisodeSummary, JellyfinPosterImage, JellyfinPosterSize } from './jellyfin.service';
import { isLaterSeason, MediaRecognitionMatcherService } from './media-recognition-matcher.service';
import { QBittorrentDownloadService } from './qbittorrent-download.service';
import type { QBittorrentDownloadClient } from './qbittorrent-download.service';
import { RedisService } from './redis.service';
import { RssQueueDeliveryService } from './rss-queue-delivery.service';
import { RssReplacementCacheService } from './rss-replacement-cache.service';
import { SystemConfigService } from './system-config.service';
import { WorkflowNotificationService } from './workflow-notification.service';

const pageSize = 50;
const episodeRepairPageSize = 200;
const maxEpisodeRepairPages = 100;
const episodeCursorOverlapMs = 5 * 60 * 1_000;
const confirmationTimeoutMs = 20 * 60 * 1_000;
const retryCooldownMs = 24 * 60 * 60 * 1_000;
const leaseMs = '60000';
const manualSearchTtlSeconds = 600;
type ManualJob = { name: string; year: number | null; path: string | null; candidate: JellyfinCandidate };
type ManualSearch = Omit<ManualJob, 'candidate'> & {
  candidates: JellyfinCandidate[]; status: 'retry' | 'recognized'; lastAttemptAt: string | null;
};
const beginCheck = `
if not redis.call('SET', KEYS[1], ARGV[1], 'NX', 'PX', ARGV[3]) then return 0 end
redis.call('SET', KEYS[2], ARGV[2])
return 1
`;
const saveCheck = `
if redis.call('GET', KEYS[1]) ~= ARGV[1] then return 0 end
redis.call('SET', KEYS[2], ARGV[2])
if ARGV[3] ~= '' then redis.call('SET', KEYS[3], ARGV[3]) end
if ARGV[4] == '1' then redis.call('DEL', KEYS[1]) else redis.call('PEXPIRE', KEYS[1], ARGV[5]) end
return 1
`;

/** 转义 LIKE 通配符，避免用户输入的 %、_ 或反斜杠被当作通配匹配。 */
function escapeLike(value: string): string {
  return value.replaceAll('\\', '\\\\').replaceAll('%', '\\%').replaceAll('_', '\\_');
}

/** 比较一次分页的首尾锚点，防止偏移变化后越过尚未登记的条目。 */
function sameItem(a: JellyfinMedia | undefined, b: JellyfinMedia): boolean {
  return a?.id === b.id && a.addedAt === b.addedAt;
}

/** 从 Jellyfin 路径提取剧集文件夹名或去掉扩展名的电影文件名。 */
function sourceName(library: RecognitionLibrary, rawPath: string | null): string | null {
  const { base, name } = posix.parse(rawPath?.replaceAll('\\', '/') ?? '');
  return (library.mediaType === 'movie' ? name : base) || null;
}

/** 提取媒体条目相对所属媒体库根目录的第一层路径段，用于与 rss_media.mixed_dir / root_dir 精确关联。 */
function extractLibraryTopSegment(library: RecognitionLibrary, rawPath: string | null | undefined): string | null {
  if (!rawPath || !Array.isArray(library.locations) || !library.locations.length) return null;
  const located = library.mediaType === 'movie'
    ? relativeMovieLibraryPath([library], rawPath)
    : relativeSeriesLibraryPath([library], rawPath);
  const segment = located?.relativePath.split('/')[0]?.trim();
  return segment && segment !== '.' && segment !== '..' ? segment : null;
}

/** 从电影文件名中通过正则提取发行年份；存在多个 4 位年份（如片名含年份）时取最后一个独立年份。 */
function extractMovieFilenameYear(original: string | null): number | null {
  if (!original) return null;
  const years = extractPathYears(original);
  return years.length ? years[years.length - 1] : null;
}

/** 将 rss_media 单一年份字符串（如 "2026"）解析为整数；跨年合集区间（"2004,2017"）或无效值返回 null。 */
function parseSingleReleaseYear(raw: string | null | undefined): number | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  return /^\d{4}$/u.test(trimmed) ? Number(trimmed) : null;
}

/** 基于关联的 rss_media 构造识别片名、年份与季号；电影优先用正则从文件名提取年份，兼容合集场景。 */
function resolveTitleFromRssMedia(
  library: RecognitionLibrary,
  rssMedia: RssMedia,
  original: string | null,
): { nameZh: string | null; nameEn: string | null; year: number | null; seasonNumber: string | null } | null {
  const nameZh = rssMedia.nameZh?.trim() || null;
  const nameEn = rssMedia.name?.trim() || null;
  if (!nameZh && !nameEn) return null;
  const singleYear = parseSingleReleaseYear(rssMedia.releaseYear);
  if (library.mediaType === 'movie') {
    const fileYear = extractMovieFilenameYear(original);
    return { nameZh, nameEn, year: fileYear ?? singleYear, seasonNumber: null };
  }
  const rawSeason = rssMedia.seasonNumber?.trim() || '';
  const seasonNumber = rawSeason && !rawSeason.includes(',') ? rawSeason : null;
  return { nameZh, nameEn, year: singleYear, seasonNumber };
}

/** 合并写入 extra.metadata，保留 extra 中其他扩展子键。 */
function mergeExtraMetadata(
  current: MediaRecognitionExtra | null | undefined,
  metadata: MediaRecognitionFallbackMetadata,
): MediaRecognitionExtra {
  return { ...(current ?? {}), metadata };
}

/** 移除 extra.metadata，保留 extra 中其他扩展子键；无剩余子键时返回 null。 */
function clearExtraMetadata(current: MediaRecognitionExtra | null | undefined): MediaRecognitionExtra | null {
  if (!current) return null;
  const rest: MediaRecognitionExtra = { ...current };
  delete rest.metadata;
  return Object.keys(rest).length ? rest : null;
}

/** 将存储的局部或历史配置规范化为完整的媒体识别设置。 */
function normalizeRecognitionSettings(raw: Partial<MediaRecognitionSettings> | null | undefined): MediaRecognitionSettings {
  const refreshWaitSeconds = typeof raw?.refreshWaitSeconds === 'number'
    && Number.isSafeInteger(raw.refreshWaitSeconds)
    && raw.refreshWaitSeconds >= 0
    && raw.refreshWaitSeconds <= 3600
    ? raw.refreshWaitSeconds
    : defaultRefreshWaitSeconds;
  const scheduledCheckEnabled = typeof raw?.scheduledCheckEnabled === 'boolean'
    ? raw.scheduledCheckEnabled
    : defaultScheduledCheckEnabled;
  const scheduledCheckIntervalMinutes = typeof raw?.scheduledCheckIntervalMinutes === 'number'
    && Number.isSafeInteger(raw.scheduledCheckIntervalMinutes)
    && raw.scheduledCheckIntervalMinutes >= minScheduledCheckIntervalMinutes
    && raw.scheduledCheckIntervalMinutes <= maxScheduledCheckIntervalMinutes
    ? raw.scheduledCheckIntervalMinutes
    : defaultScheduledCheckIntervalMinutes;
  return { refreshWaitSeconds, scheduledCheckEnabled, scheduledCheckIntervalMinutes };
}

/** 归一化用于路径包含核对的存储路径，拒绝相对段与控制字符以防误删。 */
function normalizeStoragePath(input: string | null | undefined): string | null {
  if (!input || /[\u0000-\u001f\u007f]/u.test(input) || input.split(/[/\\]/u).some(part => part === '.' || part === '..')) {
    return null;
  }
  const windows = /^[a-z]:[/\\]/iu.test(input) || /^[/\\]{2}[^/\\]+[/\\][^/\\]+/u.test(input);
  if (windows) {
    if (input.split(/[/\\]/u).some(part => /[. ]$/u.test(part))) return null;
    const slash = input.replace(/\\/gu, '/');
    const unc = slash.startsWith('//');
    return (unc ? '/' : '') + slash.replace(/\/+/gu, '/').replace(/\/+$/u, '').normalize('NFC').toLowerCase();
  }
  if (!/^\/[^/]/u.test(input) || input.includes('\\')) return null;
  return input.replace(/\/+/gu, '/').replace(/\/+$/u, '').normalize('NFC');
}

/** 至少有一个共同来源的标识一致，且所有共同来源的标识均无冲突。 */
function matchesProviderIds(expected: Record<string, string>, actual: Record<string, string> | undefined): boolean {
  if (!actual) return false;
  const byProvider = new Map(Object.entries(actual).map(([provider, value]) => [provider.toLowerCase(), value.trim()]));
  const comparable = Object.entries(expected).filter(([provider]) => byProvider.has(provider.toLowerCase()));
  return comparable.length > 0 && comparable.every(([provider, value]) => byProvider.get(provider.toLowerCase()) === value.trim());
}

/** 在成人候选列表中严格筛出番号一致的候选（单候选番号不符同样拒绝，绝不调用 AI）；同番号多源按有封面优先及返回顺序取首条。 */
export function selectAvCandidateByCode(targetCode: string, candidates: JellyfinCandidate[]): JellyfinCandidate | null {
  const matched = candidates.filter(candidate => {
    const providerCodes = extractAvCodesFromProviderIds(candidate.providerIds);
    if (providerCodes.length > 0) {
      return providerCodes.some(code => sameAvCode(code, targetCode));
    }
    const nameCode = extractAvCode(candidate.name);
    if (nameCode && sameAvCode(nameCode, targetCode)) return true;
    const originalTitle = typeof candidate.raw?.OriginalTitle === 'string' ? candidate.raw.OriginalTitle : '';
    const originalCode = originalTitle ? extractAvCode(originalTitle) : null;
    return Boolean(originalCode && sameAvCode(originalCode, targetCode));
  });
  if (!matched.length) return null;
  return matched.find(candidate => candidatePosterUrl(candidate.raw) !== null) ?? matched[0];
}

@Injectable()
export class MediaRecognitionService {
  private readonly logger = new Logger(MediaRecognitionService.name);

  /** 注入共享配置、连接、Jellyfin 接口、识别判定与可选的 qBittorrent 联动清理服务。 */
  constructor(
    private readonly jellyfin: JellyfinService,
    private readonly database: DatabaseService,
    private readonly redis: RedisService,
    private readonly configs: SystemConfigService,
    private readonly matcher: MediaRecognitionMatcherService,
    @Optional() private readonly alerts?: WorkflowNotificationService,
    @Optional() private readonly qbittorrent?: QBittorrentDownloadService,
    @Optional() private readonly delivery?: RssQueueDeliveryService,
    @Optional() private readonly replacements?: RssReplacementCacheService,
  ) {}

  /** 列出主动检查支持的电影库和剧集库。 */
  async libraries() {
    return { items: await (await this.jellyfin.connect()).libraries() };
  }

  /** 读取媒体识别模块设置，兼容仅有旧字段的历史配置。 */
  async settings(): Promise<MediaRecognitionSettings> {
    const stored = await this.configs.get<Partial<MediaRecognitionSettings>>(mediaRecognitionConfigName);
    return normalizeRecognitionSettings(stored);
  }

  /** 校验并保存媒体识别设置（刷新等待秒数与后台定时检查开关及间隔）。 */
  async saveSettings(input: {
    refreshWaitSeconds?: unknown;
    scheduledCheckEnabled?: unknown;
    scheduledCheckIntervalMinutes?: unknown;
  } | undefined): Promise<MediaRecognitionSettings> {
    const refreshWaitSeconds = input?.refreshWaitSeconds;
    if (typeof refreshWaitSeconds !== 'number' || !Number.isSafeInteger(refreshWaitSeconds) || refreshWaitSeconds < 0 || refreshWaitSeconds > 3600) {
      throw new BadRequestException('刷新后等待时间应为 0 至 3600 秒的整数');
    }
    const scheduledCheckEnabled = input?.scheduledCheckEnabled;
    if (scheduledCheckEnabled !== undefined && typeof scheduledCheckEnabled !== 'boolean') {
      throw new BadRequestException('定时检查开关应为布尔值');
    }
    const scheduledCheckIntervalMinutes = input?.scheduledCheckIntervalMinutes;
    if (scheduledCheckIntervalMinutes !== undefined && (
      typeof scheduledCheckIntervalMinutes !== 'number'
      || !Number.isSafeInteger(scheduledCheckIntervalMinutes)
      || scheduledCheckIntervalMinutes < minScheduledCheckIntervalMinutes
      || scheduledCheckIntervalMinutes > maxScheduledCheckIntervalMinutes
    )) {
      throw new BadRequestException(`定时检查间隔应为 ${minScheduledCheckIntervalMinutes} 至 ${maxScheduledCheckIntervalMinutes} 分钟的整数`);
    }
    return this.configs.update<MediaRecognitionSettings>(mediaRecognitionConfigName, current => {
      const base = normalizeRecognitionSettings(current as Partial<MediaRecognitionSettings> | undefined);
      return {
        refreshWaitSeconds,
        scheduledCheckEnabled: scheduledCheckEnabled ?? base.scheduledCheckEnabled,
        scheduledCheckIntervalMinutes: scheduledCheckIntervalMinutes ?? base.scheduledCheckIntervalMinutes,
      };
    });
  }

  /** 登记主动检查并立即返回，由后台分页完成同一任务。 */
  async start(libraryId: string): Promise<RecognitionCheck> {
    const client = await this.jellyfin.connect();
    const library = (await client.libraries()).find(item => item.id === libraryId);
    if (!library) throw new NotFoundException('未找到可检查的 Jellyfin 媒体库');
    const task = this.newTask(libraryId);
    await this.acquire(task);
    void this.run(library, client, task).catch(() => this.logger.warn('媒体识别检查状态暂未写入 Redis'));
    return task;
  }

  /** 显示已安排的刷新后检查，避免覆盖正在执行的同库任务。 */
  async markWaiting(job: MediaCompletionJob & { libraryId: string; checkAfter: number }) {
    const task = { ...this.newTask(job.libraryId, job), status: 'waiting', message: '等待 Jellyfin 库刷新' };
    await this.publishCompletionState(job.libraryId, task);
  }

  /** 展示已经定位到媒体库的完成任务失败原因。 */
  async markCompletionFailed(job: MediaCompletionJob, message: string) {
    if (!job.libraryId) return;
    const task = { ...this.newTask(job.libraryId, job), status: 'failed', message, finishedAt: new Date().toISOString() };
    await this.publishCompletionState(job.libraryId, task);
  }

  /** 更新自动检查状态时保留正在执行的同库检查。 */
  private async publishCompletionState(libraryId: string, task: unknown) {
    await this.redis.evaluate("if redis.call('EXISTS', KEYS[1]) == 0 then return redis.call('SET', KEYS[2], ARGV[1]) end",
      this.keys(libraryId).slice(0, 2), [JSON.stringify(task)]);
  }

  /** 完成通知确认目标作品后，复用同库检查锁并登记目标作品。 */
  async checkCompleted(library: RecognitionLibrary, client: JellyfinClient, job: MediaCompletionJob, focus: JellyfinMedia[]) {
    const previous = await this.latest(library.id);
    if (previous?.id === job.id && previous.status === 'completed') return previous;
    const task = this.newTask(library.id, job);
    await this.acquire(task);
    return this.run(library, client, task, focus);
  }

  /** 后台定时巡检单个媒体库；命中库级执行锁时安全跳过并返回 null，不覆盖占用中的任务状态。 */
  async checkScheduled(library: RecognitionLibrary, client: JellyfinClient): Promise<RecognitionCheck | null> {
    const task = this.newTask(library.id, undefined, 'scheduled');
    try {
      await this.acquire(task);
    } catch (error) {
      if (error instanceof ConflictException) return null;
      throw error;
    }
    return this.run(library, client, task);
  }

  /** 返回媒体库最近一次检查，租约过期的中断任务可重新发起。 */
  async latest(libraryId: string): Promise<RecognitionCheck | null> {
    const [lock, raw] = await this.redis.getMany(this.keys(libraryId).slice(0, 2));
    if (!raw) return null;
    const task = JSON.parse(raw) as RecognitionCheck;
    if (task.status === 'checking' && lock !== task.id) return { ...task, status: 'failed', message: '检查已中断，可重新发起' };
    return task;
  }

  /** 分页读取识别记录，支持状态与关键词组合过滤，全部状态下将未处理完的条目排在前面。 */
  async records(jellyfinLibraryId: string, offset: number, limit: number, status?: RecognitionStatus, keyword?: string) {
    if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(limit) || limit < 1 || limit > 100) {
      throw new BadRequestException('分页参数无效，单页最多 100 条');
    }
    const trimmedKeyword = keyword?.trim() ?? '';
    if (trimmedKeyword.length > 200) {
      throw new BadRequestException('搜索关键词不能超过 200 个字符');
    }
    const repository = await this.database.getRepository(MediaRecognitionRecord);
    const query = repository.createQueryBuilder('media')
      .where('media.jellyfinLibraryId = :jellyfinLibraryId', { jellyfinLibraryId });
    if (status) {
      query.andWhere('media.status = :status', { status });
    } else {
      query.orderBy(`CASE
        WHEN media.status IN ('pending', 'processing', 'confirming', 'retry') THEN 0
        WHEN media.status = 'recognized' THEN 1
        ELSE 2
      END`, 'ASC');
    }
    if (trimmedKeyword) {
      const pattern = '%' + escapeLike(trimmedKeyword.toLowerCase()) + '%';
      query.andWhere(
        "(LOWER(COALESCE(media.sourceName, '')) LIKE :pattern ESCAPE '\\\\' OR LOWER(COALESCE(media.parsedName, '')) LIKE :pattern ESCAPE '\\\\' OR LOWER(COALESCE(media.selectedCandidate, '')) LIKE :pattern ESCAPE '\\\\')",
        { pattern },
      );
    }
    const [items, total] = await query.addOrderBy('media.createdAt', 'DESC')
      .skip(offset).take(limit).getManyAndCount();
    const removedTotal = status === 'removed' && !trimmedKeyword
      ? total
      : await repository.countBy({ jellyfinLibraryId, status: 'removed' });
    return { items, total, removedTotal };
  }

  /** 物理删除指定媒体库中全部已移除（removed）状态的识别记录，操作期间与同库识别任务互斥。 */
  async clearRemoved(libraryId: string): Promise<{ deleted: number }> {
    const [lock] = this.keys(libraryId);
    const token = await this.claimManualLock(lock);
    if (!token) throw new ConflictException('该媒体库正在处理识别，请稍后清理');
    try {
      const repository = await this.database.getRepository(MediaRecognitionRecord);
      const result = await repository.delete({ jellyfinLibraryId: libraryId, status: 'removed' });
      return { deleted: result.affected ?? 0 };
    } finally {
      await this.releaseManualLock(lock, token);
    }
  }

  /** 单条删除识别记录：按「qBittorrent 关联种子 → Jellyfin 媒体条目 → 识别记录」顺序联动清理，防误删合集种子。 */
  async deleteRecord(libraryId: string, itemId: string): Promise<DeleteRecognitionRecordResult> {
    const [lock] = this.keys(libraryId);
    const token = await this.claimManualLock(lock);
    if (!token) throw new ConflictException('该媒体库正在处理识别，请稍后删除');
    try {
      const repository = await this.database.getRepository(MediaRecognitionRecord);
      const record = await repository.findOneBy({ jellyfinLibraryId: libraryId, jellyfinItemId: itemId });
      if (!record) throw new NotFoundException('媒体识别记录不存在');
      if (record.status === 'processing' || record.status === 'confirming') {
        throw new ConflictException('该记录正在识别处理中，请稍后删除');
      }
      if (record.status === 'removed') {
        await repository.delete({ jellyfinLibraryId: libraryId, jellyfinItemId: itemId });
        return { jellyfinItemId: itemId, deletedJellyfin: false, deletedTorrents: 0, deletedDownloadRecords: 0, note: null };
      }

      const client = await this.jellyfin.connect();
      const existingPaths = await client.mediaPaths([itemId]);
      if (!existingPaths.has(itemId)) {
        await repository.delete({ jellyfinLibraryId: libraryId, jellyfinItemId: itemId });
        return { jellyfinItemId: itemId, deletedJellyfin: false, deletedTorrents: 0, deletedDownloadRecords: 0, note: null };
      }

      const itemPath = normalizeStoragePath(existingPaths.get(itemId));
      let deletedTorrents = 0;
      let deletedDownloadRecords = 0;
      let note: string | null = null;

      if (itemPath && this.qbittorrent) {
        let qb: QBittorrentDownloadClient | null = null;
        try {
          qb = await this.qbittorrent.connect();
        } catch (error) {
          const text = error instanceof Error ? error.message : '';
          if (!text.includes('请先配置 qBittorrent')) {
            throw new ServiceUnavailableException('qBittorrent 暂不可用，无法确认关联下载任务，未删除媒体');
          }
        }

        if (qb) {
          const torrents = await qb.torrents();
          const matchedTorrents: QBittorrentQueueTorrent[] = [];
          let skippedCollection = false;

          for (const task of torrents) {
            if (!hasOwnContentPath(task.contentPath, task.savePath)) continue;
            const taskPath = normalizeStoragePath(task.contentPath);
            if (!taskPath) continue;
            if (taskPath === itemPath || taskPath.startsWith(itemPath + '/')) {
              matchedTorrents.push(task);
              continue;
            }
            // 电影条目路径位于种子目录内时，仅删除单主视频种子，避免删除包含多部影片的合集种子。
            if (record.mediaType === 'movie' && itemPath.startsWith(taskPath + '/')) {
              const files = await qb.files(task.hash);
              const mainVideoCount = files.filter(file => isMainTorrentVideo(file.name, true)).length;
              if (mainVideoCount <= 1) {
                matchedTorrents.push(task);
              } else {
                skippedCollection = true;
              }
            }
          }

          if (skippedCollection) {
            note = '检测到关联的多影片合集种子，已保留该种子以免误删合集内其他影片';
          }

          if (matchedTorrents.length) {
            const qbResult = await this.database.withAdvisoryLock(rssDownloadQueueLock, async () => {
              const downloadRepo = await this.database.getRepository(RssMediaRecord);
              const mediaRepo = await this.database.getRepository(RssMedia);
              const hashes = matchedTorrents.map(task => task.hash);
              const linkedRecords = await downloadRepo.find({ where: { torrentHash: In(hashes) } });
              if (linkedRecords.some(row => row.status === 'submitting')) {
                throw new ConflictException('关联的下载任务正在提交中，请稍后重试删除');
              }

              let removedTorrents = 0;
              let removedDownloads = 0;
              const affectedMediaIds = new Set<string>();

              for (const task of matchedTorrents) {
                await qb!.deleteTorrentWithFiles(task.hash);
                const remaining = await qb!.torrents({ hashes: task.hash });
                if (remaining.length) {
                  throw new ServiceUnavailableException('qBittorrent 未能确认任务已移除，请稍后重试删除');
                }
                removedTorrents++;

                for (const linked of linkedRecords.filter(row => row.torrentHash === task.hash)) {
                  await this.delivery?.queue.discard(linked.id).catch(() => undefined);
                  await this.replacements?.delete(linked.id).catch(() => undefined);
                  await downloadRepo.delete({ id: linked.id });
                  affectedMediaIds.add(linked.mediaId);
                  removedDownloads++;
                }
              }

              for (const mediaId of affectedMediaIds) {
                const media = await mediaRepo.findOneBy({ id: mediaId });
                if (!media) continue;
                const endType = media.type === 'movie' ? 'movie' : 'season';
                const oldestEnded = await downloadRepo.findOne({
                  where: { mediaId, type: endType },
                  select: { createdAt: true },
                  order: { createdAt: 'ASC' },
                });
                await mediaRepo.update({ id: mediaId }, {
                  isEnded: Boolean(oldestEnded),
                  endedAt: oldestEnded?.createdAt ?? null,
                });
              }

              return { removedTorrents, removedDownloads };
            });
            if (!qbResult) throw new ConflictException('下载队列正在处理，请稍后重试删除');
            deletedTorrents = qbResult.removedTorrents;
            deletedDownloadRecords = qbResult.removedDownloads;
          }
        }
      }

      await client.deleteItem(itemId);
      await repository.delete({ jellyfinLibraryId: libraryId, jellyfinItemId: itemId });
      return {
        jellyfinItemId: itemId,
        deletedJellyfin: true,
        deletedTorrents,
        deletedDownloadRecords,
        note,
      };
    } finally {
      await this.releaseManualLock(lock, token);
    }
  }

  /** 读取已识别记录在 Jellyfin 中实际生效的主海报，校验库与条目归属并透传尺寸规格。 */
  async poster(libraryId: string, itemId: string, size: JellyfinPosterSize = 'detail'): Promise<JellyfinPosterImage> {
    const repository = await this.database.getRepository(MediaRecognitionRecord);
    const record = await repository.findOneBy({ jellyfinLibraryId: libraryId, jellyfinItemId: itemId });
    if (!record || record.status !== 'recognized') {
      throw new NotFoundException('该记录暂无可展示的已识别海报');
    }
    const client = await this.jellyfin.connect();
    const image = await client.primaryPoster(itemId, size);
    if (!image) throw new NotFoundException('Jellyfin 暂无该条目的主海报');
    return image;
  }

  /** 对 RSS 简介兜底已识别条目重新下载并上传主海报至 Jellyfin，失败时不回退已识别状态。 */
  async retryPoster(libraryId: string, itemId: string) {
    const [lock] = this.keys(libraryId);
    const token = await this.claimManualLock(lock);
    if (!token) throw new ConflictException('该媒体库正在处理识别，请稍后重试海报');
    try {
      const repository = await this.database.getRepository(MediaRecognitionRecord);
      const record = await repository.findOneBy({ jellyfinLibraryId: libraryId, jellyfinItemId: itemId });
      if (!record) throw new NotFoundException('媒体识别记录不存在');
      if (record.status !== 'recognized') {
        throw new BadRequestException('仅支持对已识别条目重试写入海报');
      }
      const metadata = record.extra?.metadata;
      if (!metadata?.posterUrl) {
        throw new BadRequestException('该记录没有可重试的海报链接');
      }
      const client = await this.jellyfin.connect();
      const paths = await client.mediaPaths([itemId]);
      if (!paths.has(itemId)) throw new NotFoundException('Jellyfin 已移除此条目');

      const lastAttemptAt = new Date();
      try {
        const image = await this.fetchPoster(metadata.posterUrl);
        await client.uploadPrimaryPoster(itemId, image);
        const nextExtra = mergeExtraMetadata(record.extra, {
          ...metadata,
          posterStatus: 'uploaded',
          posterError: null,
        });
        const message = '已通过 RSS 简介写入元数据与海报';
        await repository.update({ jellyfinLibraryId: libraryId, jellyfinItemId: itemId }, {
          extra: nextExtra,
          message,
          lastAttemptAt,
        });
        return {
          jellyfinItemId: itemId,
          status: record.status,
          matchMethod: record.matchMethod,
          extra: nextExtra,
          message,
          lastAttemptAt: lastAttemptAt.toISOString(),
          recognizedAt: record.recognizedAt?.toISOString() ?? null,
        };
      } catch (error) {
        const reason = (error instanceof Error ? error.message : '海报写入失败').slice(0, 200);
        const nextExtra = mergeExtraMetadata(record.extra, {
          ...metadata,
          posterStatus: 'failed',
          posterError: reason,
        });
        const message = ('已通过 RSS 简介写入元数据，海报写入失败：' + reason).slice(0, 255);
        await repository.update({ jellyfinLibraryId: libraryId, jellyfinItemId: itemId }, {
          extra: nextExtra,
          message,
          lastAttemptAt,
        });
        throw new ServiceUnavailableException(reason);
      }
    } finally {
      await this.releaseManualLock(lock, token);
    }
  }

  /** 手动上传本地图片作为已识别条目的 Jellyfin 主海报；兼容 RSS 兜底与常规已识别记录。 */
  async uploadPoster(libraryId: string, itemId: string, image: DownloadedPoster) {
    const [lock] = this.keys(libraryId);
    const token = await this.claimManualLock(lock);
    if (!token) throw new ConflictException('该媒体库正在处理识别，请稍后上传海报');
    try {
      const repository = await this.database.getRepository(MediaRecognitionRecord);
      const record = await repository.findOneBy({ jellyfinLibraryId: libraryId, jellyfinItemId: itemId });
      if (!record) throw new NotFoundException('媒体识别记录不存在');
      if (record.status !== 'recognized') {
        throw new BadRequestException('仅支持对已识别条目上传海报');
      }
      const client = await this.jellyfin.connect();
      const paths = await client.mediaPaths([itemId]);
      if (!paths.has(itemId)) throw new NotFoundException('Jellyfin 已移除此条目');

      const lastAttemptAt = new Date();
      const metadata = record.extra?.metadata;
      try {
        await client.uploadPrimaryPoster(itemId, image);
        const nextExtra = metadata
          ? mergeExtraMetadata(record.extra, {
            ...metadata,
            posterStatus: 'uploaded',
            posterError: null,
          })
          : (record.extra ?? null);
        const nextMessage = metadata
          ? '已通过 RSS 简介写入元数据并手动上传海报'
          : record.message;
        await repository.update({ jellyfinLibraryId: libraryId, jellyfinItemId: itemId }, {
          ...(metadata ? { extra: nextExtra, message: nextMessage } : {}),
          lastAttemptAt,
        });
        return {
          jellyfinItemId: itemId,
          status: record.status,
          matchMethod: record.matchMethod,
          extra: nextExtra,
          message: nextMessage,
          lastAttemptAt: lastAttemptAt.toISOString(),
          recognizedAt: record.recognizedAt?.toISOString() ?? null,
        };
      } catch (error) {
        const reason = (error instanceof Error ? error.message : '海报写入失败').slice(0, 200);
        // 仅在原海报尚未成功写入时回写失败原因，避免更换已有海报失败时误清空已上传状态。
        if (metadata && metadata.posterStatus !== 'uploaded') {
          const nextExtra = mergeExtraMetadata(record.extra, {
            ...metadata,
            posterStatus: 'failed',
            posterError: reason,
          });
          const nextMessage = ('已通过 RSS 简介写入元数据，海报写入失败：' + reason).slice(0, 255);
          await repository.update({ jellyfinLibraryId: libraryId, jellyfinItemId: itemId }, {
            extra: nextExtra,
            message: nextMessage,
            lastAttemptAt,
          });
        }
        throw new ServiceUnavailableException(reason);
      }
    } finally {
      await this.releaseManualLock(lock, token);
    }
  }

  /** 手动纠正单部剧集下缺失季号/集号的实体分集，仅回填为 null 的字段且不锁库。 */
  async repairSeriesEpisodes(libraryId: string, itemId: string): Promise<EpisodeNumberRepairResult> {
    const [lock] = this.keys(libraryId);
    const token = await this.claimManualLock(lock);
    if (!token) throw new ConflictException('该媒体库正在处理识别，请稍后纠正集号');
    try {
      const repository = await this.database.getRepository(MediaRecognitionRecord);
      const record = await repository.findOneBy({ jellyfinLibraryId: libraryId, jellyfinItemId: itemId });
      if (!record) throw new NotFoundException('媒体识别记录不存在');
      if (record.mediaType !== 'series') throw new BadRequestException('仅剧集支持纠正集号');
      if (record.status === 'removed') throw new BadRequestException('已移除的剧集不支持纠正集号');
      const client = await this.jellyfin.connect();
      const paths = await client.mediaPaths([itemId]);
      if (!paths.has(itemId)) throw new NotFoundException('Jellyfin 已移除此条目');

      const episodes = await client.listSeriesEpisodes(itemId);
      const processedIds = new Set<string>();
      const seriesNeedRefresh = new Set<string>();
      const renewLock = async () => {
        await this.redis.evaluate(
          "if redis.call('GET', KEYS[1]) == ARGV[1] then return redis.call('PEXPIRE', KEYS[1], ARGV[2]) end",
          [lock], [token, leaseMs],
        ).catch(() => undefined);
      };
      const outcome = await this.repairEpisodeBatch(client, episodes, processedIds, seriesNeedRefresh, itemId, renewLock);
      for (const seriesId of seriesNeedRefresh) {
        if (typeof client.refreshSeriesValidation === 'function') {
          await client.refreshSeriesValidation(seriesId).catch(() => undefined);
        }
      }
      return {
        jellyfinItemId: itemId,
        checked: episodes.length,
        repaired: outcome.repaired,
        skipped: outcome.skipped,
        failed: outcome.failed,
      };
    } finally {
      await this.releaseManualLock(lock, token);
    }
  }

  /** 已识别时回填当前作品，待重试时采用已有解析结果或上次查询条件；成人媒体库条目无缓存片名时自动预填标准番号。 */
  async manualFields(libraryId: string, itemId: string) {
    const { record } = await this.manualRecord(libraryId, itemId);
    const title = record.sourceName ? await this.matcher.cachedTitle(record.sourceName, record.mediaType) : undefined;
    if (record.status === 'recognized' && record.selectedCandidate) {
      const { name, year } = record.selectedCandidate;
      const avAltCode = record.matchMethod === 'av_code'
        ? (record.parsedName ?? (record.sourceName ? extractAvCode(record.sourceName) : null))
        : null;
      return { name, year, nameEn: title?.nameEn ?? (avAltCode && avAltCode !== name ? avAltCode : null) };
    }
    const resolvedName = title?.nameZh ?? title?.nameEn ?? record.parsedName;
    if (!resolvedName && record.mediaType === 'movie' && record.sourceName && await this.isAvLibrary(libraryId)) {
      const avCode = extractAvCode(record.sourceName);
      if (avCode) return { name: avCode, nameEn: null, year: null };
    }
    return { name: resolvedName, nameEn: title?.nameEn ?? null,
      year: title ? title.year : record.parsedYear };
  }

  /** 查询指定条目的候选并短期保存原始 Jellyfin 对象。 */
  async searchManually(libraryId: string, itemId: string, name: string, year: number | null) {
    const { record, status } = await this.manualRecord(libraryId, itemId);
    const client = await this.jellyfin.connect();
    const paths = await client.mediaPaths([itemId]);
    if (!paths.has(itemId)) throw new NotFoundException('Jellyfin 已移除此条目');
    const candidates = await client.candidates(record, itemId, name, year);
    if (!candidates.length) return { searchId: null, items: [] };
    const searchId = randomUUID();
    const snapshot: ManualSearch = { name, year, path: paths.get(itemId) ?? null, candidates, status,
      lastAttemptAt: record.lastAttemptAt?.toISOString() ?? null };
    await this.redis.set(this.manualKey(libraryId, itemId, searchId), JSON.stringify(snapshot), manualSearchTtlSeconds);
    return {
      searchId,
      items: candidates.map(({ name, year, providerIds, raw }) => ({
        name, year, providerIds, posterUrl: candidatePosterUrl(raw),
      })),
    };
  }

  /** 持久化管理员选中的候选，接收成功后立即返回识别中。 */
  async confirmManually(libraryId: string, itemId: string, searchId: string, candidateIndex: number) {
    const [lock] = this.keys(libraryId);
    const token = await this.claimManualLock(lock);
    if (!token) throw new ConflictException('该媒体库正在处理识别，请稍后确认');
    try {
      const { repository, record, status } = await this.manualRecord(libraryId, itemId);
      const key = this.manualKey(libraryId, itemId, searchId);
      const raw = await this.redis.get(key);
      if (!raw) throw new ConflictException('候选结果已失效，请重新查找');
      const snapshot = JSON.parse(raw) as ManualSearch;
      if (snapshot.status !== status || snapshot.lastAttemptAt !== (record.lastAttemptAt?.toISOString() ?? null)) {
        throw new ConflictException('媒体识别记录已更新，请重新查找候选');
      }
      const candidate = snapshot.candidates[candidateIndex];
      if (!candidate) throw new BadRequestException('请选择本次查询中的候选');
      const member = manualRecognitionMember(libraryId, itemId);
      const job: ManualJob = { name: snapshot.name, year: snapshot.year, path: snapshot.path, candidate };
      if (await this.redis.evaluate(`
        if redis.call('GET', KEYS[3]) ~= ARGV[1] then return 0 end
        redis.call('HSET', KEYS[1], ARGV[4], ARGV[2])
        redis.call('ZADD', KEYS[2], ARGV[3], ARGV[4])
        return 1
      `, [completionJobsKey, manualDueKey, lock], [token, JSON.stringify(job), String(Date.now()), member]) !== 1) {
        throw new ConflictException('该媒体库正在处理识别，请稍后确认');
      }
      const criteria = { jellyfinLibraryId: libraryId, jellyfinItemId: itemId, status, lastAttemptAt: record.lastAttemptAt ?? IsNull() };
      const result = await repository.update(criteria, {
        parsedName: snapshot.name, parsedYear: snapshot.year, lastAttemptAt: new Date(),
        matchMethod: 'manual', status: 'processing', message: '等待提交至 Jellyfin',
      });
      if (result.affected !== 1) throw new ConflictException('媒体记录状态已变化，请刷新页面');
      await this.redis.delete(key).catch(() => this.logger.warn('手动识别候选缓存暂未清理'));
      return { status: 'processing' as const };
    } finally {
      await this.releaseManualLock(lock, token);
    }
  }

  /** 在共用执行器中领取一条到期手动任务，库级锁与主动检查互斥。 */
  async runManualOnce(): Promise<boolean> {
    const [member] = await this.redis.evaluate("return redis.call('ZRANGE', KEYS[1], '-inf', ARGV[1], 'BYSCORE', 'LIMIT', 0, 1)",
      [manualDueKey], [String(Date.now())]) as string[];
    if (!member) return false;
    const [, libraryId, itemId] = member.split(':');
    const [lock] = this.keys(libraryId);
    const token = await this.claimManualLock(lock);
    if (!token) {
      await this.redis.evaluate("return redis.call('ZADD', KEYS[1], 'XX', ARGV[1], ARGV[2])",
        [manualDueKey], [String(Date.now() + 2_000), member]);
      return false;
    }
    try {
      const raw = await this.redis.evaluate("return redis.call('HGET', KEYS[1], ARGV[1])", [completionJobsKey], [member]);
      if (typeof raw === 'string') await this.applyManualJob(libraryId, itemId, JSON.parse(raw) as ManualJob, lock, token);
      await this.redis.evaluate("redis.call('HDEL', KEYS[1], ARGV[1]); return redis.call('ZREM', KEYS[2], ARGV[1])",
        [completionJobsKey, manualDueKey], [member]);
      return true;
    } finally {
      await this.releaseManualLock(lock, token);
    }
  }

  /** 校验原条目仍可提交，然后发出队列中保存的候选。 */
  private async applyManualJob(libraryId: string, itemId: string, job: ManualJob, lock: string, token: string) {
    const repository = await this.database.getRepository(MediaRecognitionRecord);
    const criteria = { jellyfinLibraryId: libraryId, jellyfinItemId: itemId, status: 'processing' as const, matchMethod: 'manual' as const };
    const record = await repository.findOneBy(criteria);
    if (!record) return;
    const lastAttemptAt = new Date();
    let client: JellyfinClient;
    let previouslyApplied = false;
    try {
      client = await this.jellyfin.connect();
      const paths = await client.mediaPaths([itemId]);
      if (!paths.has(itemId)) throw new NotFoundException('Jellyfin 已移除此条目');
      if (paths.get(itemId) !== job.path) throw new ConflictException('媒体路径已变化，请重新查找候选');
      const previousIds = record.selectedCandidate?.providerIds;
      if (previousIds && matchesProviderIds(previousIds, job.candidate.providerIds)) {
        const actualIds = (await client.mediaProviderIds([itemId])).get(itemId);
        previouslyApplied = matchesProviderIds(previousIds, actualIds) && matchesProviderIds(job.candidate.providerIds, actualIds);
      }
      // 曾通过 RSS 简介写入元数据并锁库的条目，改选 TMDB 等远程候选前先解除 LockData。
      if (!previouslyApplied && record.extra?.metadata && typeof client.unlockItem === 'function') {
        await client.unlockItem(itemId);
      }
    } catch (error) {
      const reason = (error instanceof Error ? error.message : '手动识别提交失败').slice(0, 255);
      const saved = await repository.update(criteria, { lastAttemptAt, status: 'retry', matchMethod: null, message: reason });
      if (saved.affected === 1) await this.reportRetry(libraryId, itemId, job.name, reason);
      return;
    }
    if (await this.redis.evaluate("if redis.call('GET', KEYS[1]) == ARGV[1] then return redis.call('PEXPIRE', KEYS[1], ARGV[2]) end",
      [lock], [token, leaseMs]) !== 1) throw new ServiceUnavailableException('已失去手动识别任务执行权');
    const nextExtra = record.extra?.metadata ? clearExtraMetadata(record.extra) : undefined;
    if (previouslyApplied) {
      const { name, year, providerIds } = job.candidate;
      await repository.update(criteria, {
        status: 'recognized', recognizedAt: new Date(), selectedCandidate: { name, year, providerIds },
        ...(nextExtra !== undefined ? { extra: nextExtra } : {}),
        message: 'Jellyfin 已应用所选候选',
      });
      return;
    }
    await this.submitCandidate(repository, criteria, client, job.candidate, {
      parsedName: job.name, parsedYear: job.year, matchMethod: 'manual',
      ...(nextExtra !== undefined ? { extra: nextExtra } : {}),
    });
  }

  /** 先保存待确认记录再发起请求，避免进程中断后重复提交同一候选。 */
  private async submitCandidate(repository: Repository<MediaRecognitionRecord>,
    criteria: FindOptionsWhere<MediaRecognitionRecord> & { jellyfinItemId: string; jellyfinLibraryId: string }, client: JellyfinClient,
    candidate: JellyfinCandidate, fields: Pick<MediaRecognitionRecord, 'parsedName' | 'parsedYear' | 'matchMethod'> & { extra?: MediaRecognitionExtra | null },
    libraryName?: string,
  ) {
    const lastAttemptAt = new Date();
    const { name, year, providerIds } = candidate;
    const saved = await repository.update(criteria, {
      ...fields, lastAttemptAt, selectedCandidate: { name, year, providerIds }, status: 'confirming',
      message: '已向 Jellyfin 提交识别，等待下次检查确认',
    });
    if (saved.affected !== 1) return;

    // 后续条目可以继续处理，迟到的响应只更新本次仍待确认的提交。
    void client.apply(criteria.jellyfinItemId, candidate).catch(async error => {
      const rejected = error instanceof JellyfinHttpError && error.upstreamStatus >= 400 && error.upstreamStatus < 500
        && ![408, 429].includes(error.upstreamStatus);
      const updated = await repository.update({ ...criteria, status: 'confirming', lastAttemptAt }, rejected
        ? { status: 'retry', message: error.message }
        : { message: 'Jellyfin 请求结果未确认，等待下次检查' });
      if (rejected && updated.affected === 1) {
        await this.reportRetry(criteria.jellyfinLibraryId, criteria.jellyfinItemId, fields.parsedName || name, error.message, libraryName);
      }
    }).catch(() => this.logger.warn('Jellyfin 提交结果暂未写入媒体识别记录'));
  }

  /** 只有写入待重试后才登记通知，按媒体库合并不同作品。 */
  private async reportRetry(libraryId: string, itemId: string, name: string | null, reason: string, libraryName?: string) {
    await this.alerts?.report({ kind: 'recognition', id: itemId, subject: name || itemId, reason,
      group: libraryId, groupName: libraryName });
  }

  /** 获取与主动检查、完成通知共用的库级租约。 */
  private async claimManualLock(key: string): Promise<string | null> {
    const token = randomUUID();
    const result = await this.redis.evaluate("return redis.call('SET', KEYS[1], ARGV[1], 'NX', 'PX', ARGV[2])",
      [key], [token, leaseMs]);
    return result === 'OK' ? token : null;
  }

  /** 仅释放当前手动执行者持有的租约。 */
  private async releaseManualLock(key: string, token: string) {
    await this.redis.evaluate("if redis.call('GET', KEYS[1]) == ARGV[1] then return redis.call('DEL', KEYS[1]) end",
      [key], [token]).catch(() => this.logger.warn('手动识别锁将按租约过期'));
  }

  /** 手动选择适用于所选库中待重试或已识别的条目。 */
  private async manualRecord(libraryId: string, itemId: string) {
    const repository = await this.database.getRepository(MediaRecognitionRecord);
    const record = await repository.findOneBy({ jellyfinLibraryId: libraryId, jellyfinItemId: itemId });
    if (!record) throw new NotFoundException('媒体识别记录不存在');
    const { status } = record;
    if (status !== 'retry' && status !== 'recognized') throw new ConflictException('当前记录暂不可手动识别');
    return { repository, record, status };
  }

  /** 候选快照仅能用于生成它的条目和查询。 */
  private manualKey(libraryId: string, itemId: string, searchId: string): string {
    return `media-recognition:manual:${libraryId}:${itemId}:${searchId}`;
  }

  /** 创建一次主动、完成通知或定时巡检触发的库检查记录。 */
  private newTask(libraryId: string, job?: MediaCompletionJob, trigger: RecognitionCheck['trigger'] = job ? 'completed' : 'manual'): RecognitionCheck {
    return { id: job?.id ?? randomUUID(), libraryId, trigger, status: 'checking', registered: 0,
      recognized: 0, retry: 0, removed: 0, startedAt: new Date(job?.receivedAt ?? Date.now()).toISOString(), finishedAt: null, message: null,
      ...(job ? { torrentHash: job.torrentHash } : {}),
      ...(job?.checkAfter === undefined ? {} : { checkAfter: new Date(job.checkAfter).toISOString() }) };
  }

  /** 串行执行同一媒体库的手动和自动检查。 */
  private async acquire(task: RecognitionCheck) {
    if (await this.redis.evaluate(beginCheck, this.keys(task.libraryId), [task.id, JSON.stringify(task), leaseMs]) !== 1) {
      throw new ConflictException('该媒体库正在检查');
    }
  }

  /** 收尾处理规则修改 qb_category 触发的 Auto TMM 目录迁移：待脱离 moving 后防重叠删除旧 Jellyfin 条目、标记旧识别记录为 removed 并刷新新旧媒体库。 */
  async reconcileCategoryRelocations(
    client: JellyfinClient,
    allLibraries?: RecognitionLibrary[],
    filterLibraryId?: string,
  ): Promise<number> {
    if (!this.qbittorrent || typeof this.redis?.evaluate !== 'function') return 0;
    const raw = await this.redis.evaluate("return redis.call('HGETALL', KEYS[1])", [categoryRelocationsKey], []);
    if (!Array.isArray(raw) || raw.length === 0) return 0;

    const records: CategoryRelocationRecord[] = [];
    for (let i = 0; i + 1 < raw.length; i += 2) {
      const hash = String(raw[i]);
      try {
        const parsed = JSON.parse(String(raw[i + 1])) as CategoryRelocationRecord;
        if (!parsed?.torrentHash) continue;
        if (filterLibraryId && parsed.oldLibraryId !== filterLibraryId && parsed.newLibraryId !== filterLibraryId) {
          continue;
        }
        records.push({ ...parsed, torrentHash: hash });
      } catch {
        await this.redis.evaluate("return redis.call('HDEL', KEYS[1], ARGV[1])", [categoryRelocationsKey], [hash]).catch(() => undefined);
      }
    }
    if (!records.length) return 0;

    let qb: QBittorrentDownloadClient;
    let allTorrents: QBittorrentQueueTorrent[];
    let libraries: RecognitionLibrary[];
    try {
      qb = await this.qbittorrent.connect();
      [allTorrents, libraries] = await Promise.all([
        qb.torrents(),
        allLibraries ? Promise.resolve(allLibraries) : (typeof client.libraries === 'function' ? client.libraries() : Promise.resolve([])),
      ]);
    } catch {
      this.logger.warn('分类迁移收尾暂无法读取 qBittorrent 或 Jellyfin 媒体库，保留待下次检查重试');
      return 0;
    }

    const itemsByLibraryId = new Map<string, Array<{ id: string; name: string; path: string | null }>>();
    const loadLibraryItems = async (library: RecognitionLibrary) => {
      const cached = itemsByLibraryId.get(library.id);
      if (cached) return cached;
      const items = library.mediaType === 'movie'
        ? (typeof client.listMovies === 'function' ? await client.listMovies(library.id) : [])
        : (typeof client.listSeries === 'function' ? await client.listSeries(library.id) : []);
      itemsByLibraryId.set(library.id, items);
      return items;
    };

    const recordRepo = await this.database.getRepository(MediaRecognitionRecord);
    const librariesToRefresh = new Set<string>();
    let cleanedCount = 0;

    for (const rec of records) {
      const torrent = allTorrents.find(item => item.hash === rec.torrentHash);
      // 仍在后台搬运中的大文件种子保持在 Redis 中，留待下一轮检查。
      if (torrent?.state === 'moving') continue;

      const oldCompleted = (completedContentPath(rec.oldSavePath, rec.oldContentPath) ?? rec.oldContentPath).trim();
      const newCompleted = torrent
        ? ((torrent.savePath && torrent.contentPath ? completedContentPath(torrent.savePath, torrent.contentPath) : null) ?? torrent.contentPath ?? '').trim()
        : '';

      // 新旧分类指向同一物理目录、路径未发生实质变化时，直接清除待收尾快照，不动 Jellyfin。
      if (torrent && oldCompleted && newCompleted && storageOverlaps(oldCompleted, newCompleted)) {
        await this.redis.evaluate("return redis.call('HDEL', KEYS[1], ARGV[1])", [categoryRelocationsKey], [rec.torrentHash]);
        continue;
      }

      // 若共享同一 .Mixed 旧目录的其他分集种子尚未搬离，暂缓删除旧条目。
      const stillOccupiedByLiveTorrent = Boolean(oldCompleted) && allTorrents.some(live => {
        const liveCompleted = ((live.savePath && live.contentPath ? completedContentPath(live.savePath, live.contentPath) : null) ?? live.contentPath ?? '').trim();
        return Boolean(liveCompleted && storageOverlaps(oldCompleted, liveCompleted));
      });
      if (stillOccupiedByLiveTorrent) continue;

      let oldCleanedOk = true;
      const oldLibrary = libraries.find(item => item.id === rec.oldLibraryId);
      if (oldLibrary && oldCompleted) {
        try {
          const libItems = await loadLibraryItems(oldLibrary);
          const matches = libItems.filter(item =>
            item.path
            && relatedMediaPath(oldCompleted, item.path)
            && !allTorrents.some(live => live.contentPath && storageOverlaps(item.path!, live.contentPath)));
          for (const oldItem of matches) {
            try {
              await client.deleteItem(oldItem.id);
            } catch (error) {
              if (!(error instanceof JellyfinHttpError && error.upstreamStatus === 404)) {
                oldCleanedOk = false;
                this.logger.warn(`清理分类迁移后的 Jellyfin 旧条目 ${oldItem.id} 失败，保留待下次检查重试`);
                continue;
              }
            }
            await recordRepo.update(
              { jellyfinItemId: oldItem.id },
              { status: 'removed', message: '规则保存分类变更移动目录，旧路径条目已从 Jellyfin 移除' },
            ).catch(() => undefined);
            cleanedCount++;
          }
          librariesToRefresh.add(oldLibrary.id);
        } catch {
          oldCleanedOk = false;
          this.logger.warn(`读取媒体库 ${oldLibrary.id} 清理迁移旧条目失败，保留待下次检查重试`);
        }
      }
      if (!oldCleanedOk) continue;

      if (torrent) {
        if (rec.newLibraryId) librariesToRefresh.add(rec.newLibraryId);
        const inferredLibrary = torrent.savePath ? libraryForSavePath(libraries, torrent.savePath) : undefined;
        if (inferredLibrary) librariesToRefresh.add(inferredLibrary.id);
      }

      await this.redis.evaluate("return redis.call('HDEL', KEYS[1], ARGV[1])", [categoryRelocationsKey], [rec.torrentHash]);
    }

    if (librariesToRefresh.size > 0 && typeof client.refreshLibrary === 'function') {
      for (const libId of librariesToRefresh) {
        await client.refreshLibrary(libId).catch(() => undefined);
      }
      const { refreshWaitSeconds } = await this.settings();
      if (refreshWaitSeconds > 0) {
        await new Promise(resolve => setTimeout(resolve, refreshWaitSeconds * 1000));
      }
    }

    return cleanedCount;
  }

  /** 正常完成或记录失败，已提交分页位置可以在下一次检查复用。 */
  private async run(library: RecognitionLibrary, client: JellyfinClient, task: RecognitionCheck, focus: JellyfinMedia[] = []) {
    let output: RecognitionCheck;
    const checkStartedAt = new Date();
    try {
      if (task.trigger === 'manual') {
        const cleanedRelocations = await this.reconcileCategoryRelocations(client, undefined, library.id).catch(() => 0);
        task.removed += cleanedRelocations;
      }
      await this.register(library, task, focus);
      await this.scan(library, client, task);
      await this.recognizePending(library, client, task, focus.map(item => item.id));
      const confirmedSeriesIds = await this.confirmPending(library, client, task, checkStartedAt);
      if (library.mediaType === 'series') {
        await this.repairMissingEpisodeNumbers(library, client, task, confirmedSeriesIds);
      }
      output = { ...task, status: 'completed', finishedAt: new Date().toISOString() };
    } catch (error) {
      output = { ...task, status: 'failed', finishedAt: new Date().toISOString(),
        message: error instanceof ServiceUnavailableException ? error.message : '检查暂未完成，请稍后重试' };
    }
    await this.saveTask(output);
    return output;
  }

  /** 按条目 ID 确认本轮开始前已提交的候选，独立于媒体库增量游标，并返回本轮新确认识别的条目 ID 列表。 */
  private async confirmPending(library: RecognitionLibrary, client: JellyfinClient, task: RecognitionCheck, checkStartedAt: Date): Promise<string[]> {
    const repository = await this.database.getRepository(MediaRecognitionRecord);
    const scope = { jellyfinLibraryId: library.id, status: 'confirming' as const, lastAttemptAt: LessThan(checkStartedAt) };
    const confirmedIds: string[] = [];
    let after: string | undefined;
    for (;;) {
      await this.saveTask(task);
      const rows = await repository.find({
        where: after ? { ...scope, jellyfinItemId: MoreThan(after) } : scope,
        select: { jellyfinItemId: true, lastAttemptAt: true, selectedCandidate: true, parsedName: true, sourceName: true },
        order: { jellyfinItemId: 'ASC' }, take: pageSize,
      });
      if (!rows.length) return confirmedIds;
      const providerIds = await client.mediaProviderIds(rows.map(row => row.jellyfinItemId)).catch(() => undefined);
      await this.saveTask(task);
      const now = new Date();
      for (const row of rows) {
        const criteria = { jellyfinLibraryId: library.id, jellyfinItemId: row.jellyfinItemId,
          status: 'confirming' as const, lastAttemptAt: row.lastAttemptAt ?? IsNull() };
        const expected = row.selectedCandidate?.providerIds;
        if (expected && matchesProviderIds(expected, providerIds?.get(row.jellyfinItemId))) {
          const saved = await repository.update(criteria, { status: 'recognized', recognizedAt: now, lastTaskId: task.id,
            message: 'Jellyfin 已应用所选候选' });
          if (saved.affected === 1) {
            task.recognized++;
            confirmedIds.push(row.jellyfinItemId);
          }
        } else if (row.lastAttemptAt && now.getTime() - row.lastAttemptAt.getTime() >= confirmationTimeoutMs) {
          const message = providerIds?.has(row.jellyfinItemId) ? '确认超时，Jellyfin 条目未匹配本次候选' : '确认超时，暂无法读取 Jellyfin 条目';
          const saved = await repository.update(criteria, { status: 'retry', lastTaskId: task.id, message });
          if (saved.affected === 1) {
            task.retry++;
            await this.reportRetry(library.id, row.jellyfinItemId, row.parsedName || row.sourceName, message,
              formatJellyfinLibraryName(library.name, library.title));
          }
        }
      }
      after = rows.at(-1)?.jellyfinItemId;
    }
  }

  /** 在剧集库检查末尾自动纠正缺失季号/集号的实体分集：先定向复查本轮刚确认识别的剧集，再按 DateCreated 倒序时间游标增量扫描。 */
  private async repairMissingEpisodeNumbers(
    library: RecognitionLibrary,
    client: JellyfinClient,
    task: RecognitionCheck,
    confirmedSeriesIds: string[],
  ): Promise<void> {
    if (typeof client?.episodePage !== 'function' || typeof client?.updateEpisodeNumbers !== 'function') return;
    const processedIds = new Set<string>();
    const seriesNeedRefresh = new Set<string>();
    const renew = () => this.saveTask(task);

    // 1. 本轮刚由 confirming 确认为 recognized 的剧集刚经历 ReplaceAllMetadata 全量刷新，先定向复查其全部分集。
    if (typeof client.listSeriesEpisodes === 'function') {
      for (const seriesId of new Set(confirmedSeriesIds)) {
        await renew();
        try {
          const episodes = await client.listSeriesEpisodes(seriesId);
          const outcome = await this.repairEpisodeBatch(client, episodes, processedIds, seriesNeedRefresh, seriesId, renew);
          if (outcome.repaired > 0) task.repairedEpisodes = (task.repairedEpisodes ?? 0) + outcome.repaired;
        } catch {
          this.logger.warn(`剧集 ${seriesId} 确认识别后纠正集号失败，保留待手动处理`);
        }
      }
    }

    // 2. 按 DateCreated 倒序 + Redis 时间游标（含 5 分钟安全回看缓冲）增量扫描新入库实体分集；首次无游标时扫完一次全库清空存量。
    const cursorKey = this.episodeCursorKey(library.id);
    const cursor = typeof this.redis?.get === 'function' ? await this.redis.get(cursorKey) : null;
    const cursorMs = cursor ? Date.parse(cursor) : Number.NaN;
    const cutoffMs = Number.isFinite(cursorMs) ? cursorMs - episodeCursorOverlapMs : null;
    let newestAddedAt: string | null = null;
    let hadFailure = false;

    try {
      for (let pageIndex = 0; pageIndex < maxEpisodeRepairPages; pageIndex++) {
        await renew();
        const page = await client.episodePage(library.id, pageIndex * episodeRepairPageSize, episodeRepairPageSize, true);
        if (!page.length) break;
        if (pageIndex === 0) newestAddedAt = page.find(item => item.addedAt)?.addedAt ?? null;

        let reachedCutoff = false;
        const candidates: JellyfinEpisodeSummary[] = [];
        for (const item of page) {
          if (cutoffMs !== null && item.addedAt) {
            const itemMs = Date.parse(item.addedAt);
            if (Number.isFinite(itemMs) && itemMs < cutoffMs) {
              reachedCutoff = true;
              break;
            }
          }
          candidates.push(item);
        }

        const outcome = await this.repairEpisodeBatch(client, candidates, processedIds, seriesNeedRefresh, null, renew);
        if (outcome.repaired > 0) task.repairedEpisodes = (task.repairedEpisodes ?? 0) + outcome.repaired;
        if (outcome.failed > 0) hadFailure = true;

        if (reachedCutoff || page.length < episodeRepairPageSize) break;
      }

      if (!hadFailure && newestAddedAt && (!cursor || newestAddedAt > cursor) && typeof this.redis?.set === 'function') {
        await this.redis.set(cursorKey, newestAddedAt);
      }
    } catch {
      this.logger.warn(`媒体库 ${library.id} 分集集号增量扫描暂不可用，下次检查自动重试`);
    }

    // 3. 若有分集原本连季号都为空，补齐后对所属剧集触发一次 ValidationOnly 轻量刷新以归回对应季。
    if (typeof client.refreshSeriesValidation === 'function') {
      for (const seriesId of seriesNeedRefresh) {
        await client.refreshSeriesValidation(seriesId).catch(() => undefined);
      }
    }
  }

  /** 对一批实体分集执行缺失季号/集号回填（仅补 null 字段，不覆写已有值、不加锁）。 */
  private async repairEpisodeBatch(
    client: JellyfinClient,
    episodes: JellyfinEpisodeSummary[],
    processedIds: Set<string>,
    seriesNeedRefresh: Set<string>,
    fallbackSeriesId: string | null,
    onProgress?: () => Promise<void>,
  ): Promise<{ repaired: number; skipped: number; failed: number }> {
    let repaired = 0;
    let skipped = 0;
    let failed = 0;
    for (const episode of episodes) {
      if (processedIds.has(episode.id)) continue;
      processedIds.add(episode.id);
      const missingSeason = episode.parentIndexNumber === null;
      const missingEpisode = episode.indexNumber === null;
      if (!missingSeason && !missingEpisode) continue;
      const parsed = parseEpisodeNumberFromPath(episode.path);
      if (!parsed) {
        skipped++;
        continue;
      }
      const patch: { parentIndexNumber?: number; indexNumber?: number; indexNumberEnd?: number | null } = {};
      if (missingSeason) patch.parentIndexNumber = parsed.season;
      if (missingEpisode) {
        patch.indexNumber = parsed.episode;
        if (parsed.episodeEnd !== null) patch.indexNumberEnd = parsed.episodeEnd;
      }
      try {
        if (onProgress) await onProgress();
        await client.updateEpisodeNumbers(episode.id, patch);
        repaired++;
        if (missingSeason) {
          const seriesId = episode.seriesId ?? fallbackSeriesId;
          if (seriesId) seriesNeedRefresh.add(seriesId);
        }
      } catch {
        failed++;
        this.logger.warn(`分集 ${episode.id} 回填季号/集号失败，将在后续检查或手动纠正时重试`);
      }
    }
    return { repaired, skipped, failed };
  }

  /** 按添加时间分页，在 MariaDB 提交每页后保存 Redis 续跑位置。 */
  private async scan(library: RecognitionLibrary, client: JellyfinClient, task: RecognitionCheck) {
    const raw = await this.redis.get(this.keys(library.id)[2]);
    const progress: RecognitionProgress = raw ? JSON.parse(raw) as RecognitionProgress : { boundary: null };
    const first = await client.page(library, 0, pageSize);
    if (!first.length) {
      await this.saveTask(task, { boundary: null });
      return;
    }
    const head = first[0];
    if (progress.scan && !sameItem(head, progress.scan.head)) delete progress.scan;
    const newest = progress.scan?.newest ?? { addedAt: head.addedAt, itemIds: [] };
    const newestIds = new Set(newest.itemIds);
    const registeredAtBoundary = new Set(progress.boundary?.itemIds);
    for (;;) {
      await this.saveTask(task);
      const resume = progress.scan;
      const page = resume ? await client.page(library, resume.offset, pageSize) : first;
      if (resume && !sameItem(page[0], resume.tail)) {
        await this.saveTask(task, { boundary: progress.boundary });
        throw new ServiceUnavailableException('媒体库列表在检查期间发生变化，可重新发起检查');
      }
      const entries = resume ? page.slice(1) : page;
      const candidates: JellyfinMedia[] = [];
      for (const item of entries) {
        if (progress.boundary && item.addedAt < progress.boundary.addedAt) break;
        if (item.addedAt === newest.addedAt) newestIds.add(item.id);
        if (item.addedAt !== progress.boundary?.addedAt || !registeredAtBoundary.has(item.id)) candidates.push(item);
      }
      await this.register(library, task, candidates);
      const tail = page.at(-1)!;
      newest.itemIds = [...newestIds];
      if (page.length < pageSize || (progress.boundary && tail.addedAt < progress.boundary.addedAt)) {
        if (!sameItem((await client.page(library, 0, 1))[0], head)) {
          await this.saveTask(task, { boundary: progress.boundary });
          throw new ServiceUnavailableException('媒体库列表在检查期间发生变化，可重新发起检查');
        }
        const boundary = progress.boundary && newest.addedAt < progress.boundary.addedAt ? progress.boundary : newest;
        await this.saveTask(task, { boundary });
        return;
      }
      progress.scan = { head, newest, tail, offset: (resume?.offset ?? 0) + page.length - 1 };
      await this.saveTask(task, progress);
    }
  }

  /** 幂等登记作品，保留既有识别结果。 */
  private async register(library: RecognitionLibrary, task: RecognitionCheck, candidates: JellyfinMedia[]) {
    if (!candidates.length) return;
    const unique = [...new Map(candidates.map(item => [item.id, item])).values()];
    const repository = await this.database.getRepository(MediaRecognitionRecord);
    const existing = await repository.findBy({ jellyfinItemId: In(unique.map(item => item.id)) });
    const known = new Set(existing.map(row => row.jellyfinItemId));
    const missing = unique.filter(item => !known.has(item.id));
    if (missing.length) {
      await repository.createQueryBuilder().insert().values(missing.map(item => ({
        jellyfinItemId: item.id, jellyfinLibraryId: library.id, mediaType: library.mediaType, sourceName: sourceName(library, item.path),
      }))).orUpdate(['jellyfin_item_id'], ['jellyfin_item_id']).execute();
      task.registered += missing.length;
    }
  }

  /** 分批识别待处理条目和待重试条目，主动检查跳过 24 小时冷却，同轮只尝试一次。 */
  private async recognizePending(library: RecognitionLibrary, client: JellyfinClient, task: RecognitionCheck, focus: string[]) {
    const repository = await this.database.getRepository(MediaRecognitionRecord);
    const stagedCriteria = { jellyfinLibraryId: library.id, status: 'processing' as const, matchMethod: 'manual' as const };
    const staged = await repository.find({ where: stagedCriteria, select: { jellyfinItemId: true, parsedName: true, sourceName: true } });
    const stagedJobs = staged.length
      ? await this.redis.evaluate("return redis.call('HMGET', KEYS[1], unpack(ARGV))", [completionJobsKey],
        staged.map(row => manualRecognitionMember(library.id, row.jellyfinItemId))) as Array<string | null>
      : [];
    const lost = staged.filter((_row, index) => stagedJobs[index] === null).map(row => row.jellyfinItemId);
    if (lost.length) {
      const message = '手动识别任务已丢失，请重新查找候选';
      const updated = await repository.update({ ...stagedCriteria, jellyfinItemId: In(lost) }, {
        status: 'retry', matchMethod: null, lastAttemptAt: new Date(), message,
      });
      if (updated.affected && this.alerts) {
        const lostIds = new Set(lost);
        for (const row of staged.filter(row => lostIds.has(row.jellyfinItemId))) {
          await this.reportRetry(library.id, row.jellyfinItemId, row.parsedName || row.sourceName, message,
            formatJellyfinLibraryName(library.name, library.title));
        }
      }
    }
    const skipLost = new Set(lost);
    const retryBefore = new Date(Date.now() - retryCooldownMs);
    const retryCriteria = task.trigger === 'manual'
      ? { jellyfinLibraryId: library.id, status: 'retry' as const }
      : { jellyfinLibraryId: library.id, status: 'retry' as const, lastAttemptAt: Or(IsNull(), LessThanOrEqual(retryBefore)) };
    const eligible = [
      { jellyfinLibraryId: library.id, status: 'pending' as const },
      { jellyfinLibraryId: library.id, status: 'processing' as const, matchMethod: Or(IsNull(), Not('manual')) },
      retryCriteria,
    ];
    const select = { jellyfinItemId: true, status: true, selectedCandidate: true, extra: true };
    if (focus.length) {
      const prioritizedRows = await repository.find({
        where: eligible.map(criteria => ({ ...criteria, jellyfinItemId: In(focus) })),
        select,
      });
      await this.recognizeBatch(library, client, task, prioritizedRows.filter(row => !skipLost.has(row.jellyfinItemId)));
    }
    const prioritized = new Set(focus);
    let after: string | undefined;
    for (;;) {
      await this.saveTask(task);
      const rows = await repository.find({
        where: after ? eligible.map(criteria => ({ ...criteria, jellyfinItemId: MoreThan(after) })) : eligible,
        select,
        order: { jellyfinItemId: 'ASC' }, take: pageSize });
      if (!rows.length) return;
      await this.recognizeBatch(library, client, task, rows.filter(row => !prioritized.has(row.jellyfinItemId) && !skipLost.has(row.jellyfinItemId)));
      after = rows.at(-1)?.jellyfinItemId;
    }
  }

  /** 核对现存路径并逐条处理，已识别记录不会被重新提交。 */
  private async recognizeBatch(library: RecognitionLibrary, client: JellyfinClient, task: RecognitionCheck,
    rows: Array<Pick<MediaRecognitionRecord, 'jellyfinItemId' | 'status' | 'selectedCandidate'> & { extra?: MediaRecognitionExtra | null }>,
  ) {
    if (!rows.length) return;
    const repository = await this.database.getRepository(MediaRecognitionRecord);
    const pendingStatuses = In<MediaRecognitionRecord['status']>(['pending', 'retry', 'processing']);
    const paths = await client.mediaPaths(rows.map(row => row.jellyfinItemId));
    const previousIds = rows.filter(row => row.status === 'retry' && row.selectedCandidate && paths.has(row.jellyfinItemId))
      .map(row => row.jellyfinItemId);
    const providerIds = previousIds.length ? await client.mediaProviderIds(previousIds).catch(() => undefined) : undefined;
    for (const row of rows) {
      const id = row.jellyfinItemId;
      await this.saveTask(task);
      const criteria = { jellyfinItemId: id, jellyfinLibraryId: library.id };
      if (!paths.has(id)) {
        const removed = await repository.update({ ...criteria, status: pendingStatuses }, { status: 'removed', message: 'Jellyfin 已移除此条目' });
        task.removed += removed.affected ?? 0;
        continue;
      }
      const previousCandidate = row.status === 'retry' ? row.selectedCandidate : null;
      if (previousCandidate) {
        if (!providerIds?.has(id)) continue;
        if (matchesProviderIds(previousCandidate.providerIds, providerIds.get(id))) {
          const saved = await repository.update({ ...criteria, status: 'retry' }, {
            status: 'recognized', recognizedAt: new Date(), lastTaskId: task.id, message: 'Jellyfin 已应用所选候选',
          });
          if (saved.affected === 1) task.recognized++;
          continue;
        }
      }
      const rawPath = paths.get(id) ?? null;
      const original = sourceName(library, rawPath);
      const claimed = await repository.update({ ...criteria, status: pendingStatuses }, {
        status: 'processing', sourceName: original, lastAttemptAt: new Date(), lastTaskId: task.id,
      });
      if (claimed.affected !== 1) continue;
      const result = await this.identify(library, client, task, id, original, rawPath, row.extra);
      await this.saveTask(task);
      const attempt = { ...criteria, status: 'processing' as const, lastTaskId: task.id };
      if (result.status === 'submit') {
        const { candidate, parsedName, parsedYear, matchMethod } = result;
        await this.submitCandidate(repository, attempt, client, candidate, { parsedName, parsedYear, matchMethod },
          formatJellyfinLibraryName(library.name, library.title));
      } else if (result.status === 'av_recognized') {
        const saved = await repository.update(attempt, {
          parsedName: result.parsedName,
          parsedYear: result.parsedYear,
          selectedCandidate: result.selectedCandidate,
          matchMethod: 'av_code',
          status: 'recognized',
          recognizedAt: new Date(),
          lastAttemptAt: new Date(),
          message: result.message,
        });
        if (saved.affected === 1) task.recognized++;
      } else if (result.status === 'rss_desc') {
        const saved = await repository.update(attempt, {
          parsedName: result.parsedName,
          parsedYear: result.parsedYear,
          selectedCandidate: result.selectedCandidate,
          extra: result.extra,
          matchMethod: 'rss_desc',
          status: 'recognized',
          recognizedAt: new Date(),
          lastAttemptAt: new Date(),
          message: result.message,
        });
        if (saved.affected === 1) task.recognized++;
      } else {
        const saved = await repository.update(attempt, result);
        if (saved.affected === 1) {
          task.retry++;
          await this.reportRetry(library.id, id, result.parsedName || original, result.message,
            formatJellyfinLibraryName(library.name, library.title));
        }
      }
    }
  }

  /** 优先按种子根路径反查 rss_media 获取片名与年份（无结果再调 AI）；远程无候选或无法确认时尝试 RSS 简介兜底。 */
  private async identify(
    library: RecognitionLibrary,
    client: JellyfinClient,
    task: RecognitionCheck,
    id: string,
    original: string | null,
    rawPath: string | null = null,
    existingExtra: MediaRecognitionExtra | null = null,
  ) {
    const fields = { parsedName: null as string | null, parsedYear: null as number | null,
      selectedCandidate: null as MediaRecognitionRecord['selectedCandidate'], matchMethod: null as MediaRecognitionRecord['matchMethod'] };
    try {
      if (!original) return { ...fields, status: 'retry' as const, message: 'Jellyfin 未提供可用的文件名或目录名' };
      const linkedRssMedia = await this.findLinkedRssMedia(library, rawPath);
      if (library.mediaType === 'movie' && (linkedRssMedia?.type === 'av' || await this.isAvLibrary(library.id))) {
        return await this.identifyAv(library, client, task, id, original, rawPath, linkedRssMedia);
      }
      const fromRss = linkedRssMedia ? resolveTitleFromRssMedia(library, linkedRssMedia, original) : null;
      const { nameZh, nameEn, year, seasonNumber } = fromRss ?? await this.matcher.parse(original, library.mediaType);
      fields.parsedYear = year;
      const laterSeason = library.mediaType === 'series' && isLaterSeason(original, seasonNumber);
      const queries = [{ name: nameZh, language: '中文' }, { name: nameEn, language: '英文' }];
      const failures: Array<{ language: string; reason: string }> = [];
      const fallback: NonNullable<ReturnType<MediaRecognitionMatcherService['matchSingleCandidate']>>[] = [];
      for (const { name, language } of queries) {
        if (!name || name === fields.parsedName) continue;
        fields.parsedName = name;
        await this.saveTask(task);
        const candidates = await client.candidates(library, id, name, laterSeason ? null : year);
        await this.saveTask(task);
        const match = laterSeason ? this.matcher.matchLaterSeason(name, candidates)
          : await this.matcher.match({ name, year }, library.mediaType, candidates);
        if (!match.candidate) {
          failures.push({ language, reason: match.message });
          if (!laterSeason) {
            const single = this.matcher.matchSingleCandidate(name, year, candidates);
            if (single) fallback.push(single);
          }
          continue;
        }
        return { ...fields, status: 'submit' as const, candidate: match.candidate, matchMethod: match.method };
      }
      const best = fallback.find(match => match.method === 'nameOnly') ?? fallback[0];
      if (best) {
        if (fallback.some(match => match.method === best.method && !matchesProviderIds(best.candidate.providerIds, match.candidate.providerIds))) {
          const descFallback = await this.tryRssDescriptionFallback(library, client, task, id, original, linkedRssMedia, fields, existingExtra);
          if (descFallback) return descFallback;
          return { ...fields, status: 'retry' as const, message: '中文和英文查询的单候选指向不同作品' };
        }
        return { ...fields, parsedName: best.name, status: 'submit' as const, candidate: best.candidate, matchMethod: best.method };
      }
      // 远程候选为空或均无法确认时，尝试用已关联的 RSS description 兜底回写（单部电影与剧集）。
      const descFallback = await this.tryRssDescriptionFallback(library, client, task, id, original, linkedRssMedia, fields, existingExtra);
      if (descFallback) return descFallback;
      const message = failures.length > 1
        ? failures.map(({ language, reason }) => `${language}：${reason.slice(0, 120)}`).join('；')
        : failures[0]?.reason ?? 'AI 无法从文件名或目录名确定片名';
      return { ...fields, status: 'retry' as const, message };
    } catch (error) {
      return { ...fields, status: 'retry' as const, message: error instanceof ServiceUnavailableException ? error.message : '媒体识别暂未完成，请稍后重试' };
    }
  }

  /** 直接下载远端海报图片，不复用仅用于 Jellyfin 客户端订阅下发的代理配置。 */
  protected fetchPoster(posterUrl: string) {
    return downloadRemotePoster(posterUrl);
  }

  /** 判断指定 Jellyfin 媒体库是否在下载规则中绑定了成人 (AV) 资源类型（用于严格隔离普通电影库与成人库）。 */
  private async isAvLibrary(libraryId: string): Promise<boolean> {
    if (typeof this.database?.getRepository !== 'function') return false;
    try {
      const ruleRepo = await this.database.getRepository(RssDownloadRule);
      if (typeof ruleRepo?.find !== 'function') return false;
      const rules = await ruleRepo.find({ where: { jellyfinLibraryId: libraryId } });
      return Array.isArray(rules) && rules.some(rule => Array.isArray(rule.resourceTypes) && rule.resourceTypes.includes('av'));
    } catch {
      return false;
    }
  }

  /** 成人 (AV) 纯番号确定性识别（0 次 AI 调用、0 次 rss_desc 覆盖）：已由 MetaTube 刮好同番号直接确认，未刮条目严格核对候选番号一致。 */
  private async identifyAv(
    library: RecognitionLibrary,
    client: JellyfinClient,
    task: RecognitionCheck,
    id: string,
    original: string,
    rawPath: string | null,
    linkedRssMedia: RssMedia | null,
  ) {
    const fields = {
      parsedName: null as string | null,
      parsedYear: null as number | null,
      selectedCandidate: null as MediaRecognitionRecord['selectedCandidate'],
      matchMethod: null as MediaRecognitionRecord['matchMethod'],
    };
    const rssCode = linkedRssMedia?.type === 'av' && linkedRssMedia.name
      ? (extractAvCode(linkedRssMedia.name) ?? linkedRssMedia.name.trim().toUpperCase())
      : null;
    const topSegment = extractLibraryTopSegment(library, rawPath);
    const targetCode = rssCode || extractAvCode(original) || (topSegment ? extractAvCode(topSegment) : null);
    if (!targetCode) {
      return { ...fields, status: 'retry' as const, message: '未能从文件名或目录名提取到明确番号' };
    }
    fields.parsedName = targetCode;

    // 1. 先核对条目在 Jellyfin 中是否已由 MetaTube 自动刮出匹配该番号的 ProviderIds，已匹配则直接确认不重复 Apply。
    const existingSummary = await this.readExistingJellyfinSummary(client, id);
    if (existingSummary && extractAvCodesFromProviderIds(existingSummary.providerIds).some(code => sameAvCode(code, targetCode))) {
      return {
        status: 'av_recognized' as const,
        parsedName: targetCode,
        parsedYear: existingSummary.year,
        selectedCandidate: {
          name: existingSummary.name || targetCode,
          year: existingSummary.year,
          providerIds: existingSummary.providerIds,
        },
        matchMethod: 'av_code' as const,
        message: 'Jellyfin 已存在匹配番号的刮削结果',
      };
    }

    // 2. 未刮削条目：以纯净番号（不带年份）查询候选，严格要求候选番号一致（即使仅 1 条候选但番号不符也拒绝）。
    await this.saveTask(task);
    const candidates = await client.candidates(library, id, targetCode, null);
    await this.saveTask(task);
    const matched = selectAvCandidateByCode(targetCode, candidates);
    if (!matched) {
      const reason = candidates.length > 0
        ? `Jellyfin 候选中无匹配番号 ${targetCode}`
        : 'Jellyfin 未返回可用的识别候选';
      return { ...fields, status: 'retry' as const, message: reason };
    }
    return {
      ...fields,
      parsedYear: matched.year,
      status: 'submit' as const,
      candidate: matched,
      matchMethod: 'av_code' as const,
    };
  }

  /** 读取单个 Jellyfin 条目现有的名称、年份与外部标识，优先走批量摘要接口，兼容仅实现 mediaProviderIds 的测试桩。 */
  private async readExistingJellyfinSummary(
    client: JellyfinClient,
    id: string,
  ): Promise<{ name: string; year: number | null; providerIds: Record<string, string> } | null> {
    try {
      if (typeof client.mediaItemsSummary === 'function') {
        return (await client.mediaItemsSummary([id])).get(id) ?? null;
      }
      if (typeof client.mediaProviderIds === 'function') {
        const providerIds = (await client.mediaProviderIds([id])).get(id);
        return providerIds ? { name: '', year: null, providerIds } : null;
      }
    } catch {
      // 读取现有标识瞬时失败时不阻断后续候选查询。
    }
    return null;
  }

  /** 按 Jellyfin 条目相对媒体库根目录的首段路径反查唯一关联的 rss_media（兼容剧集、电影与成人 AV）。 */
  private async findLinkedRssMedia(library: RecognitionLibrary, rawPath: string | null): Promise<RssMedia | null> {
    const topSegment = extractLibraryTopSegment(library, rawPath);
    if (!topSegment || typeof this.database?.getRepository !== 'function') return null;
    const repo = await this.database.getRepository(RssMedia);
    if (typeof repo?.find !== 'function') return null;
    const mediaTypes = library.mediaType === 'series' ? (['series', 'variety'] as const) : (['movie', 'av'] as const);
    const avCode = library.mediaType === 'movie' ? extractAvCode(topSegment) : null;
    const where: FindOptionsWhere<RssMedia>[] = mediaTypes.flatMap(type => [
      { type, mixedDir: topSegment },
      { type, rootDir: topSegment },
    ]);
    if (avCode) {
      where.push({ type: 'av', name: avCode });
    }
    const rows = await repo.find({ where });
    const unique = [...new Map(rows.map(row => [row.id, row])).values()];
    return unique.length === 1 ? unique[0] : null;
  }

  /** 对剧集与单部电影：使用 DeepSeek 解析关联的 RSS description 并直接回写 Jellyfin 元数据与主海报；跨年电影合集跳过兜底防串名。 */
  private async tryRssDescriptionFallback(
    library: RecognitionLibrary,
    client: JellyfinClient,
    task: RecognitionCheck,
    id: string,
    original: string,
    rssMedia: RssMedia | null,
    fields: { parsedName: string | null; parsedYear: number | null },
    existingExtra: MediaRecognitionExtra | null,
  ) {
    if (typeof this.matcher?.parseRssDescription !== 'function' || typeof client?.updateItemMetadata !== 'function') {
      return null;
    }
    if (!rssMedia?.description?.trim()) return null;
    if (library.mediaType === 'movie' && isMovieCollectionYear(rssMedia.releaseYear)) return null;
    await this.saveTask(task);
    const parsed = await this.matcher.parseRssDescription({
      sourceName: original,
      mediaType: library.mediaType,
      description: rssMedia.description,
    });
    if (!parsed) return null;
    await this.saveTask(task);
    await client.updateItemMetadata(id, parsed);

    let metadata: MediaRecognitionFallbackMetadata;
    let message: string;
    if (!parsed.posterUrl) {
      metadata = { posterUrl: null, posterStatus: 'none', posterError: null, rssMediaId: rssMedia.id };
      message = '已通过 RSS 简介写入元数据（简介未包含海报）';
    } else {
      try {
        const image = await this.fetchPoster(parsed.posterUrl);
        await client.uploadPrimaryPoster(id, image);
        metadata = { posterUrl: parsed.posterUrl, posterStatus: 'uploaded', posterError: null, rssMediaId: rssMedia.id };
        message = '已通过 RSS 简介写入元数据与海报';
      } catch (error) {
        const reason = (error instanceof Error ? error.message : '海报写入失败').slice(0, 180);
        metadata = { posterUrl: parsed.posterUrl, posterStatus: 'failed', posterError: reason, rssMediaId: rssMedia.id };
        message = ('已通过 RSS 简介写入元数据，海报写入失败：' + reason).slice(0, 255);
      }
    }
    const finalYear = parsed.productionYear ?? fields.parsedYear;
    return {
      status: 'rss_desc' as const,
      parsedName: parsed.name,
      parsedYear: finalYear,
      selectedCandidate: { name: parsed.name, year: finalYear, providerIds: {} },
      extra: mergeExtraMetadata(existingExtra, metadata),
      message,
    };
  }

  /** 在同一 Redis 操作内确认执行权、保存进度和续租或释放租约。 */
  private async saveTask(task: RecognitionCheck, progress?: RecognitionProgress) {
    if (await this.redis.evaluate(saveCheck, this.keys(task.libraryId), [task.id, JSON.stringify(task),
      progress ? JSON.stringify(progress) : '', task.status === 'checking' ? '0' : '1', leaseMs]) !== 1) {
      throw new ServiceUnavailableException('媒体库检查已失去执行权，可重新发起');
    }
  }

  /** 返回单库的执行锁、最近任务和增量游标业务键。 */
  private keys(id: string) {
    return [mediaRecognitionLibraryLock(id), 'media-recognition:task:' + id, 'media-recognition:progress:' + id];
  }

  /** 返回剧集库分集集号增量纠正的时间游标业务键。 */
  private episodeCursorKey(id: string) {
    return 'media-recognition:episode-cursor:' + id;
  }
}
