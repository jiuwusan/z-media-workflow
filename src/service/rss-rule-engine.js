import { randomUUID } from 'node:crypto';
import { Script } from 'node:vm';
import { AppError } from '../util/error.js';
import { log } from '../util/logger.js';
import { episodeFiles, isRssEngineTorrent, rssArticles, rssIdentity, rssKey, rssSeason, rssTemplate, validateRssRule } from '../domain/rss-series.js';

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
const observableTorrent = new Set(['stoppedDL', 'stoppedUP', 'pausedDL', 'pausedUP', 'downloading', 'uploading', 'stalledDL', 'stalledUP', 'queuedDL', 'queuedUP', 'forcedDL', 'forcedUP']);
const retryable = error => error?.status === 504 || ['UPSTREAM_UNAVAILABLE', 'RSS_METADATA_FAILED'].includes(error?.code) || error?.upstreamStatus === 429 || error?.upstreamStatus >= 500;
const rejected = new Set(['RSS_TORRENT_SELECTION', 'RSS_TORRENT_REJECTED', 'RSS_METADATA_CHANGED', 'RSS_CATEGORY_MISSING']);
const articleOrder = (a, b) => b.date - a.date || a.key.localeCompare(b.key);

function publicItem({ id, title, feedLabel, ruleName, status, reason, recognition, episodes, skippedEpisodes, workName, season }) {
  return { id, title, feed: feedLabel, ruleName, status, reason, recognition, episodes, skippedEpisodes, workName, season };
}

export class RssRuleEngine {
  constructor({ repository, torrent, qbittorrent, identify, model }) {
    Object.assign(this, { repository, torrent, qbittorrent, identify });
    this.version = rssKey('rss-series-v1', model);
    this.jobs = new Map();
  }

  get busy() { return Boolean(this.active); }
  orderedRules() { return this.repository.listRules().sort((a, b) => b.priority - a.priority); }
  settings() { return { rules: this.orderedRules(), ...this.repository.getSettings(), busy: this.busy }; }
  history() {
    const { runs, pending } = this.repository.history();
    const rules = this.repository.listRules();
    return { runs, pending: pending.filter(item => rules.some(rule => rule.id === item.ruleId && rule.revision === item.revision)).map(publicItem) };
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
    const settings = this.repository.setSettings(interval);
    this.schedule();
    return settings;
  }
  start() { if (!this.stopping) { this.started = true; this.schedule(); } }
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
      const item = this.repository.getReview(id), identity = rssIdentity(input);
      const season = input?.season;
      if (!identity || !Number.isInteger(season) || season < 0 || season > 999) throw new AppError('请输入有效的作品名称、年份和季号');
      if (!item) throw new AppError('待确认文章不存在', 404);
      const rule = this.rule(item.ruleId);
      if (!rule.enabled || item.revision !== rule.revision || !rule.feeds.includes(item.feed) || !matching(rule, [item])[0]) throw new AppError('规则已变更，请重新执行规则', 409);
      if (!Object.hasOwn(await this.qbittorrent.categories(), rule.category)) throw new AppError('下载分类已失效', 409);
      const manual = { ...identity, season, recognition: 'manual' };
      this.repository.setCache('manual', item.key, manual);
      return this.record(false, [await this.process(rule, item, false, new Set(), manual)]);
    });
  }

  candidates(rule, feeds) {
    const pending = this.repository.pending(rule.id).filter(item => item.revision === rule.revision && item.status === 'retry');
    const seen = new Set();
    const articles = rule.feeds.flatMap(feed => [...(feeds.get(feed) ?? []), ...pending.filter(item => item.feed === feed)].sort(articleOrder).filter(article => {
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
    if (!preview) { await this.recover(); await this.monitor(); }
    const requested = ruleId === undefined ? this.orderedRules().filter(rule => rule.enabled) : [this.rule(ruleId)];
    if (requested.some(rule => !rule.enabled && !preview)) throw new AppError('请先启用下载规则', 409);
    if (!requested.length) return this.record(preview, []);
    const [tree, categories] = await Promise.all([this.qbittorrent.rss(), this.qbittorrent.categories()]);
    const feeds = rssArticles(tree), selected = new Set(), items = [];
    for (const rule of requested) {
      if (this.stopping) break;
      if (!Object.hasOwn(categories, rule.category)) {
        items.push({ id: rule.id, ruleName: rule.name, status: 'error', reason: '下载分类已失效' });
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
        items.push(await this.process(rule, article, preview, selected));
      }
      const current = this.repository.listRules().find(row => row.id === rule.id);
      if (!preview && !this.stopping && rule.fullScan && current?.revision === rule.revision) this.repository.saveRule({ ...current, fullScan: false });
    }
    if (!preview) this.pruneCache(feeds);
    return this.record(preview, items);
  }
  record(preview, items) {
    const result = { id: randomUUID(), createdAt: new Date().toISOString(), preview, items: items.map(publicItem) };
    if (!preview && items.length) this.repository.addHistory(result);
    return result;
  }

  async recognize(article, manual) {
    manual ??= this.repository.getCache('manual', article.key);
    if (manual) return { identity: manual, season: manual.season, recognition: 'manual' };
    const season = rssSeason(article.title);
    const key = rssKey(this.version, article.key);
    const previous = this.repository.getCache('article', key);
    if (previous) return { ...previous, recognition: 'article' };
    const template = rssTemplate(article.title, season);
    const templateKey = template && rssKey(this.version, article.feed, template);
    const cached = templateKey && this.repository.getCache('template', templateKey);
    const saved = cached?.identity;
    const identity = saved ?? rssIdentity(await this.identify(article.title));
    if (!identity) throw new AppError('AI 无法确认作品，请手动确认作品和季号');
    const result = { identity, season: season.season, templateKey: cached?.conflict ? null : templateKey };
    if (!saved) this.repository.setCache('article', key, result);
    return { ...result, recognition: saved ? 'template' : 'ai' };
  }
  remember(article, result) {
    const { identity, season, templateKey } = result;
    const known = this.repository.getCache('work', identity.nameKey) ?? [];
    const feedKey = rssKey(article.feed);
    if (!known.some(work => work.workId === identity.workId && work.feedKey === feedKey)) {
      this.repository.setCache('work', identity.nameKey, [...known, { workId: identity.workId, year: identity.year, feedKey }]);
    }
    if (result.recognition === 'manual') return;
    if (templateKey && !this.repository.getCache('template', templateKey)?.conflict) this.repository.setCache('template', templateKey, { identity });
    this.repository.setCache('article', rssKey(this.version, article.key), { identity, season, templateKey });
  }
  ambiguousIdentity(identity, article) {
    const known = this.repository.getCache('work', identity.nameKey) ?? [];
    const feedKey = rssKey(article.feed);
    if (known.some(work => work.workId === identity.workId && work.feedKey === feedKey)) return false;
    return known.some(work => identity.year == null || work.year == null);
  }
  pruneCache(feeds) {
    const presentKeys = [...feeds.values()].flat().concat(this.repository.pending()).map(article => rssKey(this.version, article.key));
    this.repository.pruneCache({ articleBefore: Date.now() - 90 * day, templateBefore: Date.now() - 365 * day, presentKeys });
  }

  async process(rule, article, preview, chosen, manual) {
    const item = { key: article.key, title: article.title, feed: article.feed, feedLabel: article.feedLabel, date: article.date, source: article.source, id: rssKey(rule.id, article.key), ruleId: rule.id, ruleName: rule.name, revision: rule.revision, episodes: [] };
    const save = (status, reason) => {
      const result = { ...item, status, reason };
      if (!preview) this.saveArticle(result);
      return result;
    };
    if (!article.source) return save('review', '文章未提供种子下载地址');
    let result, metadata, files;
    try { result = await this.recognize(article, manual); }
    catch (error) { return retryable(error) ? save('retry', '识别请求暂未完成，下一轮重试') : save('review', '无法确认作品或季号，请手动确认'); }
    Object.assign(item, { workName: result.identity.name, season: result.season, recognition: result.recognition });
    if (result.recognition !== 'manual' && this.ambiguousIdentity(result.identity, article)) return save('review', '同名作品的年份无法核对，请确认作品和年份');
    try { metadata = await this.torrent.metadata(article.source); }
    catch (error) { return retryable(error) ? save('retry', '未取得种子文件清单，下一轮重试') : save('review', '种子文件清单不可用'); }
    let existing;
    try { existing = await this.torrent.inspect(metadata.hashes ?? metadata.hash); }
    catch { return save('retry', '未能核对 qBittorrent 已有任务，下一轮重试'); }
    if (existing && !isRssEngineTorrent(existing)) {
      if (!observableTorrent.has(existing.state)) return save('retry', '已有同哈希任务的文件状态暂不能确认');
      if (!preview && (this.stopping || !this.currentRule(item))) return save('retry', '规则已暂停或修改，旧任务尚未登记');
      return this.observeExisting(existing, item, result, preview, chosen, save);
    }
    try { files = episodeFiles(metadata.files, result.season); }
    catch {
      if (result.templateKey && result.recognition !== 'ai') this.repository.setCache('template', result.templateKey, { conflict: true });
      return save('review', '文件季集标记与识别结果不一致');
    }
    if (!files.length) return save('review', '文件清单中没有可确认的分集视频');
    this.remember(article, result);
    const selections = [], keys = new Set(), labels = new Set(), allEpisodes = new Map();
    let combined = false;
    for (const file of files) {
      const episodes = file.episodes.map(number => ({ key: rssKey(result.identity.workId, result.season, number), label: episodeLabel(result.season, number) }));
      for (const { key, label } of episodes) allEpisodes.set(key, label);
      const available = episodes.filter(({ key }) => !keys.has(key) && !chosen.has(key) && !this.repository.covered(key));
      if (available.length !== episodes.length) { if (available.length) combined = true; continue; }
      selections.push(file.index);
      for (const { key, label } of available) { keys.add(key); labels.add(label); }
    }
    item.episodes = [...labels].sort();
    item.skippedEpisodes = [...allEpisodes.values()].filter(label => !labels.has(label)).sort();
    item.episodeKeys = [...allEpisodes.keys()];
    if (!selections.length && !combined) return save('skipped', '这些分集已有下载安排');
    if (existing) return save('review', '引擎已有同哈希任务，请核对尚未安排的分集');
    if (!selections.length) return save('review', '新旧分集在同一视频文件中，无法单独选中');
    if (preview) {
      for (const key of keys) chosen.add(key);
      return save('matched', '可下载所选分集');
    }
    if (this.stopping || !this.currentRule(item)) return save('retry', '规则已暂停或修改，下载尚未提交');
    const id = randomUUID();
    const intent = { id, tag: `zmw-rss-${id}`, source: article.source, hash: metadata.hash, files: metadata.files, selected: selections, category: rule.category, episodes: [...keys], status: 'prepared', item: { ...item, intentId: id } };
    if (!this.repository.reserve(intent)) return save('skipped', '分集已有下载安排');
    return this.apply(intent);
  }
  observeExisting(torrent, item, result, preview, chosen, save) {
    const selected = torrent.files.filter(file => file.priority > 0);
    const byIndex = new Map(selected.map(file => [file.index, file]));
    let files;
    try { files = episodeFiles(selected, result.season); }
    catch { return save('review', '已有同哈希任务的文件季集与识别结果不一致'); }
    if (files.length) this.remember(item, result);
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
  async apply(intent) {
    const { item } = intent;
    let status, reason, intentStatus;
    try {
      await this.torrent.submit({ ...intent, shouldStart: () => !this.stopping && this.currentRule(item) });
      [status, reason, intentStatus] = ['submitted', '已核对选集并提交下载', 'submitted'];
    } catch (error) {
      if (error?.code === 'RSS_RULE_CHANGED') [status, reason, intentStatus] = ['retry', '规则已暂停或修改，下载尚未提交', 'released'];
      else if (error?.code === 'RSS_TORRENT_CONFLICT') [status, reason, intentStatus] = ['retry', 'qBittorrent 任务有变化，下一轮重新核对', 'released'];
      else if (rejected.has(error?.code)) [status, reason, intentStatus] = ['review', 'qBittorrent 拒绝选集或目标已变化，请核对种子任务', 'released'];
      else [status, reason, intentStatus] = ['retry', '提交结果待核对，下一轮继续', 'uncertain'];
    }
    const result = { ...item, status, reason };
    this.repository.database.transaction(() => { this.repository.finishIntent(intent.id, intentStatus); this.saveArticle(result); });
    return result;
  }
  async recover() {
    for (const intent of this.repository.intents()) {
      if (this.stopping) break;
      if (this.currentRule(intent.item)) {
        const result = await this.apply(intent);
        if (result.status === 'submitted') this.record(false, [result]);
        continue;
      }
      let state;
      try { state = await this.torrent.confirmed(intent); } catch { continue; }
      if (state === 'accepted') {
        this.repository.finishIntent(intent.id, 'submitted');
        this.record(false, [{ ...intent.item, status: 'submitted', reason: '已核对修改规则前提交的下载' }]);
      } else if (state === 'absent') {
        this.repository.finishIntent(intent.id, 'released');
      }
    }
  }
  async monitor() {
    const receipts = [...this.repository.submittedIntents(), ...this.repository.failedIntents()].sort((a, b) => a.hash.localeCompare(b.hash));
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
      const files = torrent.files.filter(file => selected.has(file.index));
      if (files.length === selected.size && files.every(fileComplete)) {
        this.repository.setDelivery(intent.id, 'completed');
        const item = { ...intent.item, status: 'completed', reason: '所选分集已完成下载' };
        this.saveArticle(item);
        this.record(false, [item]);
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
    const file = torrent?.files.find(entry => entry.index === intent.fileIndex && entry.priority > 0);
    if (file && observableTorrent.has(torrent.state)) {
      if (fileComplete(file)) this.repository.setDelivery(intent.id, 'completed');
      return;
    }
    this.repository.database.transaction(() => {
      this.repository.setDelivery(intent.id, 'failed');
      this.repository.releaseFailed(intent.id);
    });
  }
}
