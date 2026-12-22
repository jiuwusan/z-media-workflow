import { ConflictException, Injectable, Logger, NotFoundException, OnApplicationBootstrap, OnApplicationShutdown } from '@nestjs/common';
import { In, IsNull, Not } from 'typeorm';
import type { Repository } from 'typeorm';
import { MediaRecognitionRecord } from '../model/media-recognition.entity';
import type { RecognitionLibrary } from '../model/media-recognition.model';
import type { RssDownloadSettings } from '../model/rss-download-preferences.model';
import { rssDownloadQueueLock } from '../model/rss-download-queue.model';
import type { QBittorrentQueueTorrent, RssReplacementState } from '../model/rss-download-queue.model';
import { RssMediaRecord } from '../model/rss-media-record.entity';
import { rssDownloadConfigName } from '../model/rss-media.model';
import { jellyfinSearchTerms, relativeSeriesLibraryPath } from '../util/jellyfin-media-match';
import { relatedMediaPath } from '../util/media-completion-path';
import { hasOwnContentPath, reviewSeasonCompletion, storageOverlaps, torrentStoragePaths } from '../util/rss-download-replacement';
import { ownsRssTorrent, startedRssStatuses } from '../util/rss-queue-records';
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
const replacementUnavailableReason = '整季核对暂不可用，将在下一轮重试';
const complete = /^(?:uploading|stalledUP|queuedUP|forcedUP|stoppedUP|pausedUP)$/u;
type EpisodeStatus = Extract<RssReplacementState, { kind: 'episode' }>['status'];

/** 将待核对的整季与旧分集路径按哈希排序，便于识别核对期间的任务迁移。 */
function storageSnapshot(tasks: QBittorrentQueueTorrent[]) {
  return JSON.stringify(tasks.map(task => [task.hash, task.savePath, task.contentPath, task.downloadPath]).sort());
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

  /** 启动整季核对轮询。 */
  onApplicationBootstrap(): void { this.schedule(); }

  /** 停止轮询，已写入的清理进度用于重启恢复。 */
  onApplicationShutdown(): void { this.stopped = true; clearTimeout(this.timer); }

  /** 在队列锁内核对整季和旧任务；自动下载关闭时不执行清理。 */
  async runOnce(seasonId?: string, oldId?: string): Promise<boolean> {
    if (this.stopped || !(await this.configs.get<RssDownloadSettings>(rssDownloadConfigName))?.enabled) return false;
    return await this.database.withAdvisoryLock(rssDownloadQueueLock, async () => {
      if (this.stopped || !(await this.preferences.snapshot()).settings.enabled) return false;
      const repository = await this.database.getRepository(RssMediaRecord);
      const seasons = await repository.find({
        where: { ...(seasonId ? { id: seasonId } : {}), type: 'season', torrentHash: Not(IsNull()), status: 'completed' },
        relations: { media: true },
      });
      if (!seasons.length) return true;
      let qb: QBittorrentDownloadClient | undefined;
      for (const season of seasons) {
        if (this.stopped) break;
        let states: Map<string, RssReplacementState> | undefined;
        try {
          if (!season.mediaId || !season.torrentHash) continue;
          states = await this.replacements.getMany([season.id]);
          qb ??= await this.qbittorrent.connect();
          const [task] = await qb.torrents({ hashes: season.torrentHash });
          if (!task || !ownsRssTorrent(season, task) || await repository.countBy({ torrentHash: task.hash }) !== 1) {
            await this.save(states, season, { kind: 'season', status: 'review', reason: '无法确认整季任务归属' });
            continue;
          }
          if (task.progress !== 1 || !complete.test(task.state)) {
            await this.save(states, season, { kind: 'season', status: 'waiting', reason: '等待整季任务下载完成' });
            continue;
          }
          const completion = reviewSeasonCompletion(season.torrentFiles, await qb.files(task.hash), season.source === 'manual');
          await this.save(states, season, { kind: 'season', ...completion });
          if (completion.status !== 'verified') continue;
          const episodes = await repository.findBy({ ...(oldId ? { id: oldId } : {}), mediaId: season.mediaId,
            type: 'episode', status: In(startedRssStatuses) });
          if (episodes.length) {
            for (const [id, state] of await this.replacements.getMany(episodes.map(row => row.id))) states.set(id, state);
          }
          let cleanedAny = false;
          const cleanedPaths = new Set<string>();
          for (const old of episodes) {
            if (this.stopped) break;
            const state = states.get(old.id);
            if (state?.status === 'removed' && (!state.submitted || state.seasonId !== season.id)) continue;
            const cleanedPath = await this.cleanEpisode(repository, states, qb, season, old);
            if (cleanedPath !== null) {
              cleanedAny = true;
              if (cleanedPath) cleanedPaths.add(cleanedPath);
            }
          }
          // 该剧季全部旧分集记录均已清理完毕后，再联动移除 Jellyfin 旧分集目录条目，避免残留 0 集空壳。
          if (cleanedAny && !this.stopped && await repository.countBy({ mediaId: season.mediaId, type: 'episode' }) === 0) {
            await this.cleanEpisodeJellyfinMedia(qb, season, task.contentPath, cleanedPaths);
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

  /** 立即复查指定整季或旧分集，沿用后台的完整核对与删除条件。 */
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

  /** 每次删除前重新核对当前实例的任务、文件和保存路径；成功移除记录时返回原内容路径（已提前移除时返回空串），否则返回 null。 */
  private async cleanEpisode(
    repository: Repository<RssMediaRecord>, states: Map<string, RssReplacementState>, qb: QBittorrentDownloadClient,
    season: RssMediaRecord, old: RssMediaRecord,
  ): Promise<string | null> {
    const mark = (status: EpisodeStatus, reason: string, submitted?: boolean) =>
      this.save(states, old, { kind: 'episode', seasonId: season.id, status, reason, submitted }, season);
    const previousState = states.get(old.id);
    const previous = previousState?.kind === 'episode' ? previousState : null;
    try {
      if (season.media?.releaseYear == null) { await mark('retained', '发行年份不明确，保留旧任务'); return null; }
      if (!old.torrentHash || await repository.countBy({ torrentHash: old.torrentHash }) !== 1) {
        await mark('retained', '旧任务哈希为空或与多个下载记录关联');
        return null;
      }
      const library = await qb.torrents();
      const target = library.find(task => task.hash === old.torrentHash);
      const whole = library.find(task => task.hash === season.torrentHash);
      if (!target) {
        if (previous?.seasonId === season.id && ['deleting', 'removed', 'failed'].includes(previous.status)) {
          if (!previous.submitted) { await mark('removed', '任务已移除，文件删除结果未能确认'); return null; }
          await mark('removed', 'qBittorrent 已受理删除且任务已移除', true);
          await this.deleteEpisodeRecord(repository, old, old.torrentHash);
          return '';
        }
        await mark('retained', 'qBittorrent 已找不到旧任务，无法核对文件');
        return null;
      }
      if (!whole || target.hash === whole.hash || !ownsRssTorrent(season, whole) || !ownsRssTorrent(old, target)) {
        await mark('retained', '无法确认整季或旧任务归属');
        return null;
      }
      if (whole.progress !== 1 || !complete.test(whole.state)) { await mark('waiting', '整季当前尚未完成'); return null; }
      if (target.progress !== 1 || !complete.test(target.state)) { await mark('waiting', '旧任务未完成或正在校验，保留文件'); return null; }
      if (!hasOwnContentPath(target.contentPath, target.savePath)) {
        await mark('retained', '保存路径重叠或无法确认文件独占，保留旧任务');
        return null;
      }
      const [seasonFiles, oldFiles] = await Promise.all([qb.files(whole.hash), qb.files(target.hash)]);
      if (reviewSeasonCompletion(season.torrentFiles, seasonFiles, season.source === 'manual').status !== 'verified') {
        await mark('waiting', '整季文件选择或完成状态已变化');
        return null;
      }
      if (oldFiles.some(file => file.priority > 0 && file.progress !== 1)) {
        await mark('waiting', '旧任务的选中文件尚未完成，保留文件');
        return null;
      }
      const oldPaths = torrentStoragePaths(target.savePath, oldFiles);
      // 分集与全集通常保存在不同分类目录，同剧多分集共用剧集子目录属常态；仅核对旧任务自身路径合法且不与新全集重叠。
      if (!oldPaths?.every(path => storageOverlaps(target.contentPath, path)) || storageOverlaps(target.contentPath, whole.contentPath)) {
        await mark('retained', '文件路径重叠或无法确认文件独占，保留旧任务');
        return null;
      }
      if (this.stopped || !(await this.preferences.snapshot()).settings.enabled) return null;
      const fresh = await qb.torrents();
      const pair = (tasks: QBittorrentQueueTorrent[]) => tasks.filter(task => task.hash === target.hash || task.hash === whole.hash);
      const stillComplete = (record: RssMediaRecord) => fresh.some(task =>
        task.progress === 1 && complete.test(task.state) && ownsRssTorrent(record, task));
      if (storageSnapshot(pair(fresh)) !== storageSnapshot([target, whole]) || !stillComplete(old) || !stillComplete(season)) {
        await mark('waiting', '核对期间任务或路径发生变化，等待重新检查');
        return null;
      }
      if (previous?.seasonId === season.id && previous.status === 'deleting' && previous.submitted
          && Date.now() - Date.parse(previous.updatedAt) >= pollDelay) {
        await this.reportCleanup(season, old, 'qBittorrent 已受理删除，复查仍未确认旧任务移除');
      }
      await mark('deleting', '已核对旧任务，正在等待 qBittorrent 确认删除');
      await qb.deleteTorrentWithFiles(target.hash);
      await mark('deleting', 'qBittorrent 已受理删除请求，等待结果', true);
      if (!(await qb.torrents({ hashes: target.hash })).length) {
        await mark('removed', 'qBittorrent 已受理删除且任务已移除', true);
        await this.deleteEpisodeRecord(repository, old, target.hash);
        return target.contentPath ?? '';
      }
      return null;
    } catch {
      const state = states.get(old.id);
      const current = state?.kind === 'episode' ? state : null;
      if (current?.status === 'removed' && current.submitted) {
        this.logger.warn('旧分集记录清理暂不可用，将在下一轮重试');
        await this.reportCleanup(season, old, 'qBittorrent 已移除旧任务，但下载记录清理未完成');
      } else if (current?.status === 'deleting' || current?.status === 'failed') {
        const reason = '无法确认清理结果，下一轮将重新核对任务';
        await mark('failed', reason, current.submitted);
        if (previous?.seasonId === season.id && previous.status === 'failed') await this.reportCleanup(season, old, reason);
      } else {
        await mark('waiting', '清理检查暂不可用，保留旧任务');
      }
      return null;
    }
  }

  /** 清理旧分集在 Jellyfin 中残留的剧集目录条目（仅限严格位于分集目录且不与新全集或现存任务重叠的路径）。 */
  private async cleanEpisodeJellyfinMedia(
    qb: QBittorrentDownloadClient,
    season: RssMediaRecord,
    seasonContentPath: string | undefined,
    cleanedPaths: Set<string>,
  ): Promise<void> {
    if (!this.jellyfin || !seasonContentPath) return;
    const mixedDir = season.media?.mixedDir?.trim().replaceAll('\\', '/').replace(/^\/+|\/+$/gu, '') || null;
    if (!mixedDir && !cleanedPaths.size) return;

    let client: JellyfinClient;
    try {
      client = await this.jellyfin.connect();
    } catch (error) {
      const text = error instanceof Error ? error.message : '';
      if (!text.includes('请先配置 Jellyfin')) this.logger.warn('整季替换清理 Jellyfin 旧分集目录时无法连接 Jellyfin');
      return;
    }

    let libraries: RecognitionLibrary[];
    let remainingTorrents: QBittorrentQueueTorrent[];
    try {
      [libraries, remainingTorrents] = await Promise.all([client.libraries(), qb.torrents()]);
    } catch {
      this.logger.warn('整季替换读取 Jellyfin 媒体库或 qBittorrent 任务失败，跳过旧分集空壳清理');
      return;
    }

    const selectMatches = (items: JellyfinSeriesSummary[]) => {
      const matches: Array<{ id: string; path: string; library: RecognitionLibrary }> = [];
      const seen = new Set<string>();
      for (const item of items) {
        if (!item.path || seen.has(item.id)) continue;
        const located = relativeSeriesLibraryPath(libraries, item.path);
        if (!located) continue;
        // 严禁误删当前全集目录或仍被其他 qBittorrent 任务占用的目录。
        if (storageOverlaps(item.path, seasonContentPath)) continue;
        if (remainingTorrents.some(torrent => torrent.contentPath && storageOverlaps(item.path!, torrent.contentPath))) continue;
        const relative = located.relativePath.replace(/^\/+|\/+$/gu, '');
        const matchedMixed = Boolean(mixedDir && relative === mixedDir);
        const matchedCleaned = [...cleanedPaths].some(cleanedPath => relatedMediaPath(cleanedPath, item.path!));
        if (!matchedMixed && !matchedCleaned) continue;
        seen.add(item.id);
        matches.push({ id: item.id, path: item.path, library: located.library });
      }
      return matches;
    };

    let matches: Array<{ id: string; path: string; library: RecognitionLibrary }> = [];
    for (const term of jellyfinSearchTerms(season.media?.name ?? null, season.media?.nameZh ?? null)) {
      try {
        matches = selectMatches(await client.searchSeries(term));
        if (matches.length) break;
      } catch {
        this.logger.warn('整季替换搜索 Jellyfin 旧分集条目失败');
        return;
      }
    }

    // 搜索因译名或简繁差异未命中时，兜底读取全部剧集库按旧分集目录路径精确核对。
    if (!matches.length) {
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
        this.logger.warn('整季替换读取 Jellyfin 剧集列表失败');
        return;
      }
      matches = selectMatches(allSeries);
    }

    const refreshLibraries = new Set<string>();
    for (const match of matches) {
      try {
        await client.deleteItem(match.id);
        await this.markRecognitionRemoved(match.id);
      } catch {
        this.logger.warn('整季替换删除 Jellyfin 旧分集条目失败');
        refreshLibraries.add(match.library.id);
      }
    }
    for (const libraryId of refreshLibraries) {
      await client.refreshLibrary(libraryId).catch(() => undefined);
    }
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

  /** 远端删除确认后再删除数据库记录，失败时保留 Redis 状态以便重试。 */
  private async deleteEpisodeRecord(repository: Repository<RssMediaRecord>, old: RssMediaRecord, torrentHash: string): Promise<void> {
    await repository.delete({ id: old.id, type: 'episode', status: In(startedRssStatuses), torrentHash });
    await this.replacements.delete(old.id);
  }

  /** 保存实际发生变化的核对状态。 */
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

  /** 一轮结束后再调度，避免同进程内重叠核对。 */
  private schedule(): void {
    if (this.stopped) return;
    this.timer = setTimeout(async () => {
      try { await this.runOnce(); } catch { this.logger.warn('RSS 整季替换暂不可用，将稍后重试'); }
      finally { this.schedule(); }
    }, pollDelay).unref();
  }
}
