import { ConflictException, Injectable, Logger, NotFoundException, OnApplicationBootstrap, OnApplicationShutdown } from '@nestjs/common';
import { In } from 'typeorm';
import type { Repository } from 'typeorm';
import { MediaRecognitionRecord } from '../model/media-recognition.entity';
import type { RecognitionLibrary } from '../model/media-recognition.model';
import type { RssDownloadSettings } from '../model/rss-download-preferences.model';
import { rssDownloadQueueLock } from '../model/rss-download-queue.model';
import type { QBittorrentQueueTorrent, RssReplacementState } from '../model/rss-download-queue.model';
import { RssMediaRecord } from '../model/rss-media-record.entity';
import { RssMedia } from '../model/rss-media.entity';
import { rssDownloadConfigName } from '../model/rss-media.model';
import { jellyfinSearchTerms, relativeSeriesLibraryPath } from '../util/jellyfin-media-match';
import { relatedMediaPath } from '../util/media-completion-path';
import { storageOverlaps } from '../util/rss-download-replacement';
import { startedRssStatuses } from '../util/rss-queue-records';
import { DatabaseService } from './database.service';
import { JellyfinService } from './jellyfin.service';
import type { JellyfinClient, JellyfinSeriesSummary } from './jellyfin.service';
import { QBittorrentDownloadService } from './qbittorrent-download.service';
import type { QBittorrentDownloadClient } from './qbittorrent-download.service';
import { RssDownloadPreferencesService } from './rss-download-preferences.service';
import { RssReplacementCacheService } from './rss-replacement-cache.service';
import { SystemConfigService } from './system-config.service';
import { WorkflowNotificationService } from './workflow-notification.service';

const pollDelay = 60000;
const replacementUnavailableReason = '整季替换清理暂不可用，将在下一轮重试';
type EpisodeStatus = Extract<RssReplacementState, { kind: 'episode' }>['status'];

/** 规范化相对目录名，去掉多余首尾斜杠并统一为正斜杠。 */
function normalizeRelativeDir(value: string | null | undefined): string | null {
  const normalized = value?.trim().replaceAll('\\', '/').replace(/^\/+|\/+$/gu, '') ?? '';
  return normalized || null;
}

@Injectable()
export class RssDownloadReplacementService implements OnApplicationBootstrap, OnApplicationShutdown {
  private readonly logger = new Logger(RssDownloadReplacementService.name);
  private timer?: NodeJS.Timeout;
  private stopped = false;

  /** 注入同一套队列配置、数据库、qBittorrent、告警与 Jellyfin 客户端。 */
  constructor(
    private readonly database: DatabaseService,
    private readonly configs: SystemConfigService,
    private readonly preferences: RssDownloadPreferencesService,
    private readonly qbittorrent: QBittorrentDownloadService,
    private readonly replacements: RssReplacementCacheService,
    private readonly alerts?: WorkflowNotificationService,
    private readonly jellyfin?: JellyfinService,
  ) {}

  /** 启动整季替换兜底轮询，补清失败或历史残留的旧分集与 Jellyfin mixed_dir。 */
  onApplicationBootstrap(): void { this.schedule(); }

  /** 停止轮询。 */
  onApplicationShutdown(): void { this.stopped = true; clearTimeout(this.timer); }

  /** 在队列锁内清理已完成全季对应的旧分集种子、下载记录及 Jellyfin mixed_dir；自动下载关闭时不执行清理。 */
  async runOnce(seasonId?: string, oldId?: string): Promise<boolean> {
    if (this.stopped || !(await this.configs.get<RssDownloadSettings>(rssDownloadConfigName))?.enabled) return false;
    return await this.database.withAdvisoryLock(rssDownloadQueueLock, async () => {
      if (this.stopped || !(await this.preferences.snapshot()).settings.enabled) return false;
      const repository = await this.database.getRepository(RssMediaRecord);
      const seasons = await repository.find({
        where: { ...(seasonId ? { id: seasonId } : {}), type: 'season', status: 'completed' },
        relations: { media: true },
      });
      if (!seasons.length) return true;
      let qb: QBittorrentDownloadClient | undefined;
      let torrents: QBittorrentQueueTorrent[] | undefined;
      for (const season of seasons) {
        if (this.stopped) break;
        if (!season.mediaId) continue;
        let states: Map<string, RssReplacementState> | undefined;
        try {
          const rawMixedDir = season.media?.mixedDir ?? null;
          const normalizedMixedDir = normalizeRelativeDir(rawMixedDir);
          const episodes = await repository.findBy({
            ...(oldId ? { id: oldId } : {}),
            mediaId: season.mediaId,
            type: 'episode',
            status: In(startedRssStatuses),
          });
          // 稳态快速跳过：无旧分集记录且 mixed_dir 已清空时，不再请求 qBittorrent 或 Jellyfin。
          if (!episodes.length && !normalizedMixedDir) continue;

          states = await this.replacements.getMany([season.id, ...episodes.map(row => row.id)]);
          qb ??= await this.qbittorrent.connect();
          torrents ??= await qb.torrents();
          const whole = season.torrentHash ? torrents.find(task => task.hash === season.torrentHash) : undefined;
          const seasonContentPath = whole?.contentPath;
          const seasonRootDir = normalizeRelativeDir(season.media?.rootDir);

          await this.save(states, season, { kind: 'season', status: 'verified', reason: '整季已完成，执行旧分集清理' });

          let cleanedAny = false;
          const cleanedPaths = new Set<string>();
          for (const old of episodes) {
            if (this.stopped) break;
            const cleanedPath = await this.cleanEpisode(repository, states, qb, torrents, season, seasonContentPath, old);
            if (cleanedPath !== null) {
              cleanedAny = true;
              if (cleanedPath) cleanedPaths.add(cleanedPath);
            }
          }

          // 当该剧季已无剩余旧分集记录，且本轮刚清理过分集或仍有未清空的 mixed_dir 时，联动清理 Jellyfin 旧分集目录并在确认无残留后置空 mixed_dir。
          if (!this.stopped && (cleanedAny || normalizedMixedDir) && await repository.countBy({ mediaId: season.mediaId, type: 'episode' }) === 0) {
            const jellyfinCleaned = await this.cleanEpisodeJellyfinMedia(qb, season, seasonContentPath, seasonRootDir, cleanedPaths);
            if (jellyfinCleaned && rawMixedDir !== null) {
              const mediaRepo = await this.database.getRepository(RssMedia);
              await mediaRepo.update({ id: season.mediaId, mixedDir: rawMixedDir }, { mixedDir: null });
              if (season.media) season.media.mixedDir = null;
            }
          }
        } catch {
          this.logger.warn(replacementUnavailableReason);
          if (states && this.alerts) {
            await this.save(states, season, { kind: 'season', status: 'waiting', reason: replacementUnavailableReason }).catch(() => undefined);
          }
        }
      }
      return true;
    }) ?? false;
  }

  /** 立即复查指定整季或旧分集，重新触发旧分集与 Jellyfin mixed_dir 清理。 */
  async recheck(id: string) {
    const repository = await this.database.getRepository(RssMediaRecord);
    const record = await repository.findOneBy({ id });
    if (!record) throw new NotFoundException('RSS 下载记录不存在');
    const state = await this.replacements.get(id);
    const isSeason = record.type === 'season';
    const seasonId = isSeason ? record.id : state?.kind === 'episode' ? state.seasonId : undefined;
    if (!startedRssStatuses.includes(record.status) || !seasonId || state?.status === 'removed') {
      throw new ConflictException('当前记录没有需要复查的整季替换');
    }
    if (!await this.runOnce(seasonId, isSeason ? undefined : record.id)) {
      throw new ConflictException('自动下载已关闭或队列正在处理，请稍后重试');
    }
    return { id, replacement: await this.replacements.get(id) ?? null };
  }

  /** 仅保留防误删新全集的最小底线（非同哈希、非共享哈希、路径不重叠），直接删除旧分集种子及下载记录。 */
  private async cleanEpisode(
    repository: Repository<RssMediaRecord>,
    states: Map<string, RssReplacementState>,
    qb: QBittorrentDownloadClient,
    torrents: QBittorrentQueueTorrent[],
    season: RssMediaRecord,
    seasonContentPath: string | undefined,
    old: RssMediaRecord,
  ): Promise<string | null> {
    const mark = (status: EpisodeStatus, reason: string, submitted?: boolean) =>
      this.save(states, old, { kind: 'episode', seasonId: season.id, status, reason, submitted }, season);
    try {
      if (old.torrentHash && season.torrentHash && old.torrentHash === season.torrentHash) {
        await mark('retained', '与新全集为同一种子，保留旧任务');
        return null;
      }
      if (old.torrentHash && await repository.countBy({ torrentHash: old.torrentHash }) !== 1) {
        await mark('retained', '旧任务哈希与多个下载记录关联，保留旧任务');
        return null;
      }

      let cleanedPath = '';
      if (old.torrentHash) {
        const targetIndex = torrents.findIndex(task => task.hash === old.torrentHash);
        const target = targetIndex >= 0 ? torrents[targetIndex] : undefined;
        if (target) {
          // 严禁误删与新全集路径重叠的种子及文件。
          if (target.contentPath && seasonContentPath && storageOverlaps(target.contentPath, seasonContentPath)) {
            await mark('retained', '与新全集文件路径重叠，保留旧任务');
            return null;
          }
          await mark('deleting', '正在删除旧分集种子与文件');
          await qb.deleteTorrentWithFiles(target.hash);
          cleanedPath = target.contentPath ?? '';
          torrents.splice(targetIndex, 1);
        }
      }

      await this.deleteEpisodeRecord(repository, old);
      return cleanedPath;
    } catch {
      const reason = '旧分集清理失败，将在下一轮重试';
      await mark('failed', reason);
      return null;
    }
  }

  /** 清理旧分集在 Jellyfin 中残留的 mixed_dir 条目；确认无残留且未被其他任务占用时返回 true 以便置空 rss_media.mixed_dir。 */
  private async cleanEpisodeJellyfinMedia(
    qb: QBittorrentDownloadClient,
    season: RssMediaRecord,
    seasonContentPath: string | undefined,
    seasonRootDir: string | null,
    cleanedPaths: Set<string>,
  ): Promise<boolean> {
    const mixedDir = normalizeRelativeDir(season.media?.mixedDir);
    if (!mixedDir && !cleanedPaths.size) return true;
    if (!this.jellyfin) return false;

    let client: JellyfinClient;
    try {
      client = await this.jellyfin.connect();
    } catch (error) {
      const text = error instanceof Error ? error.message : '';
      if (!text.includes('请先配置 Jellyfin')) this.logger.warn('整季替换清理 Jellyfin 旧分集目录时无法连接 Jellyfin');
      return false;
    }

    let libraries: RecognitionLibrary[];
    let remainingTorrents: QBittorrentQueueTorrent[];
    try {
      [libraries, remainingTorrents] = await Promise.all([client.libraries(), qb.torrents()]);
    } catch {
      this.logger.warn('整季替换读取 Jellyfin 媒体库或 qBittorrent 任务失败，等待下一轮重试');
      return false;
    }

    let blockedByOverlap = false;
    const selectMatches = (items: JellyfinSeriesSummary[]) => {
      const matches: Array<{ id: string; path: string; library: RecognitionLibrary }> = [];
      const seen = new Set<string>();
      for (const item of items) {
        if (!item.path || seen.has(item.id)) continue;
        const located = relativeSeriesLibraryPath(libraries, item.path);
        if (!located) continue;
        const relative = located.relativePath.replace(/^\/+|\/+$/gu, '');
        const matchedMixed = Boolean(mixedDir && relative === mixedDir);
        const matchedCleaned = [...cleanedPaths].some(cleanedPath => relatedMediaPath(cleanedPath, item.path!));
        if (!matchedMixed && !matchedCleaned) continue;
        // 严禁误删新全集目录或仍被现存 qBittorrent 种子占用的目录；被占用时不置空 mixed_dir 以便后续补清。
        if (seasonRootDir && relative === seasonRootDir) { blockedByOverlap = true; continue; }
        if (seasonContentPath && storageOverlaps(item.path, seasonContentPath)) { blockedByOverlap = true; continue; }
        if (remainingTorrents.some(torrent => torrent.contentPath && storageOverlaps(item.path!, torrent.contentPath))) {
          blockedByOverlap = true;
          continue;
        }
        seen.add(item.id);
        matches.push({ id: item.id, path: item.path, library: located.library });
      }
      return matches;
    };

    let matches: Array<{ id: string; path: string; library: RecognitionLibrary }> = [];
    for (const term of jellyfinSearchTerms(season.media?.name ?? null, season.media?.nameZh ?? null)) {
      try {
        matches = selectMatches(await client.searchSeries(term));
        if (matches.length || blockedByOverlap) break;
      } catch {
        this.logger.warn('整季替换搜索 Jellyfin 旧分集条目失败，等待下一轮重试');
        return false;
      }
    }

    // 搜索因译名或简繁差异未命中时，兜底读取全部剧集库按旧分集目录路径精确核对。
    if (!matches.length && !blockedByOverlap) {
      const allSeries: JellyfinSeriesSummary[] = [];
      const seenIds = new Set<string>();
      try {
        for (const library of libraries.filter(entry => entry.mediaType === 'series')) {
          for (const item of await client.listSeries(library.id)) {
            if (seenIds.has(item.id)) continue;
            seenIds.add(item.id);
            allSeries.push(item);
          }
        }
      } catch {
        this.logger.warn('整季替换读取 Jellyfin 剧集列表失败，等待下一轮重试');
        return false;
      }
      matches = selectMatches(allSeries);
    }

    let allDeleted = !blockedByOverlap;
    const refreshLibraries = new Set<string>();
    for (const match of matches) {
      try {
        await client.deleteItem(match.id);
        await this.markRecognitionRemoved(match.id);
      } catch {
        allDeleted = false;
        this.logger.warn('整季替换删除 Jellyfin 旧分集条目失败，将在下一轮重试');
        refreshLibraries.add(match.library.id);
      }
    }
    for (const libraryId of refreshLibraries) {
      await client.refreshLibrary(libraryId).catch(() => undefined);
    }
    return allDeleted;
  }

  /** 将已随整季替换移除的旧分集识别记录同步标记为 removed，失败不影响主流程。 */
  private async markRecognitionRemoved(jellyfinItemId: string): Promise<void> {
    try {
      const repository = await this.database.getRepository(MediaRecognitionRecord);
      await repository.update({ jellyfinItemId }, { status: 'removed', message: '整季替换已清理旧分集并从 Jellyfin 删除' });
    } catch {
      // 识别记录同步失败不影响整季替换结果。
    }
  }

  /** 删除旧分集数据库记录并清理对应 Redis 替换缓存。 */
  private async deleteEpisodeRecord(repository: Repository<RssMediaRecord>, old: RssMediaRecord): Promise<void> {
    await repository.delete({ id: old.id, type: 'episode' });
    await this.replacements.delete(old.id);
  }

  /** 保存实际发生变化的替换状态，并在命中异常条件时发送通知。 */
  private async save(
    states: Map<string, RssReplacementState>, record: RssMediaRecord,
    state: Omit<Extract<RssReplacementState, { kind: 'season' }>, 'updatedAt'> | Omit<Extract<RssReplacementState, { kind: 'episode' }>, 'updatedAt'>,
    season = record,
  ) {
    const previous = states.get(record.id);
    const unchanged = previous && Object.entries(state).every(([key, value]) => Reflect.get(previous, key) === value);
    if (!unchanged) {
      const replacementState = { ...state, updatedAt: new Date().toISOString() };
      await this.replacements.save(record.id, replacementState);
      states.set(record.id, replacementState);
    }
    const persisted = unchanged && Date.now() - Date.parse(previous.updatedAt) >= pollDelay;
    const review = state.kind === 'season' ? state.status === 'review' || state.reason === replacementUnavailableReason && persisted
      : state.status === 'retained' || state.status === 'removed' && !state.submitted
        || (state.status === 'failed' || state.status === 'deleting') && persisted;
    if (review) await this.reportCleanup(season, record, state.reason);
  }

  /** 同一剧季的旧任务异常进入同一组，保留每条任务的集号和原因。 */
  private async reportCleanup(season: RssMediaRecord, record: RssMediaRecord, reason: string) {
    const title = season.media?.nameZh || season.media?.name || season.title || season.id;
    const episode = record.type === 'episode' && record.episodes ? `（第 ${record.episodes} 集）` : '';
    await this.alerts?.report({ kind: 'replacement', id: record.id, group: season.id, subject: title + episode, reason });
  }

  /** 一轮结束后再调度，避免同进程内重叠执行。 */
  private schedule(): void {
    if (this.stopped) return;
    this.timer = setTimeout(async () => {
      try { await this.runOnce(); } catch { this.logger.warn('RSS 整季替换暂不可用，将稍后重试'); }
      finally { this.schedule(); }
    }, pollDelay).unref();
  }
}
