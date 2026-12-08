import { Injectable } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import type { DownloadJob, DownloadRule, DownloadState, Work } from '../model/download-rules';
import { DownloadRulesRepository } from '../persistence/download-rules.repository';
import { categoryRoots, digest, episodeMarkers, identityTemplate, matchTitle, workKey } from '../util/download-series';
import { DownloadIntegrationsService, type DownloadFeed } from './download-integrations.service';

type PreviewItem = { title: string; source: string; episodes: number[]; outcome: string; reason: string };
type Cache = DownloadState['articles'];
const MAX_RUNS = 100;

function sameTorrent(first: DownloadJob, second: DownloadJob): boolean {
  return Boolean((first.sourceHash && (first.sourceHash === second.sourceHash || first.sourceHash === second.hash)) ||
    (first.torrentUrl && first.torrentUrl === second.torrentUrl));
}

function sameAttempt(job: DownloadJob, articleKey: string, revision: number): boolean {
  return job.articleKey === articleKey && job.state !== 'cancelled' &&
    (job.state !== 'failed' || job.ruleRevision === revision);
}

export function stillReserved(job: DownloadJob): boolean {
  return !job.replacedBy && job.state !== 'failed' && job.state !== 'cancelled' &&
    (job.state !== 'review' || Boolean(job.hash || job.submittedAt));
}

export function availableEpisodes(job: DownloadJob, jobs: DownloadJob[]): number[] | null {
  if (!job.identity) return job.episodes;
  const key = workKey(job.identity);
  const related = jobs.filter((other) => other.id !== job.id && other.identity && workKey(other.identity) === key);
  if (related.some((other) => other.pack && stillReserved(other))) return null;
  if (job.pack) return job.episodes;
  const covered = new Set(related.flatMap((other) => stillReserved(other) ? other.episodes : other.finishedEpisodes ?? []));
  const missing = job.episodes.filter((episode) => !covered.has(episode));
  return missing.length ? missing : null;
}

@Injectable()
export class DownloadPlannerService {
  constructor(
    private readonly store: DownloadRulesRepository,
    private readonly integrations: DownloadIntegrationsService,
  ) {}

  async preview(ruleId: string): Promise<{ items: PreviewItem[] }> {
    const state = await this.store.read();
    const rule = state.rules.find((item) => item.id === ruleId);
    if (!rule) return { items: [] };
    const result = await this.plan(state, [rule], Date.now() + 17_000);
    return { items: result.items.length ? result.items : result.issues.map((reason) => ({
      title: rule.name, source: '', episodes: [], outcome: 'skipped', reason,
    })) };
  }

  async scan(): Promise<void> {
    const queued = await this.store.read();
    if (!queued.scanClaim && (queued.scanRetryAt ?? 0) > Date.now()) return;
    if (!queued.scanClaim && !queued.pendingScans.length && queued.nextScanAt > Date.now()) return;
    await this.store.exclusive('scan', async () => {
      const entry = await this.store.change((state) => {
        const now = Date.now();
        if (state.scanClaim) {
          state.pendingScans = [...new Set([...state.pendingScans, ...state.scanClaim.requests])];
          state.scanClaim = undefined;
        }
        if ((state.scanRetryAt ?? 0) > now) return null;
        const scheduled = state.nextScanAt <= now;
        if (!scheduled && !state.pendingScans.length) return null;

        const pending = new Set(state.pendingScans);
        state.pendingScans = [];
        if (scheduled) state.nextScanAt = now + state.intervalMinutes * 60_000;
        const rules = state.rules.filter((rule) => rule.enabled &&
          (scheduled || pending.has('*') || pending.has(rule.id)));
        if (!rules.length) return null;
        state.scanClaim = { requests: scheduled ? ['*'] : [...pending] };

        for (const run of state.runs.filter((item) => item.state === 'running')) {
          Object.assign(run, { state: 'failed', finishedAt: now, reason: '进程中断，待处理文章将在后续轮次重试' });
        }
        const id = randomUUID();
        state.runs.unshift({ id, startedAt: now, state: 'running', matched: 0, queued: 0 });
        state.runs.splice(MAX_RUNS);
        return { id, rules, state: structuredClone(state) };
      });
      if (!entry) return;

      try {
        const plan = await this.plan(entry.state, entry.rules);
        await this.store.change((state) => {
          const run = state.runs.find(({ id }) => id === entry.id);
          if (!run) return;
          let queued = 0;
          for (const job of plan.jobs) {
            const rule = state.rules.find(({ id }) => id === job.ruleId);
            const original = entry.rules.find(({ id }) => id === job.ruleId);
            if (!rule?.enabled || rule.revision !== original?.revision ||
                state.jobs.some((item) => sameAttempt(item, job.articleKey, rule.revision))) continue;
            if (job.state !== 'review') {
              if (state.jobs.some((existing) => stillReserved(existing) && sameTorrent(job, existing))) continue;
              const missing = availableEpisodes(job, state.jobs);
              if (!missing) continue;
              job.episodes = missing;
              queued++;
            }
            state.jobs.push(job);
          }

          for (const rule of state.rules) {
            const original = entry.rules.find(({ id }) => id === rule.id);
            const seen = plan.seen.get(rule.id);
            if (!seen || !rule.enabled || !original || original.revision !== rule.revision ||
                state.rescanGeneration !== entry.state.rescanGeneration) continue;
            rule.seen = seen;
            rule.scanAll = false;
          }
          state.articles = plan.articles;
          state.templates = plan.templates;
          state.scanClaim = undefined;
          state.scanRetryAt = undefined;
          Object.assign(run, { state: 'completed', finishedAt: Date.now(), matched: plan.matched, queued,
            ...(plan.issues.length ? { reason: plan.issues.join('；') } : {}) });
        });
      } catch {
        await this.store.change((state) => {
          const run = state.runs.find(({ id }) => id === entry.id);
          if (run) Object.assign(run, { state: 'failed', finishedAt: Date.now(), reason: '无法读取订阅、分类或匹配条件执行超时' });
          state.pendingScans = [...new Set([...state.pendingScans, ...(state.scanClaim?.requests ?? [])])];
          state.scanClaim = undefined;
          state.scanRetryAt = Date.now() + 30_000;
        });
      }
    });
  }

  private async plan(state: DownloadState, rules: DownloadRule[], previewDeadline?: number): Promise<{
    items: PreviewItem[]; jobs: DownloadJob[]; seen: Map<string, string[]>; matched: number;
    articles: Cache; templates: Cache; issues: string[];
  }> {
    const { instance, feeds, categories } = await this.integrations.withQbittorrentConnection(async (instance) => {
      const [feeds, categories] = await Promise.all([this.integrations.readFeeds(), this.integrations.categories()]);
      return { instance, feeds, categories };
    });
    const items: PreviewItem[] = [];
    const jobs: DownloadJob[] = [];
    const seen = new Map<string, string[]>();
    const issues: string[] = [];
    const now = Date.now();
    const articles = this.prune(state.articles, now - 90 * 86_400_000, 3000);
    const templates = this.prune(state.templates, now - 365 * 86_400_000, 1500);
    let matched = 0;

    for (const rule of rules) {
      const roots = categoryRoots(categories, rule.episodeCategory, rule.seasonCategory);
      if (!roots) {
        issues.push(rule.name + '的下载分类缺失，或两个保存目录互相包含');
        continue;
      }
      const previous = new Set(rule.scanAll ? [] : rule.seen);
      const current = new Set<string>();
      const sources = rule.sources.flatMap((id) => feeds.filter((feed) => feed.id === id));
      if (!sources.length) issues.push(rule.name + '的订阅源不可用');
      const candidates = sources.flatMap((feed, order) => feed.articles.map((article) => ({
        feed, article, order, markers: episodeMarkers(article.title),
        articleId: digest(feed.id, article.id || article.title, article.title),
      })));
      candidates.sort((first, second) => Number(second.markers.pack) - Number(first.markers.pack) ||
        first.order - second.order || first.articleId.localeCompare(second.articleId));

      for (const { feed, article, markers, articleId } of candidates) {
        if (previous.has(articleId) || (rule.resumedAt && (article.publishedAt ?? 0) < rule.resumedAt)) {
          current.add(articleId);
          continue;
        }
        if (!matchTitle(rule, article.title)) {
          current.add(articleId);
          continue;
        }

        matched++;
        const item = { title: article.title, source: feed.name, episodes: markers.episodes, outcome: 'skipped', reason: '' };
        items.push(item);
        const articleKey = digest(rule.id, articleId);
        if (!article.url || state.jobs.some((job) => sameAttempt(job, articleKey, rule.revision))) {
          item.reason = article.url ? '该文章已有处理记录' : '文章没有可用的种子链接';
          current.add(articleId);
          continue;
        }

        let identity: Work | undefined;
        let reason: string | undefined;
        if (markers.conflict || (!markers.pack && !markers.episodes.length)) {
          reason = '标题中的季号或集号不明确';
        } else {
          try {
            const result = await this.identify(articles, templates, feed, article.title, markers.season, articleId, now, previewDeadline);
            identity = result.identity;
            reason = result.reason;
          } catch {
            item.outcome = 'review';
            item.reason = '媒体识别暂时不可用，后续轮次重试';
            continue;
          }
        }

        const job: DownloadJob = {
          id: randomUUID(), instance, articleKey, ruleId: rule.id, ruleRevision: rule.revision, ruleName: rule.name, source: feed.name,
          title: article.title, torrentUrl: article.url, sourceHash: article.hash,
          sourceHost: digest(URL.parse(article.url)?.hostname || 'magnet'),
          category: markers.pack ? rule.seasonCategory : rule.episodeCategory,
          categoryRoot: markers.pack ? roots.seasonRoot : roots.episodeRoot,
          episodeCategory: rule.episodeCategory, ...roots, identity,
          episodes: markers.episodes, pack: markers.pack, expectedPackCount: markers.expectedPackCount,
          state: reason ? 'review' : 'queued', ...(reason ? { reviewKind: 'identity' as const } : {}), reason, updatedAt: now,
        };

        if (reason) {
          item.outcome = 'review';
          item.reason = reason;
          jobs.push(job);
        } else {
          const duplicate = [...state.jobs, ...jobs].find((existing) => stillReserved(existing) && sameTorrent(job, existing));
          const missing = availableEpisodes(job, [...state.jobs, ...jobs]);
          if (missing && duplicate && jobs.includes(duplicate) && duplicate.ruleId === job.ruleId && !job.pack &&
              !duplicate.pack && duplicate.identity && job.identity && workKey(duplicate.identity) === workKey(job.identity)) {
            duplicate.episodes = [...new Set([...duplicate.episodes, ...missing])].sort((a, b) => a - b);
            item.episodes = missing;
            item.outcome = 'queued';
            item.reason = '与同一种子的分集合并入队';
          } else if (!missing || duplicate) {
            item.reason = missing ? '种子已由其他匹配接管' : '分集已有下载安排或已由全集覆盖';
          } else {
            job.episodes = missing;
            jobs.push(job);
            item.episodes = missing;
            item.outcome = 'queued';
            item.reason = '按规则和订阅源优先级选中';
          }
        }
        current.add(articleId);
      }
      seen.set(rule.id, [...current]);
    }

    return { items, jobs, seen, matched, articles, templates, issues };
  }

  private prune(cache: Cache, since: number, limit: number): Cache {
    return Object.fromEntries(Object.entries(cache).filter(([, entry]) => entry.touched >= since)
      .sort((a, b) => b[1].touched - a[1].touched).slice(0, limit));
  }

  private async identify(
    articles: Cache, templates: Cache, feed: DownloadFeed, title: string,
    explicitSeason: number | undefined, articleId: string, now: number, previewDeadline?: number,
  ): Promise<{ identity?: Work; reason?: string }> {
    const key = digest('v2', articleId);
    if (articles[key]) {
      articles[key].touched = now;
      return { identity: articles[key].identity };
    }
    const season = explicitSeason ?? 1;
    const signature = identityTemplate(title, season);
    const template = signature ? digest('v2', feed.id, signature, explicitSeason ?? null) : undefined;
    if (template && templates[template]) {
      const identity = templates[template].identity;
      templates[template].touched = now;
      articles[key] = { identity, touched: now };
      return { identity };
    }

    const remaining = previewDeadline ? previewDeadline - Date.now() : undefined;
    if (remaining !== undefined && remaining < 100) return { reason: '预览时间已用完，执行时继续识别' };
    const answer = await this.integrations.identify(title, remaining);
    if (!answer?.work) return { reason: '无法可靠识别作品，请人工确认' };
    if (answer.season && answer.season !== season) return { reason: '标题季号与识别结果不一致' };
    const identity = { work: answer.work, year: answer.year, season, displayName: answer.displayName };
    articles[key] = { identity, touched: now };
    if (template) templates[template] = { identity, touched: now };
    return { identity };
  }
}
