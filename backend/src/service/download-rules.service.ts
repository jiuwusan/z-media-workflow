import { BadRequestException, ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import type { DownloadRule, RuleInput, Work } from '../model/download-rules';
import { DownloadRulesRepository } from '../persistence/download-rules.repository';
import { categoryRoots, workKey } from '../util/download-series';
import { DownloadIntegrationsService } from './download-integrations.service';
import { availableEpisodes, DownloadPlannerService } from './download-planner.service';

const ruleInput = ({ name, enabled, mode, include, exclude, sources, episodeCategory, seasonCategory }: RuleInput): RuleInput =>
  ({ name, enabled, mode, include, exclude, sources, episodeCategory, seasonCategory });

@Injectable()
export class DownloadRulesService {
  constructor(
    private readonly store: DownloadRulesRepository,
    private readonly integrations: DownloadIntegrationsService,
    private readonly planner: DownloadPlannerService,
  ) {}

  async list() {
    const { rules, intervalMinutes, checkCompleted } = await this.store.read();
    const fields = { rules: rules.map((rule) => ({ id: rule.id, ...ruleInput(rule) })), intervalMinutes, checkCompleted };
    const [feeds, categories] = await Promise.allSettled([this.integrations.readFeeds(), this.integrations.categories()]);
    return {
      ...fields,
      feeds: feeds.status === 'fulfilled' ? feeds.value.map(({ id, name, path }) => ({ id, name, path })) : [],
      categories: categories.status === 'fulfilled' ? categories.value : [],
      ...(feeds.status === 'rejected' || categories.status === 'rejected'
        ? { connectionError: '暂时无法读取 qBittorrent 的订阅或分类，请检查服务配置。' } : {}),
    };
  }

  async save(input: RuleInput, id?: string): Promise<void> {
    const saved = (await this.store.read()).rules.find((rule) => rule.id === id);
    if (id && !saved) throw new NotFoundException('下载规则不存在');

    const before = saved ? ruleInput(saved) : undefined;
    const changed = !before || JSON.stringify({ ...before, enabled: input.enabled }) !== JSON.stringify(input);
    if (changed || input.enabled && !saved?.enabled) {
      const [feeds, categories] = await Promise.all([this.integrations.readFeeds(), this.integrations.categories()]);
      if (!input.sources.some((source) => feeds.some((feed) => feed.id === source)) ||
          input.sources.some((source) => !feeds.some((feed) => feed.id === source) && !saved?.sources.includes(source))) {
        throw new BadRequestException('请至少选择一个可用的 RSS 订阅源');
      }
      if (!categoryRoots(categories, input.episodeCategory, input.seasonCategory)) {
        throw new BadRequestException('分集和全集须选择已有分类，且绝对保存目录必须独立、互不包含');
      }
    }

    await this.store.change((state) => {
      const current = state.rules.find((rule) => rule.id === id);
      if (id && (!current || current.revision !== saved?.revision)) {
        throw new ConflictException('规则已变更，请重新读取后编辑');
      }
      if (!current) {
        const rule: DownloadRule = { id: randomUUID(), ...input, revision: 1, scanAll: true, seen: [] };
        state.rules.push(rule);
        if (rule.enabled) state.pendingScans.push(rule.id);
        return;
      }

      const wasEnabled = current.enabled;
      Object.assign(current, input, { revision: current.revision + 1 });
      if (changed) Object.assign(current, { scanAll: true, resumedAt: undefined });
      if (!current.enabled || changed) {
        for (const job of state.jobs.filter((job) => job.ruleId === current.id && job.state === 'queued')) {
          Object.assign(job, { state: 'cancelled', reason: '所属规则已停用或修改', updatedAt: Date.now() });
        }
      }
      if (current.enabled && (!wasEnabled || changed)) {
        if (!current.scanAll) current.resumedAt = Date.now();
        if (!state.pendingScans.includes(current.id)) state.pendingScans.push(current.id);
      }
    });
  }

  async remove(id: string): Promise<void> {
    await this.store.change((state) => {
      if (!state.rules.some((rule) => rule.id === id)) throw new NotFoundException('下载规则不存在');
      state.rules = state.rules.filter((rule) => rule.id !== id);
      state.pendingScans = state.pendingScans.filter((ruleId) => ruleId !== id);
      for (const job of state.jobs.filter((job) => job.ruleId === id && job.state === 'queued')) {
        Object.assign(job, { state: 'cancelled', reason: '所属规则已删除', updatedAt: Date.now() });
      }
    });
  }

  async move(id: string, step: -1 | 1): Promise<void> {
    await this.store.change((state) => {
      const index = state.rules.findIndex((rule) => rule.id === id);
      if (index < 0) throw new NotFoundException('下载规则不存在');
      const target = index + step;
      if (target < 0 || target >= state.rules.length) return;
      const [rule] = state.rules.splice(index, 1);
      state.rules.splice(target, 0, rule);
    });
  }

  async preview(id: string) {
    if (!(await this.store.read()).rules.some((rule) => rule.id === id)) {
      throw new NotFoundException('下载规则不存在');
    }
    return this.planner.preview(id);
  }

  async run(id?: string): Promise<void> {
    await this.store.change((state) => {
      if (!state.rules.some((rule) => rule.enabled && (!id || rule.id === id))) {
        throw new BadRequestException('请选择已启用的下载规则');
      }
      const request = id ?? '*';
      if (!state.pendingScans.includes('*') && !state.pendingScans.includes(request)) state.pendingScans.push(request);
      state.scanRetryAt = undefined;
    });
  }

  async options(intervalMinutes: number, checkCompleted: boolean): Promise<void> {
    await this.store.change((state) => {
      if (state.intervalMinutes !== intervalMinutes) state.nextScanAt = Date.now() + intervalMinutes * 60_000;
      if (checkCompleted && !state.checkCompleted) {
        for (const job of state.jobs.filter((job) => job.pack && job.state === 'completed' && !job.cleanupComplete)) {
          job.cleanupRequested = true;
        }
      }
      Object.assign(state, { intervalMinutes, checkCompleted });
    });
  }

  async activity() {
    const { jobs, runs, pausedSources } = await this.store.read();
    const recent = [...jobs].sort((a, b) => b.updatedAt - a.updatedAt);
    const attention = recent.filter((job) => job.state === 'review' || job.state === 'queued' || job.state === 'reconciling');
    const visible = [...new Set([...attention, ...recent.slice(0, 100)])].slice(0, 500);
    return {
      jobs: visible.map((job) => ({
        id: job.id, title: job.title, source: job.source, ruleName: job.ruleName, state: job.state,
        reason: job.reason, work: job.identity?.work, displayName: job.identity?.displayName,
        season: job.identity?.season, episodes: job.episodes, updatedAt: job.updatedAt,
        sourcePaused: Boolean(job.state === 'queued' && job.sourceHost && pausedSources[job.sourceHost]),
        canConfirm: job.state === 'review' && job.reviewKind === 'identity',
        canRelease: Boolean(!job.external && job.hash && (job.state === 'review' || (job.cleanupRemovingBy && !job.replacedBy))),
        canRecheck: Boolean(job.state === 'review' && (job.hash || job.submittedAt)),
      })),
      runs,
    };
  }

  async confirm(jobId: string, identity: Work, episodes: number[]): Promise<void> {
    await this.store.change((state) => {
      const job = state.jobs.find(({ id }) => id === jobId);
      if (!job || job.state !== 'review' || job.reviewKind !== 'identity') throw new NotFoundException('待确认的作品任务不存在');
      if (!state.rules.some((rule) => rule.enabled && rule.id === job.ruleId)) throw new ConflictException('所属规则已停用');
      const missing = availableEpisodes({ ...job, identity, episodes }, state.jobs);
      const displayName = job.identity && workKey(job.identity) === workKey(identity) ? job.identity.displayName : undefined;
      Object.assign(job, {
        identity: { ...identity, displayName }, episodes: missing ?? episodes, fileIndexes: undefined,
        state: missing ? (job.hash ? 'selecting' : 'queued') : 'cancelled',
        reason: missing ? undefined : '人工确认后核对到已有分集安排',
        readbacks: 0, reviewKind: undefined, notBefore: Date.now(), updatedAt: Date.now(),
      });
    });
  }

  async onTorrentCompleted(hash: string): Promise<void> {
    await this.store.change((state) => {
      const job = state.jobs.find((item) => item.hash === hash && item.pack && !item.external &&
        !item.cleanupComplete && (item.state === 'starting' || item.state === 'active' || item.state === 'completed'));
      if (job) Object.assign(job, { cleanupRequested: true, cleanupRequestedByCallback: true, notBefore: Date.now() });
    });
  }

  async resumeSource(id: string): Promise<void> {
    await this.store.change((state) => {
      const job = state.jobs.find((item) => item.id === id);
      if (!job?.sourceHost || !state.pausedSources[job.sourceHost]) throw new NotFoundException('暂停的来源不存在');
      delete state.pausedSources[job.sourceHost];
      for (const item of state.jobs.filter((task) => task.sourceHost === job.sourceHost && task.state === 'queued')) {
        Object.assign(item, { reason: undefined, notBefore: Date.now(), updatedAt: Date.now() });
      }
    });
  }

  async recheck(id: string): Promise<void> {
    await this.store.change((state) => {
      const job = state.jobs.find((item) => item.id === id);
      if (!job || job.state !== 'review' || (!job.hash && !job.submittedAt)) {
        throw new NotFoundException('待核对任务不存在');
      }
      const now = Date.now();
      Object.assign(job, {
        state: job.hash ? (job.fileIndexes?.length ? 'starting' : 'selecting') : 'reconciling',
        ...(job.hash ? {} : { submissionRecheckAt: now }),
        readbacks: 0, reason: undefined, notBefore: now, updatedAt: now,
      });
    });
  }

  async releaseRemoved(id: string): Promise<void> {
    const done = await this.store.exclusive('dispatch', async () => {
      const { jobs } = await this.store.read();
      const job = jobs.find((item) => item.id === id);
      if (!job?.hash || job.external || (job.state !== 'review' && !job.cleanupRemovingBy) || job.replacedBy) {
        throw new NotFoundException('待释放的任务不存在');
      }
      await this.integrations.withQbittorrentConnection(async (instance) => {
        if (job.instance !== instance) throw new ConflictException('无法核对原 qBittorrent 实例');
        const [byHash, byTag] = await Promise.all([
          this.integrations.findTorrent({ hash: job.hash }),
          this.integrations.findTorrent({ tag: 'zmw-rss-' + job.id }),
        ]);
        if (byHash || byTag) throw new ConflictException('请先在 qBittorrent 移除该任务');
      });
      await this.store.change((state) => {
        const current = state.jobs.find((item) => item.id === id);
        if (!current) return;
        Object.assign(current, { state: 'failed', reason: '已核对任务移除并释放未完成分集', updatedAt: Date.now() });
        for (const rule of state.rules) rule.seen = [];
        state.rescanGeneration++;
        state.nextScanAt = 0;
      });
      return true;
    });
    if (!done) throw new ConflictException('下载队列正在处理，请稍后重试');
  }
}
