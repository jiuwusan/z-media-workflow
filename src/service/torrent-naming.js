import { episodeFilename, renamedEpisodePath } from '../domain/torrent-naming.js';
import { AppError } from '../util/error.js';
import { sleep } from '../util/timing.js';
import { redact } from '../util/logger.js';
import { isSeriesCategory } from '../domain/torrent-categories.js';
import { sourceScope } from '../storage/workflow-repository.js';
import { isRssEngineTorrent } from '../domain/rss-series.js';

export class TorrentNamingService {
  constructor(config, qbittorrent, deepseek, secrets = []) { this.config = config; this.qbt = qbittorrent; this.ai = deepseek; this.secrets = secrets; }
  async filesReady(hash) {
    const deadline = Date.now() + (this.config.torrentFilesTimeoutMs ?? 120000);
    do {
      const files = await this.qbt.files(hash);
      if (!Array.isArray(files)) throw new AppError('qBittorrent 文件列表无效', 502);
      if (files.length) return files;
      await sleep(this.config.pollMs);
    } while (Date.now() < deadline);
    throw new AppError('等待种子元数据及文件列表超时，请重试任务', 504);
  }
  async run(job, update, checkpoint = () => {}) {
    if (!job.input.checkExisting) return this.checkTorrent(job, job.input.hash, update, checkpoint);
    update(job, '读取已有种子');
    const torrents = await this.qbt.torrents();
    if (!Array.isArray(torrents)) throw new AppError('qBittorrent 种子列表无效', 502);
    const targets = torrents.filter(torrent => isSeriesCategory(torrent.category, this.config));
    for (const torrent of targets) {
      const itemId = `${torrent.hash}:torrent`;
      if (!job.items.some(i => i.itemId === itemId)) job.items.push({ itemId, torrentHash: torrent.hash, torrentName: torrent.name, type: 'File', originalName: torrent.name ?? torrent.hash, path: '', status: 'queued' });
    }
    job.discoveryComplete = true; checkpoint(job);
    for (const torrent of targets) {
      try { await this.checkTorrent(job, torrent.hash, update, checkpoint); }
      catch (error) {
        const existing = job.items.find(i => i.itemId === `${torrent.hash}:torrent`);
        const entry = existing ?? { itemId: `${torrent.hash}:torrent`, torrentHash: torrent.hash, torrentName: torrent.name, type: 'File', originalName: torrent.name ?? torrent.hash, path: '' };
        entry.status = 'failed'; entry.error = redact(error.message, this.secrets);
        if (!existing) job.items.push(entry);
        checkpoint(job);
      }
    }
    job.message = targets.length ? `已检查 ${targets.length} 个已配置剧集分类的种子` : '没有属于已配置剧集分类的已有种子';
  }
  async checkTorrent(job, hash, update, checkpoint) {
    update(job, '检查种子分类');
    const torrent = await this.qbt.torrent(hash);
    const rssOwned = isRssEngineTorrent(torrent);
    if (rssOwned && !job.input.checkExisting) {
      job.discoveryComplete = true;
      job.message = 'RSS 规则种子保留选集时核对的文件名';
      checkpoint(job);
      return;
    }
    if (!isSeriesCategory(torrent.category, this.config)) {
      job.items = job.items.filter(i => i.itemId !== `${hash}:torrent`);
      if (!job.input.checkExisting) job.discoveryComplete = true;
      checkpoint(job);
      if (!job.input.checkExisting) job.message = '种子分类不属于已配置的剧集分类，已跳过文件检查';
      return;
    }
    update(job, '等待种子文件列表');
    const files = (await this.filesReady(hash)).filter(file => !rssOwned || file.priority !== 0);
    job.items = job.items.filter(i => i.itemId !== `${hash}:torrent`);
    for (const file of files) {
      const itemId = `${hash}:${file.index}`;
      if (!episodeFilename(file.name) || job.skipItemIds?.includes(itemId) || job.items.some(i => i.itemId === itemId)) continue;
      job.items.push({ itemId, torrentHash: hash, torrentName: torrent.name, type: 'File', originalName: file.name, path: file.name, status: 'queued' });
    }
    if (!job.input.checkExisting) job.discoveryComplete = true;
    checkpoint(job);
    const decisions = new Map();
    for (const file of files) {
      if (job.skipItemIds?.includes(`${hash}:${file.index}`)) continue;
      const parsed = episodeFilename(file.name);
      if (!parsed) continue;
      const existing = job.items.find(i => i.itemId === `${hash}:${file.index}`);
      if (existing && (existing.status === 'completed' || existing.recoveryState === 'interrupted')) continue;
      const entry = existing ?? { itemId: `${hash}:${file.index}`, torrentHash: hash, torrentName: torrent.name, type: 'File', originalName: file.name, path: file.name, status: 'running' };
      if (!existing) job.items.push(entry);
      try {
        if (!Number.isInteger(file.index)) throw new AppError('qBittorrent 文件索引无效', 502);
        update(job, `AI 判断季号：${parsed.title}`);
        const key = JSON.stringify([parsed.directory, parsed.title, parsed.suffix]);
        if (!decisions.has(key)) decisions.set(key, entry.seasonDecision ?? await this.ai.identifySeason({ torrent: torrent.name, path: file.name, title: parsed.title }));
        const decision = decisions.get(key);
        entry.seasonDecision = { ...decision, reason: redact(decision.reason, this.secrets) };
        const useDefault = decision.confidence !== 'high' || decision.season == null;
        if (useDefault) entry.message = 'AI 无法可靠确定季号，默认使用 S01';
        entry.newPath = renamedEpisodePath(parsed, useDefault ? { season: 1, removeTitleSuffix: null } : decision);
        if (!isSeriesCategory((await this.qbt.torrent(hash)).category, this.config)) { entry.status = 'skipped'; entry.message = '种子分类已不属于已配置的剧集分类，已停止重命名'; continue; }
        const current = await this.qbt.files(hash), actual = current.find(f => f.index === file.index);
        if (actual?.name === entry.newPath) { entry.status = 'completed'; entry.phase = 'completed'; checkpoint(job); continue; }
        if (actual?.name !== file.name) throw new AppError('文件名在检查期间发生变化，请重试', 409);
        if (current.some(f => f.index !== file.index && f.name.toLowerCase() === entry.newPath.toLowerCase())) throw new AppError('目标文件名已存在，已停止重命名', 409);
        update(job, `规范文件名：${file.name}`);
        entry.intent = { kind: 'qbt.rename', sourceScope: sourceScope(this.config), target: { hash, index: file.index, category: torrent.category }, expected: { oldPath: file.name, newPath: entry.newPath } };
        entry.phase = 'prepared'; checkpoint(job);
        let renameError;
        try { await this.qbt.renameFile(hash, file.name, entry.newPath); } catch (error) { renameError = error; }
        const deadline = Date.now() + this.config.requestTimeoutMs;
        let confirmed = false;
        do {
          const renamed = (await this.qbt.files(hash)).find(f => f.index === file.index);
          if (renamed?.name === entry.newPath) { confirmed = true; break; }
          await sleep(this.config.pollMs);
        } while (Date.now() < deadline);
        if (!confirmed) throw renameError ?? new AppError('文件重命名回读确认超时，请重试任务', 504);
        entry.status = 'completed'; entry.phase = 'completed'; delete entry.error; checkpoint(job);
      } catch (error) { entry.status = 'failed'; entry.error = redact(error.message, this.secrets); }
    }
    if (!job.items.length) job.message = '没有需要补充季号的影视文件';
  }
}
