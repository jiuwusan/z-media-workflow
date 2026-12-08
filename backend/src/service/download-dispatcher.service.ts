import { Injectable } from '@nestjs/common';
import type { DownloadJob, DownloadState } from '../model/download-rules';
import { DownloadRulesRepository } from '../persistence/download-rules.repository';
import { categoryRoots, digest, externalCoverage, normalizedRemotePath, selectEpisodes, within, workKey } from '../util/download-series';
import { DownloadIntegrationsService, TorrentAddRejected, type DownloadTorrent } from './download-integrations.service';
import { availableEpisodes } from './download-planner.service';

export const ADD_SPACING_MS = 5000;
const SERVICE_BACKOFF = 20_000;
const RECHECK_GAP = 5000;
const SUBMISSION_CHECK_WINDOW = 120_000;
const METADATA_READBACKS = 3;
const STOPPED = new Set(['stoppedDL', 'stoppedUP', 'pausedDL', 'pausedUP']);
const INVALID = new Set(['error', 'missingFiles', 'unknown']);
const tag = (job: DownloadJob) => 'zmw-rss-' + job.id;
const fileSignature = (files: { index: number; name: string }[]) =>
  digest(files.map(({ index, name }) => [index, name]).sort((a, b) => Number(a[0]) - Number(b[0])));

@Injectable()
export class DownloadDispatcherService {
  constructor(
    private readonly store: DownloadRulesRepository,
    private readonly integrations: DownloadIntegrationsService,
  ) {}

  async tick(): Promise<void> {
    await this.store.exclusive('dispatch', async () => {
      const state = await this.store.read();
      const now = Date.now();
      const due = state.jobs.filter((job) => (job.notBefore ?? 0) <= now);
      const checkingCleanup = due.find((job) => job.pack && job.state === 'completed' && job.cleanupRequested &&
        !job.cleanupComplete && (job.cleanupRequestedByCallback || state.checkCompleted));
      if (checkingCleanup) {
        await this.pinned(checkingCleanup, (instance) => this.cleanup(checkingCleanup, state, instance));
        return;
      }

      const waiting = due.find((job) => job.state === 'queued' && (!job.sourceHost || !state.pausedSources[job.sourceHost]));
      if (waiting && state.nextAddAt <= await this.store.clock()) {
        await this.pinned(waiting, (instance) => this.dispatch(waiting, state, instance));
        return;
      }

      const pending = due.find((job) => ['submitting', 'reconciling', 'selecting', 'starting', 'active'].includes(job.state));
      if (pending) {
        await this.pinned(pending, (instance) => this.reconcile(pending, state, instance));
      }
    });
  }

  private async pinned(job: DownloadJob, work: (instance: string) => Promise<void>): Promise<void> {
    try {
      await this.integrations.withQbittorrentConnection(async (instance) => {
        if (job.instance && job.instance !== instance) {
          await this.update(job.id, { notBefore: Date.now() + SERVICE_BACKOFF,
            reason: 'qBittorrent 地址已变更，暂停核对原实例任务' });
          return;
        }
        await work(instance);
      });
    } catch {
      if (['submitting', 'reconciling', 'selecting', 'starting'].includes(job.state)) {
        await this.deferReadback(job, '暂时无法确认 qBittorrent 的任务状态', job.hash);
      } else {
        await this.update(job.id, { notBefore: Date.now() + SERVICE_BACKOFF, reason: '暂时无法核对 qBittorrent，稍后重试' });
      }
    }
  }

  private async dispatch(job: DownloadJob, state: DownloadState, instance: string): Promise<void> {
    const savedRule = state.rules.find((rule) => rule.id === job.ruleId && rule.enabled);
    if (!savedRule) {
      await this.update(job.id, { state: 'cancelled', reason: '规则已停用或删除' });
      return;
    }
    if (!job.torrentUrl || !job.identity) {
      await this.update(job.id, { state: 'review', reason: '缺少下载地址或作品信息' });
      return;
    }
    const owned = await this.integrations.findTorrent({ tag: tag(job) });
    if (owned) {
      await this.update(job.id, { instance, hash: owned.hash, state: 'selecting', notBefore: Date.now() });
      return;
    }
    if (job.sourceHash) {
      const existing = await this.integrations.findTorrent({ hash: job.sourceHash });
      if (existing) {
        await this.recordExternal(job, existing, instance);
        return;
      }
    }

    const roots = categoryRoots(await this.integrations.categories(), job.episodeCategory, savedRule.seasonCategory);
    if (!roots || roots.episodeRoot !== job.episodeRoot || roots.seasonRoot !== job.seasonRoot) {
      await this.fail(job, '分类或保存目录已变更，规则需重新保存');
      return;
    }

    const began = Date.now();
    const leaseTime = await this.store.clock();
    const reserved = await this.store.change((latest) => {
      const current = latest.jobs.find(({ id }) => id === job.id);
      const rule = latest.rules.find(({ id }) => id === job.ruleId);
      if (!current || current.state !== 'queued' || !rule?.enabled || latest.nextAddAt > leaseTime ||
          (current.sourceHost && latest.pausedSources[current.sourceHost]) ||
          rule.episodeCategory !== job.episodeCategory || rule.seasonCategory !== savedRule.seasonCategory) return false;
      const missing = availableEpisodes(current, latest.jobs);
      if (!missing) {
        Object.assign(current, { state: 'cancelled', updatedAt: began, reason: '分集已有其他下载安排' });
        return false;
      }
      // Leave a conservative cooldown in storage before the network request so a crash cannot bypass it.
      latest.nextAddAt = leaseTime + 20_000;
      Object.assign(current, { instance, episodes: missing, state: 'submitting', submittedAt: began,
        submissionRecheckAt: undefined, readbacks: 0,
        updatedAt: began, notBefore: began + ADD_SPACING_MS });
      return true;
    });
    if (!reserved) return;

    let rejection: TorrentAddRejected | undefined;
    try {
      await this.integrations.addStopped({ url: job.torrentUrl, category: job.category, tag: tag(job) });
    } catch (error) {
      if (error instanceof TorrentAddRejected) rejection = error;
    } finally {
      const finished = Date.now();
      const finishedOnDatabase = await this.store.clock();
      await this.store.change((latest) => {
        latest.nextAddAt = finishedOnDatabase + ADD_SPACING_MS;
        const current = latest.jobs.find(({ id }) => id === job.id);
        if (!current) return;
        const paused = current.sourceHost && rejection?.upstreamStatus &&
          [401, 403, 429].includes(rejection.upstreamStatus);
        if (paused && current.sourceHost) latest.pausedSources[current.sourceHost] = true;
        Object.assign(current, {
          state: paused ? 'queued' : rejection ? 'failed' : 'reconciling',
          reason: paused ? '来源因权限或限流暂停，等待管理员恢复'
            : rejection ? 'qBittorrent 明确拒绝了添加请求' : '提交结果待核对',
          updatedAt: finished,
          notBefore: finished + (rejection ? 1000 : RECHECK_GAP),
        });
        if (rejection && !paused) this.rescan(latest);
      });
    }
  }

  private async reconcile(job: DownloadJob, state: DownloadState, instance: string): Promise<void> {
    if (job.external) {
      await this.checkExternal(job);
      return;
    }
    const torrent = await this.integrations.findTorrent({ tag: tag(job) });
    if (!torrent) {
      if (job.state === 'active') {
        await this.fail(job, '任务已从 qBittorrent 移除');
      } else {
        await this.deferReadback(job, '提交结果待核对');
      }
      return;
    }

    if (!this.safeTorrent(job, torrent)) {
      await this.update(job.id, { hash: torrent.hash, state: 'review', reason: '下载任务的分类、目录或归属无法确认' });
      return;
    }
    if (INVALID.has(torrent.state)) {
      await this.update(job.id, { hash: torrent.hash, state: 'review', reason: 'qBittorrent 任务异常，请核对后处理' });
      return;
    }

    if (job.state === 'active') {
      await this.completeIfReady(job, torrent, state);
      return;
    }
    if (!STOPPED.has(torrent.state) && job.state !== 'starting') {
      await this.deferReadback(job, '等待元数据与停止状态', torrent.hash);
      return;
    }
    if (!state.rules.some((rule) => rule.id === job.ruleId && rule.enabled)) {
      await this.update(job.id, { hash: torrent.hash, state: 'review', reason: '规则停用，任务保留在停止状态' });
      return;
    }
    await this.selectAndStart(job, torrent, instance);
  }

  private async selectAndStart(job: DownloadJob, torrent: DownloadTorrent, instance: string): Promise<void> {
    const files = await this.integrations.files(torrent.hash);
    if (!files.length) {
      await this.deferReadback(job, '等待文件清单', torrent.hash);
      return;
    }
    const selected = selectEpisodes(job, files);
    if (!selected || (job.fileIndexes && selected.indexes.some((index) => !job.fileIndexes?.includes(index)))) {
      await this.update(job.id, { hash: torrent.hash, state: 'review', reviewKind: 'identity', reason: '文件清单与预期季号或集数不匹配' });
      return;
    }

    const select = new Set(selected.indexes);
    if (job.state !== 'starting') {
      const disabled = files.filter((file) => !select.has(file.index) && file.priority > 0).map((file) => file.index);
      const enabled = files.filter((file) => select.has(file.index) && file.priority === 0).map((file) => file.index);
      if (disabled.length) await this.integrations.setFilePriority(torrent.hash, disabled, 0);
      if (enabled.length) await this.integrations.setFilePriority(torrent.hash, enabled, 1);
    }
    const confirmed = await this.integrations.files(torrent.hash);
    if (confirmed.length !== files.length || confirmed.some((file) =>
      !files.some(({ index, name }) => file.index === index && file.name === name) ||
      (file.priority > 0) !== select.has(file.index))) {
      await this.update(job.id, { hash: torrent.hash, state: 'review', reason: '选集未校验通过，未启动下载' });
      return;
    }
    const latestTorrent = await this.integrations.findTorrent({ tag: tag(job), hash: torrent.hash });
    if (!latestTorrent || INVALID.has(latestTorrent.state) || !this.safeTorrent(job, latestTorrent) ||
        (job.state !== 'starting' && !STOPPED.has(latestTorrent.state))) {
      await this.update(job.id, { hash: torrent.hash, state: 'review', reason: '启动前任务的归属或状态已变化' });
      return;
    }
    const contentPath = this.contentPath(job, latestTorrent);
    const start = await this.store.change((latest) => {
      const current = latest.jobs.find(({ id }) => id === job.id);
      if (!current || !latest.rules.some((rule) => rule.id === job.ruleId && rule.enabled)) return false;
      Object.assign(current, { instance, hash: torrent.hash, contentPath, episodes: selected.episodes, fileIndexes: selected.indexes,
        fileSignature: fileSignature(confirmed),
        state: 'starting', reason: undefined, updatedAt: Date.now() });
      return true;
    });
    if (!start) return;
    if (STOPPED.has(latestTorrent.state)) await this.integrations.start(torrent.hash);
    await this.update(job.id, { state: 'active', notBefore: Date.now() + SERVICE_BACKOFF });
  }

  private async deferReadback(job: DownloadJob, reason: string, hash?: string): Promise<void> {
    await this.store.change((state) => {
      const current = state.jobs.find(({ id }) => id === job.id);
      if (!current) return;
      const now = Date.now();
      const knownHash = hash ?? current.hash;
      const reviewKind = knownHash ? 'metadata' : 'submission';
      const readbacks = current.reviewKind === reviewKind ? (current.readbacks ?? 0) + 1 : 1;
      const deadline = (current.submissionRecheckAt ?? current.submittedAt ?? current.updatedAt) + SUBMISSION_CHECK_WINDOW;
      const needsReview = knownHash ? readbacks >= METADATA_READBACKS : now >= deadline;
      Object.assign(current, {
        ...(hash ? { hash } : {}), readbacks, state: needsReview ? 'review' : current.state,
        reviewKind,
        notBefore: knownHash || needsReview ? now + RECHECK_GAP : Math.min(now + RECHECK_GAP, deadline), reason,
      });
    });
  }

  private async recordExternal(job: DownloadJob, torrent: DownloadTorrent, instance: string): Promise<void> {
    if (INVALID.has(torrent.state)) {
      await this.fail(job, '同哈希任务处于异常状态');
      return;
    }
    const { episodes: covered, finished: finishedEpisodes, indexes: selectedIndexes } =
      externalCoverage(job, await this.integrations.files(torrent.hash));
    if (!covered.length) {
      await this.fail(job, '已有同哈希任务，未选中的分集可改用其他来源');
      return;
    }
    const done = covered.every((episode) => finishedEpisodes.includes(episode));
    await this.store.change((state) => {
      const current = state.jobs.find(({ id }) => id === job.id);
      if (!current) return;
      Object.assign(current, { instance, hash: torrent.hash, episodes: covered, finishedEpisodes, fileIndexes: [...new Set(selectedIndexes)],
        external: true, state: done ? 'completed' : 'active', reason: '复用 qBittorrent 中已有的同哈希任务',
        updatedAt: Date.now(), notBefore: Date.now() + SERVICE_BACKOFF });
      if (!job.pack && covered.length !== job.episodes.length) this.rescan(state);
    });
  }

  private async checkExternal(job: DownloadJob): Promise<void> {
    const torrent = job.hash ? await this.integrations.findTorrent({ hash: job.hash }) : null;
    if (!torrent || INVALID.has(torrent.state)) {
      await this.fail(job, '同哈希任务已移除或异常');
      return;
    }
    const { episodes, finished, indexes } = externalCoverage(job, await this.integrations.files(torrent.hash));
    const completed = new Set([...(job.finishedEpisodes ?? []), ...finished]);
    const stillCovered = [...new Set([...completed, ...episodes])];
    if (!episodes.length) {
      await this.fail({ ...job, finishedEpisodes: [...completed] }, '同哈希任务的文件选择已变化');
      return;
    }
    await this.store.change((state) => {
      const current = state.jobs.find(({ id }) => id === job.id);
      if (!current) return;
      Object.assign(current, { episodes: stillCovered, fileIndexes: indexes, finishedEpisodes: [...completed],
        state: stillCovered.every((episode) => completed.has(episode)) ? 'completed' : 'active',
        notBefore: Date.now() + SERVICE_BACKOFF, updatedAt: Date.now() });
      if (stillCovered.length < job.episodes.length) this.rescan(state);
    });
  }

  private async completeIfReady(job: DownloadJob, torrent: DownloadTorrent, state: DownloadState): Promise<void> {
    const files = await this.integrations.files(torrent.hash);
    if (!this.verifiedFiles(job, files)) {
      await this.update(job.id, { state: 'review', reason: '下载文件或选集已变化，请人工核对' });
      return;
    }
    const done = files.filter((file) => job.fileIndexes?.includes(file.index)).every((file) => file.progress >= 1);
    await this.update(job.id, done ? {
      state: 'completed', contentPath: this.contentPath(job, torrent),
      ...(job.pack && state.checkCompleted ? { cleanupRequested: true } : {}), reason: undefined,
    } : { notBefore: Date.now() + (job.pack && state.checkCompleted ? state.intervalMinutes * 60_000 : SERVICE_BACKOFF) });
  }

  private async cleanup(pack: DownloadJob, state: DownloadState, instance: string): Promise<void> {
    if (pack.external || !pack.identity || !pack.hash) {
      await this.update(pack.id, { cleanupComplete: true });
      return;
    }
    if (!await this.verifiedPack(pack)) {
      await this.update(pack.id, { cleanupComplete: true, reason: '全集分类、目录或已完成文件无法确认，保留原分集' });
      return;
    }

    const identity = workKey(pack.identity);
    const coverage = new Set(pack.episodes);
    const candidates = state.jobs.filter((episode) => (!episode.instance || episode.instance === instance) &&
      this.eligibleForCleanup(episode, pack, identity, coverage));
    let unverified = 0;
    for (const episode of candidates) {
      const old = await this.integrations.findTorrent({ tag: tag(episode), hash: episode.hash });
      if (episode.cleanupRemovingBy) {
        if (!old && episode.cleanupRemovingBy === pack.id && episode.hash &&
            !await this.integrations.findTorrent({ hash: episode.hash })) {
          await this.update(episode.id, { replacedBy: pack.id, state: 'completed', reason: '已由完整全集替换' });
        } else {
          unverified++;
          await this.update(episode.id, { reason: '旧分集清理结果待核对，未重发删除请求' });
        }
        continue;
      }
      if (!old || INVALID.has(old.state) || !this.safeTorrent(episode, old) || !this.contentPath(episode, old)) {
        unverified++;
        continue;
      }
      if (!await this.verifiedPack(pack)) {
        await this.update(pack.id, { cleanupComplete: true, reason: '全集状态已改变，保留剩余旧分集' });
        return;
      }
      const latestEpisode = await this.integrations.findTorrent({ tag: tag(episode), hash: old.hash });
      if (!latestEpisode || INVALID.has(latestEpisode.state) || !this.safeTorrent(episode, latestEpisode) ||
          !this.contentPath(episode, latestEpisode)) {
        unverified++;
        continue;
      }
      const oldFiles = await this.integrations.files(latestEpisode.hash);
      if (!this.verifiedFiles(episode, oldFiles) || oldFiles.some((file) =>
        file.priority > 0 && !episode.fileIndexes?.includes(file.index))) {
        unverified++;
        continue;
      }
      const permitted = await this.store.change((current) => {
        const currentPack = current.jobs.find(({ id }) => id === pack.id);
        const currentEpisode = current.jobs.find(({ id }) => id === episode.id);
        if (!currentPack || !currentEpisode || currentPack.cleanupComplete || currentEpisode.cleanupRemovingBy ||
            currentPack.state !== 'completed' || (!currentPack.cleanupRequestedByCallback && !current.checkCompleted) ||
            !this.eligibleForCleanup(currentEpisode, currentPack, identity, coverage)) return false;
        currentEpisode.cleanupRemovingBy = pack.id;
        return true;
      });
      if (!permitted) return;
      await this.integrations.removeWithFiles(old.hash);
      const remaining = await this.integrations.findTorrent({ hash: old.hash });
      if (remaining) throw new Error('仍待核对清理结果');
      await this.update(episode.id, { replacedBy: pack.id, state: 'completed', reason: '已由完整全集替换' });
    }
    await this.update(pack.id, { cleanupComplete: true,
      reason: unverified ? '部分旧分集无法确认归属或选集，已保留' : undefined });
  }

  private async verifiedPack(pack: DownloadJob): Promise<boolean> {
    const roots = categoryRoots(await this.integrations.categories(), pack.episodeCategory, pack.category);
    if (!roots || roots.episodeRoot !== pack.episodeRoot || roots.seasonRoot !== pack.seasonRoot) return false;
    const torrent = await this.integrations.findTorrent({ tag: tag(pack), hash: pack.hash });
    if (!torrent || INVALID.has(torrent.state) || !this.safeTorrent(pack, torrent) || !this.contentPath(pack, torrent)) return false;
    const files = await this.integrations.files(torrent.hash);
    return this.verifiedFiles(pack, files) && files.every((file) =>
      !pack.fileIndexes?.includes(file.index) || file.progress >= 1);
  }

  private eligibleForCleanup(episode: DownloadJob, pack: DownloadJob, identity: string, coverage: Set<number>): boolean {
    return !episode.pack && !episode.external && !episode.replacedBy &&
      (episode.state === 'active' || episode.state === 'completed') &&
      Boolean(episode.hash && episode.hash !== pack.hash && episode.identity && workKey(episode.identity) === identity &&
        episode.category === pack.episodeCategory && episode.categoryRoot === pack.episodeRoot && episode.contentPath &&
        episode.episodes.length && episode.episodes.every((number) => coverage.has(number)));
  }

  private verifiedFiles(job: DownloadJob, files: Awaited<ReturnType<DownloadIntegrationsService['files']>>): boolean {
    if (job.fileSignature && job.fileSignature !== fileSignature(files)) return false;
    const selected = selectEpisodes(job, job.external ? files.filter((file) => file.priority > 0) : files);
    return Boolean(job.fileIndexes?.length && selected && selected.indexes.length === job.fileIndexes.length &&
      selected.indexes.every((index) => job.fileIndexes?.includes(index) && files.some((file) => file.index === index && file.priority > 0)));
  }

  private safeTorrent(job: DownloadJob, torrent: DownloadTorrent): boolean {
    const savePath = normalizedRemotePath(torrent.savePath);
    const contentPath = normalizedRemotePath(torrent.contentPath);
    return Boolean((!job.hash || job.hash === torrent.hash) && torrent.tags.includes(tag(job)) &&
      torrent.category === job.category && job.categoryRoot && savePath && within(job.categoryRoot, savePath) &&
      (!job.contentPath || job.contentPath === contentPath));
  }

  private contentPath(job: DownloadJob, torrent: DownloadTorrent): string | undefined {
    const path = normalizedRemotePath(torrent.contentPath);
    return path && job.categoryRoot && path !== job.categoryRoot && within(job.categoryRoot, path) ? path : undefined;
  }

  private async update(id: string, fields: Partial<DownloadJob>): Promise<void> {
    await this.store.change((state) => {
      const current = state.jobs.find((job) => job.id === id);
      if (current) Object.assign(current, fields, { updatedAt: Date.now() });
    });
  }

  private async fail(job: DownloadJob, reason: string): Promise<void> {
    await this.store.change((state) => {
      const current = state.jobs.find(({ id }) => id === job.id);
      if (!current) return;
      Object.assign(current, { state: 'failed', reason, finishedEpisodes: job.finishedEpisodes, updatedAt: Date.now() });
      this.rescan(state);
    });
  }

  private rescan(state: DownloadState): void {
    for (const rule of state.rules) rule.seen = [];
    state.rescanGeneration++;
    state.nextScanAt = 0;
  }
}
