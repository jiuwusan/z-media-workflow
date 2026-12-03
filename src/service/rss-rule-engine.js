import { randomUUID } from 'node:crypto';
import { Script } from 'node:vm';
import { AppError } from '../util/error.js';
import { log } from '../util/logger.js';
import { episodeFiles, rssArticles, rssCategoryRoots, rssIdentity, rssIsPack, rssKey, rssPackCount, rssSeason, rssTemplate, rssTitleEpisodes, rssTorrentWithin, validateRssRule } from '../domain/rss-series.js';
import { rssSourceHashes } from './rss-torrent.js';

const day = 86400000;
const matcher = new Script(`(() => {
  const compile = value => value.split(/\\r?\\n/).map(line => line.trim()).filter(Boolean).map(line =>
    regex ? new RegExp(line, 'iu') : line.toLowerCase());
  const includes = compile(include), excludes = compile(exclude);
  const matches = (pattern, title) => regex ? pattern.test(title) : title.toLowerCase().includes(pattern);
  return titles.map(title => (!includes.length || includes.some(pattern => matches(pattern, title))) && !excludes.some(pattern => matches(pattern, title)));
})()`);

function matching(rule, articles) {
  try {
    return matcher.runInNewContext({ include: rule.include, exclude: rule.exclude, regex: rule.regex, titles: articles.map(article => article.title) }, { timeout: 500 });
  } catch {
    throw new AppError('匹配条件执行超时，请简化正则表达式');
  }
}

const episodeLabel = (season, number) => `S${String(season).padStart(2, '0')}E${String(number).padStart(2, '0')}`;
const fileComplete = file => file.complete === true || file.progress === 1;
const unusableTorrent = new Set(['error', 'missingFiles']);
const downloadingTorrent = new Set(['downloading', 'uploading', 'stalledDL', 'stalledUP', 'queuedDL', 'queuedUP', 'forcedDL', 'forcedUP']);
const observableTorrent = new Set(['stoppedDL', 'stoppedUP', 'pausedDL', 'pausedUP', ...downloadingTorrent]);
const retryable = error => error?.status === 504 || error?.code === 'UPSTREAM_UNAVAILABLE' || error?.upstreamStatus === 429 || error?.upstreamStatus >= 500;
const readbackLimit = 3;
const settledCleanup = new Set(['removed', 'absent', 'protected']);

function publicItem({ id, title, feedLabel, ruleName, status, reason, recognition, episodes, skippedEpisodes, workName, season, needsEpisodes, sourceBlocked, canRelease, intentId, hash, tag }) {
  return { id, title, feed: feedLabel, ruleName, status, reason, recognition, episodes, skippedEpisodes, workName, season, needsEpisodes, sourceBlocked, canRelease, intentId, hash, tag };
}

export class RssRuleEngine {
  constructor({ repository, torrent, qbittorrent, identify, model }) {
    Object.assign(this, { repository, torrent, qbittorrent, identify });
    this.version = rssKey('rss-series-v1', model);
    this.jobs = new Map();
  }

  get busy() { return Boolean(this.active); }
  orderedRules() { return this.repository.listRules().sort((a, b) => b.priority - a.priority); }
  settings() { return { rules: this.orderedRules(), ...this.repository.getSettings(), pollPackCompletion: this.pollPackCompletion(), busy: this.busy }; }
  pollPackCompletion() { return this.repository.getCache('settings', 'poll-pack-completion') === true; }
  seasonReplaced(workId, season) {
    return this.repository.getCache('replaced-season', rssKey(workId, season)) === true;
  }
  async validateCategories(input) {
    if (!rssCategoryRoots(await this.qbittorrent.categories(), input?.category, input?.packCategory)) throw new AppError('分集分类和全集分类必须使用独立且互不包含的绝对保存目录');
  }
  history() {
    const { runs, pending } = this.repository.history();
    const rules = this.repository.listRules();
    const reconciliation = this.repository.intents().map(intent => this.intentItem(intent));
    return { runs, pending: [...pending.filter(item => !item.intentId && rules.some(rule => rule.id === item.ruleId && rule.revision === item.revision)), ...reconciliation].map(publicItem) };
  }
  rule(id) {
    const rule = this.repository.listRules().find(rule => rule.id === id);
    if (!rule) throw new AppError('下载规则不存在', 404);
    return rule;
  }
  currentRule(item) {
    return this.repository.listRules().some(rule => rule.id === item.ruleId && rule.revision === item.revision && rule.enabled);
  }
  saveRule(input, id) {
    const existing = id ? this.rule(id) : null;
    const values = validateRssRule({ enabled: existing?.enabled, priority: existing?.priority, ...input });
    return this.repository.saveRule({ ...values, id: existing?.id ?? randomUUID(), createdAt: existing?.createdAt ?? new Date().toISOString(), revision: randomUUID(), fullScan: true });
  }
  reorder(input) {
    const { id, direction } = input ?? {};
    if (typeof id !== 'string' || !['up', 'down'].includes(direction)) throw new AppError('规则调序参数无效');
    return this.repository.database.transaction(() => {
      const rules = this.orderedRules();
      const index = rules.findIndex(rule => rule.id === id);
      if (index < 0) throw new AppError('下载规则不存在', 404);
      const next = index + (direction === 'up' ? -1 : 1);
      if (next < 0 || next >= rules.length) return;
      [rules[index], rules[next]] = [rules[next], rules[index]];
      rules.forEach((rule, position) => {
        const priority = rules.length - position - 1;
        if (rule.priority !== priority) this.repository.saveRule({ ...rule, priority });
      });
    });
  }
  removeRule(id) { this.rule(id); this.repository.deleteRule(id); }
  async toggle(id, input) {
    if (typeof input?.enabled !== 'boolean') throw new AppError('规则启用状态无效');
    const { enabled } = input;
    const rule = this.rule(id);
    if (rule.enabled === enabled) return rule;
    // Re-enabling a previously scanned rule takes a fresh baseline for its sources.
    const baseline = enabled && !rule.fullScan ? rssArticles(await this.qbittorrent.rss()) : null;
    const current = this.rule(id);
    if (current.revision !== rule.revision || current.enabled !== rule.enabled || current.fullScan !== rule.fullScan) throw new AppError('规则已变化，请重新读取', 409);
    return this.repository.database.transaction(() => {
      for (const feed of rule.feeds) for (const article of baseline?.get(feed) ?? []) {
        if (!this.repository.getArticle(id, article.key)) this.repository.saveArticle(id, article.key, { status: 'skipped', revision: rule.revision });
      }
      return this.repository.saveRule({ ...current, enabled });
    });
  }
  setSettings(input) {
    const interval = input?.intervalMinutes;
    if (!Number.isInteger(interval) || interval < 1 || interval > 1440) throw new AppError('执行间隔须为 1–1440 分钟');
    if (input.pollPackCompletion !== undefined && typeof input.pollPackCompletion !== 'boolean') throw new AppError('定时补查设置无效');
    const settings = this.repository.database.transaction(() => {
      if (input.pollPackCompletion !== undefined) this.repository.setCache('settings', 'poll-pack-completion', input.pollPackCompletion);
      return { ...this.repository.setSettings(interval), pollPackCompletion: this.pollPackCompletion() };
    });
    this.schedule();
    return settings;
  }
  start() {
    if (this.stopping) return;
    this.started = true;
    this.schedule();
    for (const intent of this.repository.packIntents().filter(entry => entry.completionRequested)) this.queuePackCompletion(intent.hash);
  }
  schedule() {
    clearTimeout(this.timer);
    if (this.started && !this.stopping) this.timer = setTimeout(async () => {
      try { if (!this.busy) await this.run(); }
      catch { log('rss.rules.run.failed', { message: '规则轮次执行失败，请查看服务状态' }); }
      finally { this.schedule(); }
    }, this.repository.getSettings().intervalMinutes * 60000).unref();
  }
  async close(timeoutMs) {
    this.stopping = true;
    clearTimeout(this.timer);
    if (!this.active) return true;
    let timer;
    try { return await Promise.race([this.active.then(() => true, () => true), new Promise(resolve => { timer = setTimeout(() => resolve(false), timeoutMs); })]); }
    finally { clearTimeout(timer); }
  }

  exclusive(operation) {
    if (this.stopping) throw new AppError('服务正在关闭', 503);
    if (this.active) throw new AppError('已有规则轮次正在执行', 409);
    const job = Promise.resolve().then(operation);
    this.active = job;
    return job.finally(() => { this.active = null; });
  }
  run(input = {}) {
    if (!input || typeof input !== 'object' || Array.isArray(input) || (input.preview !== undefined && typeof input.preview !== 'boolean') || (input.ruleId !== undefined && typeof input.ruleId !== 'string')) throw new AppError('执行参数无效');
    return this.exclusive(() => this.execute(input));
  }
  enqueue(input) {
    const job = this.run(input);
    const jobId = randomUUID();
    this.jobs.set(jobId, { status: 'running' });
    while (this.jobs.size > 4) this.jobs.delete(this.jobs.keys().next().value);
    job.then(result => this.jobs.set(jobId, { status: 'complete', result }), error => {
      this.jobs.set(jobId, { status: 'failed', reason: error instanceof AppError && error.status < 500 ? error.message : '本轮执行失败，请检查服务连接' });
    });
    return { jobId };
  }
  job(id) {
    const result = this.jobs.get(id);
    if (!result) throw new AppError('执行记录已过期，请重新读取历史', 404);
    return result;
  }
  review(id, input) {
    return this.exclusive(async () => {
      if (input?.action === 'recheck') {
        const intent = this.repository.getIntent(id);
        if (!intent || ['submitted', 'released'].includes(intent.status)) throw new AppError('待核对任务不存在', 404);
        if (intent.status === 'prepared' && intent.targets) throw new AppError('任务尚未派发，请等待执行轮次重新检查', 409);
        return this.record(false, await this.apply(intent, true));
      }
      if (input?.action === 'release-removed') {
        const intent = this.repository.getIntent(id);
        if (!intent?.observed || ['submitted', 'released'].includes(intent.status)) throw new AppError('只有此前已确认归属的任务可以结束对账', 409);
        if (await this.torrent.inspect(intent.hash) || await this.torrent.reconcile({ ...intent, hash: undefined })) throw new AppError('qBittorrent 任务仍存在', 409);
        return this.record(false, this.intentResult(intent, 'error', '已确认任务移除，分集可由其他候选补齐', 'released'));
      }
      if (input?.action === 'resume-source') {
        const intent = this.repository.getIntent(id);
        const waiting = this.repository.getReview(id) ?? intent?.item;
        const site = waiting?.source && this.siteKey(waiting.source);
        if (!site || !this.repository.getCache('blocked-source', site)) throw new AppError('待恢复来源不存在', 404);
        this.repository.database.transaction(() => {
          this.repository.setCache('blocked-source', site, false);
          for (const item of this.repository.pending()) {
            if (item.sourceBlocked && this.siteKey(item.source) === site) this.saveArticle({ ...item, sourceBlocked: false, status: 'retry', reason: '来源已解除暂停，下一轮重新筛选' });
          }
        });
        if (intent) return this.record(false, [{ ...this.intentItem(intent), reason: '来源已解除暂停，仍待核对已有添加请求' }]);
        return this.record(false, [this.articleResult({ ...waiting, sourceBlocked: false }, false, 'retry', '来源已解除暂停，下一轮重新筛选')]);
      }
      const item = this.repository.getReview(id), identity = rssIdentity(input);
      const season = input?.season;
      const episodes = input?.episodes;
      if (!identity || !Number.isInteger(season) || season < 0 || season > 999) throw new AppError('请输入有效的作品名称、年份和季号');
      if (!item) throw new AppError('待确认文章不存在', 404);
      if ((item.needsEpisodes || episodes !== undefined) && (!Array.isArray(episodes) || !episodes.length || episodes.length > 201 || episodes.some(number => !Number.isInteger(number) || number < 1 || number > 9999))) throw new AppError('请输入有效的分集号');
      const rule = this.rule(item.ruleId);
      if (!rule.enabled || item.revision !== rule.revision || !rule.feeds.includes(item.feed) || !matching(rule, [item])[0]) throw new AppError('规则已变更，请重新执行规则', 409);
      const roots = rssCategoryRoots(await this.qbittorrent.categories(), rule.category, rule.packCategory);
      if (!roots) throw new AppError('下载分类或保存目录已失效', 409);
      this.repository.setCache('manual', item.key, { ...identity, season, episodes, recognition: 'manual' });
      this.saveArticle({ ...item, status: 'retry' });
      const observed = new Set();
      const row = await this.prepare(rule, item, false, observed, this.repository);
      const items = [row.item];
      if (row.candidate) await this.plan([{ ...row.candidate, roots, position: 0 }], observed, false, items);
      return this.record(false, items);
    });
  }

  candidates(rule, feeds) {
    const pending = this.repository.pending(rule.id).filter(item => item.revision === rule.revision && item.status === 'retry');
    const seen = new Set();
    const articles = rule.feeds.flatMap(feed => [...(feeds.get(feed) ?? []), ...pending.filter(item => item.feed === feed)].sort((a, b) => a.key.localeCompare(b.key)).filter(article => {
      if (seen.has(article.key)) return false;
      seen.add(article.key);
      const existing = this.repository.getArticle(rule.id, article.key);
      const pendingIntent = existing?.intentId && this.repository.getIntent(existing.intentId);
      if (pendingIntent && !['submitted', 'released'].includes(pendingIntent.status)) return false;
      return rule.fullScan || existing?.revision !== rule.revision || existing.status === 'retry'
        || (existing.status === 'skipped' && existing.episodeKeys?.some(key => !this.repository.covered(key)));
    }));
    const includes = matching(rule, articles);
    return articles.map((article, index) => ({ ...article, matched: includes[index] }));
  }
  async execute({ preview = false, ruleId } = {}) {
    if (!preview) {
      await this.recover();
      await this.monitor();
      if (this.pollPackCompletion()) for (const intent of this.repository.packIntents()) {
        if (this.stopping) break;
        if (intent.status === 'submitted' || intent.status === 'starting') await this.checkPackCompletion(intent);
      }
    }
    const requested = ruleId === undefined ? this.orderedRules().filter(rule => rule.enabled) : [this.rule(ruleId)];
    if (requested.some(rule => !rule.enabled && !preview)) throw new AppError('请先启用下载规则', 409);
    if (!requested.length) return this.record(preview, []);
    const [tree, categories] = await Promise.all([this.qbittorrent.rss(), this.qbittorrent.categories()]);
    const feeds = rssArticles(tree), observed = new Set(), items = [], prepared = [], scanned = [];
    const cache = preview ? this.previewCache() : this.repository;
    for (const rule of requested) {
      if (this.stopping) break;
      const roots = rssCategoryRoots(categories, rule.category, rule.packCategory);
      if (!roots) {
        items.push({ id: rule.id, ruleName: rule.name, status: 'error', reason: '分集或全集分类失效，或保存目录不独立' });
        continue;
      }
      let candidates;
      try { candidates = this.candidates(rule, feeds); }
      catch (error) { items.push({ id: rule.id, ruleName: rule.name, status: 'error', reason: error.message }); continue; }
      for (const article of candidates) {
        if (this.stopping) break;
        if (!article.matched) {
          if (!preview) this.saveArticle({ ruleId: rule.id, key: article.key, status: 'skipped', revision: rule.revision });
          continue;
        }
        const row = await this.prepare(rule, article, preview, observed, cache);
        items.push(row.item);
        if (row.candidate) prepared.push({ ...row.candidate, roots, position: items.length - 1 });
      }
      if (rule.fullScan) scanned.push(rule);
    }
    await this.plan(prepared, observed, preview, items);
    if (!preview && !this.stopping) {
      for (const rule of scanned) {
        const current = this.repository.listRules().find(row => row.id === rule.id);
        if (current?.revision === rule.revision && current.enabled) this.repository.saveRule({ ...current, fullScan: false });
      }
      this.pruneCache(feeds);
    }
    return this.record(preview, items);
  }
  record(preview, items) {
    const result = { id: randomUUID(), createdAt: new Date().toISOString(), preview, items: items.map(publicItem) };
    if (!preview && items.length) this.repository.addHistory(result);
    return result;
  }

  previewCache() {
    const temporary = new Map();
    return {
      getCache: (kind, key) => temporary.get(`${kind}:${key}`) ?? this.repository.getCache(kind, key),
      setCache: (kind, key, value) => temporary.set(`${kind}:${key}`, value)
    };
  }

  async recognize(article, manual, cache) {
    if (manual) return { identity: manual, season: manual.season, recognition: 'manual' };
    const season = rssSeason(article.title);
    const key = rssKey(this.version, article.key);
    const previous = cache.getCache('article', key);
    if (previous) return { ...previous, recognition: 'article' };
    const template = rssTemplate(article.title, season);
    const templateKey = template && rssKey(this.version, article.feed, template);
    const cached = templateKey && cache.getCache('template', templateKey);
    const saved = cached?.identity;
    const identity = saved ?? rssIdentity(await this.identify(article.title));
    if (!identity) throw new AppError('AI 无法确认作品，请手动确认作品和季号');
    const result = { identity, season: season.season, templateKey: cached?.conflict ? null : templateKey };
    if (!saved) cache.setCache('article', key, result);
    return { ...result, recognition: saved ? 'template' : 'ai' };
  }
  remember(article, result, cache) {
    const { identity, season, templateKey } = result;
    const known = cache.getCache('work', identity.nameKey) ?? [];
    const feedKey = rssKey(article.feed);
    if (!known.some(work => work.workId === identity.workId && work.feedKey === feedKey)) {
      cache.setCache('work', identity.nameKey, [...known, { workId: identity.workId, year: identity.year, feedKey }]);
    }
    if (result.recognition === 'manual') {
      let fromTitle;
      try { fromTitle = rssSeason(article.title); } catch { return; }
      const template = fromTitle.season === season && rssTemplate(article.title, fromTitle);
      if (template) cache.setCache('template', rssKey(this.version, article.feed, template), { identity });
      return;
    }
    if (templateKey && !cache.getCache('template', templateKey)?.conflict) cache.setCache('template', templateKey, { identity });
    cache.setCache('article', rssKey(this.version, article.key), { identity, season, templateKey });
  }
  ambiguousIdentity(identity, article, cache) {
    const known = cache.getCache('work', identity.nameKey) ?? [];
    const feedKey = rssKey(article.feed);
    if (known.some(work => work.workId === identity.workId && work.feedKey === feedKey)) return false;
    return known.some(work => identity.year == null || work.year == null);
  }
  pruneCache(feeds) {
    const presentKeys = [...feeds.values()].flat().concat(this.repository.pending()).map(article => rssKey(this.version, article.key));
    this.repository.pruneCache({ articleBefore: Date.now() - 90 * day, templateBefore: Date.now() - 365 * day, presentKeys });
  }

  articleResult(item, preview, status, reason) {
    const result = { ...item, status, reason };
    if (!preview) this.saveArticle(result);
    return result;
  }

  async prepare(rule, article, preview, observed, cache) {
    const item = {
      ...article, id: rssKey(rule.id, article.key), ruleId: rule.id, ruleName: rule.name,
      revision: rule.revision, episodes: []
    };
    const save = (status, reason) => ({ item: this.articleResult(item, preview, status, reason) });
    let hashes;
    try { hashes = rssSourceHashes(article.source); }
    catch { return save('error', '文章没有有效的种子下载地址'); }
    const manual = this.repository.getCache('manual', article.key);
    const isPack = rssIsPack(article.title);
    const episodes = manual?.episodes ?? rssTitleEpisodes(article.title);
    if (!episodes.length && !isPack) {
      item.needsEpisodes = true;
      try { item.season = rssSeason(article.title).season; } catch { /* season also needs confirmation */ }
      return save('review', '标题集号不明确，请确认作品、季号和分集');
    }
    let result;
    try { result = await this.recognize(article, manual, cache); }
    catch (error) { return retryable(error) ? save('retry', '识别请求暂未完成，下一轮重试') : save(isPack ? 'error' : 'review', '无法确认作品或季号'); }
    const { identity, season, recognition } = result;
    Object.assign(item, { workName: identity.name, season, recognition });
    if (recognition !== 'manual' && this.ambiguousIdentity(identity, article, cache)) return save(isPack ? 'error' : 'review', '同名作品的年份无法核对');
    if (this.seasonReplaced(identity.workId, season)) return save('skipped', '该季全集已完成，跳过后续候选');
    const packKey = rssKey('whole-season', identity.workId, season);
    if (!isPack && this.repository.covered(packKey) && this.repository.hasSubmittedPack(identity.workId, season)) {
      item.episodeKeys = [];
      return save('skipped', '该季全集已开始下载，跳过新命中的分集');
    }
    const sourceKey = rssKey(article.source);
    if (!hashes.length) {
      const known = this.repository.getCache('source-hash', sourceKey);
      if (known) hashes = [known];
    }
    if (hashes.length) {
      let existing;
      try { existing = await this.torrent.inspect(hashes); }
      catch { return save('retry', '未能核对 qBittorrent 已有任务，下一轮重试'); }
      if (existing) {
        if (isPack) return save('skipped', 'qBittorrent 已存在同哈希任务，跳过重复全集');
        if (!observableTorrent.has(existing.state) || !existing.files.length) return save('retry', '已有同哈希任务的文件状态暂不能确认');
        if (!preview && (this.stopping || !this.currentRule(item))) return save('retry', '规则已暂停或修改，旧任务尚未登记');
        this.remember(article, result, cache);
        return { item: this.observeExisting(existing, item, result, preview, observed, (status, reason) => this.articleResult(item, preview, status, reason)) };
      }
    }
    this.remember(article, result, cache);
    const targets = isPack ? [{ key: packKey, label: '全集' }]
      : [...new Set(episodes)].map(number => ({ number, key: rssKey(identity.workId, season, number), label: episodeLabel(season, number) }));
    return { item, candidate: { item, hashes, sourceKey, targets, workId: identity.workId, kind: isPack ? 'pack' : 'episodes',
      category: isPack ? rule.packCategory : rule.category, episodeCategory: rule.category, packCategory: rule.packCategory } };
  }

  siteKey(source) {
    const { hostname } = new URL(source);
    return rssKey(hostname);
  }

  async plan(candidates, observed, preview, items) {
    const groups = new Set(), byAlias = new Map();
    const claimed = new Set(observed);
    const unresolved = this.repository.intents();
    for (const candidate of candidates) {
      const { item, sourceKey, targets, position } = candidate;
      const finish = (status, reason) => { items[position] = this.articleResult(item, preview, status, reason); };
      if (!preview && (this.stopping || !this.currentRule(item))) { finish('retry', '规则已暂停或修改，下载尚未提交'); continue; }
      const available = targets.filter(({ key }) => !claimed.has(key) && !this.repository.covered(key));
      item.episodeKeys = targets.map(({ key }) => key);
      item.episodes = available.map(({ label }) => label);
      item.skippedEpisodes = targets.filter(target => !available.includes(target)).map(({ label }) => label);
      if (!available.length) { finish('skipped', '这些分集已有下载安排'); continue; }
      if (this.repository.getCache('blocked-source', this.siteKey(item.source))) {
        item.sourceBlocked = true;
        finish('review', '来源提交已暂停，请确认服务或站点恢复后解除暂停');
        continue;
      }
      if (unresolved.some(intent => this.related(intent, candidate.hashes, sourceKey))) {
        finish('retry', '同种子已有待核对的提交，暂缓添加');
        continue;
      }
      const aliases = [sourceKey, ...candidate.hashes];
      const related = new Set(aliases.map(alias => byAlias.get(alias)).filter(Boolean));
      const [group] = related;
      if (related.size > 1 || (group && (group.workId !== candidate.workId || group.item.season !== item.season || group.kind !== candidate.kind))) {
        finish('review', '同一下载地址匹配到不同作品或季号，请人工核对');
        continue;
      }
      for (const target of available) claimed.add(target.key);
      const combined = group ?? { ...candidate, rows: [] };
      combined.rows.push({ ...candidate, targets: available });
      aliases.forEach(alias => byAlias.set(alias, combined));
      groups.add(combined);
      if (preview) finish('matched', '预计可下载所选分集，实际文件待添加后核对');
    }
    if (preview) return;
    for (const group of groups) {
      const { rows, item, hashes, sourceKey, category, episodeCategory, packCategory, roots, workId, kind } = group;
      const id = randomUUID();
      const targets = rows.flatMap(row => row.targets);
      const intent = {
        id, tag: 'zmw-rss-' + id, source: item.source, sourceKey, hashes, category, episodeCategory, packCategory, roots, workId, kind, targets,
        episodes: targets.map(({ key }) => key), status: 'prepared',
        item: { ...item, intentId: id }, items: rows.map(row => ({ ...row.item, intentId: id }))
      };
      const results = this.repository.reserve(intent) ? await this.apply(intent) : rows.map(row => this.articleResult(row.item, false, 'skipped', '分集已有下载安排'));
      for (const [index, row] of rows.entries()) items[row.position] = results[index];
    }
  }

  observeExisting(torrent, item, result, preview, chosen, save) {
    const selected = torrent.files.filter(file => file.priority > 0 && (fileComplete(file) || downloadingTorrent.has(torrent.state)));
    const byIndex = new Map(selected.map(file => [file.index, file]));
    let files;
    try { files = episodeFiles(selected, result.season); }
    catch { return save('review', '已有同哈希任务的文件季集与识别结果不一致'); }
    const observed = new Map();
    for (const plan of files) {
      const file = byIndex.get(plan.index);
      for (const number of plan.episodes) {
        const key = rssKey(result.identity.workId, result.season, number);
        if (!observed.has(key) || fileComplete(file)) observed.set(key, { file, number });
      }
    }
    item.episodes = [];
    item.episodeKeys = [...observed.keys()];
    item.skippedEpisodes = [...observed.values()].map(({ number }) => episodeLabel(result.season, number)).sort();
    const completed = [...observed.values()].filter(({ file }) => fileComplete(file)).length;
    const reason = `qBittorrent 已有同哈希任务，确认已下载 ${completed} 集，已安排待完成 ${observed.size - completed} 集`;
    if (preview) {
      for (const key of observed.keys()) chosen.add(key);
      return save('skipped', reason);
    }
    return this.repository.database.transaction(() => {
      for (const [key, { file, number }] of observed) {
        if (this.repository.covered(key)) continue;
        this.repository.reserve({ id: randomUUID(), origin: 'existing', hash: torrent.hash, fileIndex: file.index, episodes: [key], status: 'submitted', delivery: fileComplete(file) ? 'completed' : 'downloading' });
      }
      return save('skipped', reason);
    });
  }
  saveArticle(item) {
    if (this.repository.listRules().some(current => current.id === item.ruleId && current.revision === item.revision)) this.repository.saveArticle(item.ruleId, item.key, item);
  }
  intentItem(intent) {
    const dispatched = intent.status !== 'prepared' || !intent.targets;
    return { ...intent.item, id: intent.id, intentId: dispatched ? intent.id : undefined, hash: intent.hash, tag: intent.tag,
      sourceBlocked: intent.source && this.repository.getCache('blocked-source', this.siteKey(intent.source)),
      canRelease: intent.observed,
      status: intent.itemStatus ?? 'awaiting_add', reason: intent.reason ?? '等待回查 qBittorrent 任务' };
  }

  storeIntent(intent, phase, changes = {}) {
    return this.repository.finishIntent(intent.id, phase, changes);
  }

  intentResult(intent, status, reason, phase = intent.status) {
    if ((intent.readbacks ?? 0) >= readbackLimit && ['awaiting_add', 'awaiting_files', 'awaiting_selection'].includes(status)) reason += '。已达自动回查上限，可手动回查';
    return this.repository.database.transaction(() => {
      this.storeIntent(intent, phase, { itemStatus: status, reason });
      return (intent.items ?? [intent.item]).map(row => {
        const item = { ...row, hash: intent.hash, tag: intent.tag, status, reason };
        this.saveArticle(phase === 'released' ? { ...item, intentId: undefined } : item);
        return item;
      });
    });
  }

  selection(intent, torrent) {
    if (intent.kind === 'pack') {
      if (!rssTorrentWithin(torrent, intent.roots.pack)) return null;
      const parsed = episodeFiles(torrent.files, intent.item.season, true);
      const stems = new Set(parsed.map(({ workStem }) => workStem).filter(Boolean));
      const episodes = parsed.flatMap(file => file.episodes).sort((a, b) => a - b);
      const declared = rssPackCount(intent.item.title);
      if (stems.size > 1 || !episodes.length || (declared !== null && declared !== episodes.length)
          || !episodes.every((episode, index) => episode === index + 1)) return null;
      return { selected: parsed.map(file => file.index), files: torrent.files.map(({ index, name }) => ({ index, name })), packEpisodes: episodes, packWorkStem: [...stems][0] };
    }
    const wanted = new Set(intent.targets.map(target => target.number));
    const mapped = new Set(), selected = [];
    for (const file of episodeFiles(torrent.files, intent.item.season)) {
      if (!file.episodes.some(number => wanted.has(number))) continue;
      if (file.episodes.some(number => !wanted.has(number) || mapped.has(number))) return null;
      file.episodes.forEach(number => mapped.add(number));
      selected.push(file.index);
    }
    if (mapped.size !== wanted.size) return null;
    return { selected, files: torrent.files.map(({ index, name }) => ({ index, name })) };
  }

  related(intent, hashes, sourceKey) {
    return (intent.sourceKey ?? (intent.source && rssKey(intent.source))) === sourceKey
      || hashes.some(hash => intent.hash === hash || intent.hashes?.includes(hash));
  }

  async apply(intent, manual = false) {
    const finish = (status, reason, phase) => this.intentResult(intent, status, reason, phase);
    const current = () => !this.stopping && (intent.kind !== 'episodes' || !this.seasonReplaced(intent.workId, intent.item.season))
      && (intent.items ?? [intent.item]).every(item => this.currentRule(item));
    if (intent.status === 'prepared' && intent.targets) {
      if (!current()) return finish('retry', '规则已暂停或修改，下载尚未提交', 'released');
      let categories;
      try { categories = await this.qbittorrent.categories(); }
      catch { return finish('retry', '无法核对下载分类，将在下一轮重试'); }
      if (!categories || !Object.hasOwn(categories, intent.category)) return finish('retry', '下载分类已失效，下载尚未提交', 'released');
      if (intent.roots && JSON.stringify(rssCategoryRoots(categories, intent.episodeCategory, intent.packCategory)) !== JSON.stringify(intent.roots)) return finish('retry', '分类保存目录已变化，下载尚未提交', 'released');
      if (!current()) return finish('retry', '规则已暂停或修改，下载尚未提交', 'released');
      if (this.repository.getCache('blocked-source', this.siteKey(intent.source))) {
        for (const item of intent.items) item.sourceBlocked = true;
        return finish('review', '来源提交已暂停，请确认服务或站点恢复后解除暂停', 'released');
      }
      intent = this.storeIntent(intent, 'dispatched');
      try {
        const hash = await this.torrent.add(intent);
        if (hash) intent = this.storeIntent(intent, 'dispatched', { hash });
      } catch (error) {
        if ([401, 403, 429].includes(error?.upstreamStatus)) {
          this.repository.setCache('blocked-source', this.siteKey(intent.source), true);
          return finish('awaiting_add', '添加接口返回权限或限流异常，已暂停该来源，请先回查任务');
        }
        return finish('awaiting_add', '添加响应未确认，将按任务标签回查');
      }
    }
    if (!manual) intent = this.storeIntent(intent, intent.status, { readbacks: (intent.readbacks ?? 0) + 1 });
    let torrent;
    try { torrent = await this.torrent.reconcile(intent); }
    catch (error) {
      return finish('awaiting_add', error?.code === 'RSS_TORRENT_CONFLICT' ? '任务归属或分类冲突，请在 qBittorrent 核对' : '暂未确认任务状态，将继续本地回查');
    }
    if (!torrent) return finish('awaiting_add', '尚未找到添加任务，按任务标签继续本地回查');
    if (!intent.observed) intent = this.storeIntent(intent, intent.status, { hash: torrent.hash, observed: true });
    if (intent.sourceKey) this.repository.setCache('source-hash', intent.sourceKey, torrent.hash);
    if (!torrent.files.length) return finish('awaiting_files', '本地文件清单尚未就绪，任务保持停止等待回查');

    if (torrent.active && (intent.status === 'starting' || !intent.targets) && this.torrent.matches(intent, torrent)) {
      return finish('submitted', '已核对选集并确认下载任务', 'submitted');
    }
    if (!torrent.stopped || !current()) return finish('awaiting_selection', '任务状态或规则已变化，请在 qBittorrent 核对');
    if (intent.status === 'starting') return finish('awaiting_selection', '启动尚未确认，请在 qBittorrent 核对后回查');
    if (intent.targets) {
      let selection;
      try { selection = this.selection(intent, torrent); } catch { /* leave the torrent stopped */ }
      if (!selection && intent.kind === 'pack') return finish('error', '全集文件无法确认属于同一季连续分集或保存目录不符，任务保持停止', 'released');
      if (!selection) return finish('awaiting_selection', '目标集缺失、重复或与非目标集共用文件，请在 qBittorrent 核对');
      if (!manual && intent.files && (intent.files.length !== selection.files.length || !intent.files.every((file, index) => file.index === selection.files[index]?.index && file.name === selection.files[index]?.name))) {
        return finish('awaiting_selection', '文件清单已变化，请在 qBittorrent 核对');
      }
      intent = this.storeIntent(intent, 'selecting', selection);
    } else if (!this.torrent.matches(intent, torrent)) {
      return finish('awaiting_selection', '旧版意图的文件与已记录的选集不一致，请核对');
    }
    try { await this.torrent.select(intent, torrent); }
    catch { return finish('awaiting_selection', '选集校验未通过，任务保持停止等待回查'); }
    if (!current()) return finish('awaiting_selection', '规则已暂停或修改，任务保持停止');
    intent = this.storeIntent(intent, 'starting');
    try {
      await this.torrent.start(intent.hash);
      const started = await this.torrent.reconcile(intent);
      if (started?.active && this.torrent.matches(intent, started)) return finish('submitted', '已核对选集并确认下载任务', 'submitted');
    } catch { /* resolve a lost start response through local readback */ }
    return finish('awaiting_selection', '启动结果未确认，将回查任务状态');
  }

  async recover() {
    for (const intent of this.repository.intents()) {
      if (this.stopping) break;
      if (intent.superseded) continue;
      if ((intent.readbacks ?? 0) >= readbackLimit) continue;
      const results = await this.apply(intent);
      if (results.some(result => result.status === 'submitted')) this.record(false, results);
    }
  }

  torrentCompleted(hash) {
    if (this.stopping) return Promise.resolve();
    const packs = this.repository.packIntents(hash);
    if (!packs.length) return Promise.resolve();
    this.repository.database.transaction(() => {
      for (const pack of packs) this.repository.updateIntentDetails(pack.id, { completionRequested: true });
    });
    return this.queuePackCompletion(hash);
  }

  queuePackCompletion(hash) {
    if (this.stopping) return Promise.resolve();
    if (this.active) return this.active.then(() => this.queuePackCompletion(hash), () => this.queuePackCompletion(hash));
    return this.exclusive(async () => {
      for (const pack of this.repository.packIntents(hash)) {
        if (pack.completionRequested) await this.checkPackCompletion(pack);
      }
    }).catch(() => log('rss.pack.completion.failed', { message: '全集完成核验失败，已保留待核对记录' }));
  }

  async checkPackCompletion(pack) {
    if (this.stopping || !['starting', 'submitted'].includes(pack.status) || !pack.packEpisodes?.length) return;
    let torrent, roots;
    try {
      torrent = await this.torrent.reconcile(pack);
      roots = rssCategoryRoots(await this.qbittorrent.categories(), pack.episodeCategory, pack.packCategory);
    } catch { return; }
    if (!torrent || unusableTorrent.has(torrent.state) || !roots || JSON.stringify(roots) !== JSON.stringify(pack.roots)
        || !rssTorrentWithin(torrent, roots.pack) || !this.torrent.matches(pack, torrent)) return;
    const selected = new Set(pack.selected);
    if (!torrent.files.filter(file => selected.has(file.index)).every(fileComplete)) return;
    const oldTasks = this.repository.seasonIntents(pack.workId, pack.item.season).filter(intent => intent.kind === 'episodes' && intent.category === pack.episodeCategory);
    const covered = new Set(pack.packEpisodes);
    if (oldTasks.some(old => old.targets.some(({ number }) => !covered.has(number)))) {
      if (!pack.coverageWarning) this.repository.database.transaction(() => {
        this.repository.updateIntentDetails(pack.id, { coverageWarning: true });
        this.record(false, pack.items.map(item => ({ ...item, status: 'error', reason: '全集不覆盖已安排的整季分集，保留全部旧任务' })));
      });
      return;
    }
    if (!pack.replacementVerified) pack = this.repository.database.transaction(() => {
      if (pack.status === 'starting') this.storeIntent(pack, 'submitted');
      this.repository.setCache('replaced-season', rssKey(pack.workId, pack.item.season), true);
      return this.repository.updateIntentDetails(pack.id, { replacementVerified: true, delivery: 'completed' });
    });
    const cleanup = { ...pack.cleanup };
    for (const old of oldTasks) {
      if (this.stopping) break;
      if (settledCleanup.has(cleanup[old.id])) continue;
      try { cleanup[old.id] = await this.cleanEpisodeTask(old, pack, roots, cleanup); }
      catch { cleanup[old.id] = 'pending'; }
      this.repository.database.transaction(() => {
        this.repository.updateIntentDetails(pack.id, { cleanup });
        if (['removed', 'absent'].includes(cleanup[old.id])) this.repository.updateIntentDetails(old.id, { superseded: true });
      });
    }
    if (this.stopping || oldTasks.some(old => !settledCleanup.has(cleanup[old.id]))) return;
    this.repository.database.transaction(() => {
      this.repository.updateIntentDetails(pack.id, { replacementDone: true, completionRequested: false, cleanup });
      const removed = Object.values(cleanup).filter(status => status === 'removed').length;
      const absent = Object.values(cleanup).filter(status => status === 'absent').length;
      const protectedCount = Object.values(cleanup).filter(status => status === 'protected').length;
      const reason = `全集已完成，已清理 ${removed} 个旧任务，${absent} 个任务已不存在，保留 ${protectedCount} 个无法安全核验的任务`;
      const items = pack.items.map(item => ({ ...item, status: 'completed', episodes: pack.packEpisodes.map(number => episodeLabel(item.season, number)), reason }));
      items.forEach(item => this.saveArticle(item));
      this.record(false, items);
    });
  }

  async cleanEpisodeTask(old, pack, roots, cleanup) {
    if (old.hash === pack.hash || old.roots?.episodes.normalized !== roots.episodes.normalized) return 'protected';
    let torrent;
    try { torrent = await this.torrent.reconcile(old); }
    catch (error) { if (error.code === 'RSS_TORRENT_CONFLICT') return 'protected'; throw error; }
    if (!torrent) return 'absent';
    if (!rssTorrentWithin(torrent, roots.episodes) || !this.torrent.matches(old, torrent)) return 'protected';
    let files;
    try { files = episodeFiles(torrent.files, old.item.season, true); }
    catch { return 'protected'; }
    const covered = new Set(pack.packEpisodes);
    const stems = new Set(files.map(({ workStem }) => workStem).filter(Boolean));
    if (!files.length || stems.size > 1 || (stems.size && pack.packWorkStem && !stems.has(pack.packWorkStem))
        || files.some(file => file.episodes.some(number => !covered.has(number)))) return 'protected';
    if (this.stopping) return 'pending';
    this.repository.updateIntentDetails(pack.id, { cleanup: { ...cleanup, [old.id]: 'pending' } });
    await this.torrent.remove(old.hash);
    return await this.torrent.inspect(old.hash) ? 'pending' : 'removed';
  }

  async monitor() {
    const receipts = [...this.repository.submittedIntents(), ...this.repository.failedIntents()].filter(intent => intent.kind !== 'pack' && !intent.superseded).sort((a, b) => a.hash.localeCompare(b.hash));
    let hash, torrent;
    for (const intent of receipts) {
      if (this.stopping) break;
      if (intent.hash !== hash) {
        hash = intent.hash;
        try { torrent = await this.torrent.inspect(hash); } catch { torrent = undefined; }
      }
      if (torrent === undefined) continue;
      if (intent.origin === 'existing') { this.monitorExisting(intent, torrent); continue; }
      if (!torrent && intent.delivery === 'failed') {
        this.repository.database.transaction(() => {
          if (this.repository.releaseFailed(intent.id)) this.saveArticle({ ...intent.item, status: 'retry', reason: '失败任务已移除，可重新选集' });
        });
        continue;
      }
      if (!torrent?.tags.includes(intent.tag)) continue;
      const selected = new Set(intent.selected);
      const files = torrent.files.filter(file => selected.has(file.index) && file.priority > 0);
      if (!unusableTorrent.has(torrent.state) && selected.size && files.length === selected.size && files.every(fileComplete)) {
        this.repository.setDelivery(intent.id, 'completed');
        const items = (intent.items ?? [intent.item]).map(row => ({ ...row, status: 'completed', reason: '所选分集已完成下载' }));
        items.forEach(item => this.saveArticle(item));
        this.record(false, items);
      } else if (unusableTorrent.has(torrent.state)) {
        if (intent.delivery !== 'failed') {
          this.repository.setDelivery(intent.id, 'failed');
          this.record(false, [{ ...intent.item, status: 'error', reason: '下载任务异常，等待核对 qBittorrent 任务' }]);
        }
      } else if (intent.delivery !== 'downloading') {
        this.repository.setDelivery(intent.id, 'downloading');
      }
    }
  }
  monitorExisting(intent, torrent) {
    if (torrent && !observableTorrent.has(torrent.state) && !unusableTorrent.has(torrent.state)) return;
    if (torrent && !torrent.files.length && !unusableTorrent.has(torrent.state)) return;
    const file = torrent?.files.find(entry => entry.index === intent.fileIndex && entry.priority > 0);
    if (file && (fileComplete(file) || downloadingTorrent.has(torrent.state))) {
      if (fileComplete(file)) this.repository.setDelivery(intent.id, 'completed');
      return;
    }
    this.repository.database.transaction(() => {
      this.repository.setDelivery(intent.id, 'failed');
      this.repository.releaseFailed(intent.id);
    });
  }
}
