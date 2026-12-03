import { createHttpClient } from '../gateway/http.js';
import { AppError } from '../util/error.js';

const hashPattern = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i;
const stoppedStates = new Set(['stoppedDL', 'stoppedUP', 'pausedDL', 'pausedUP']);
const activeStates = new Set(['downloading', 'uploading', 'stalledDL', 'stalledUP', 'queuedDL', 'queuedUP', 'checkingDL', 'checkingUP', 'forcedDL', 'forcedUP']);
const priorities = new Set([0, 1, 6, 7]);
const base32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

export function rssSourceHashes(source) {
  const invalid = () => new AppError('RSS 下载链接无效', 400, 'RSS_INVALID_SOURCE');
  if (typeof source !== 'string' || !source.isWellFormed() || /[\s\u0000-\u001f\u007f\\]/u.test(source)) throw invalid();
  let url;
  try { url = new URL(source); } catch { throw invalid(); }
  if (/^https?:\/\/[^/]/i.test(source) && url.hostname && !url.username && !url.password) return [];
  if (!/^magnet:\?/i.test(source)) throw invalid();
  const hashes = new Set();
  for (const topic of url.searchParams.getAll('xt')) {
    const v1 = /^urn:btih:([a-f0-9]{40}|[a-z2-7]{32})$/i.exec(topic)?.[1];
    const v2 = /^urn:btmh:1220([a-f0-9]{64})$/i.exec(topic)?.[1];
    if (v2) hashes.add(v2.toLowerCase());
    if (v1?.length === 40) hashes.add(v1.toLowerCase());
    if (v1?.length === 32) {
      const bits = [...v1.toUpperCase()].map(char => base32.indexOf(char).toString(2).padStart(5, '0')).join('');
      hashes.add(bits.match(/.{4}/g).map(nibble => Number.parseInt(nibble, 2).toString(16)).join(''));
    }
  }
  if (!hashes.size || hashes.size > 2 || new Set([...hashes].map(hash => hash.length)).size !== hashes.size) throw invalid();
  return [...hashes];
}

function validHash(hash) {
  return typeof hash === 'string' && hashPattern.test(hash);
}

function unconfirmed() {
  return new AppError('暂未确认 qBittorrent 任务状态', 504, 'RSS_SUBMIT_UNCONFIRMED');
}

function conflict() {
  return new AppError('qBittorrent 任务归属或分类不一致', 409, 'RSS_TORRENT_CONFLICT');
}

export class RssTorrentService {
  constructor(config, { http } = {}) {
    this.http = http ?? createHttpClient({
      baseUrl: `${config.qbtUrl}api/v2/`,
      headers: { Authorization: `Bearer ${config.qbtKey}` },
      timeoutMs: config.requestTimeoutMs
    });
  }

  async add({ source, category, tag }) {
    rssSourceHashes(source);
    if (typeof category !== 'string' || !category.trim() || /[\r\n\0]/.test(category)
        || typeof tag !== 'string' || !tag || /[,\s\u0000-\u001f\u007f]/u.test(tag)) throw new AppError('RSS 添加参数无效');
    const { status, data } = await this.http('torrents/add', {
      method: 'POST', includeStatus: true,
      form: { urls: source, stopped: true, category, tags: tag, contentLayout: 'Original' }
    }) ?? {};
    const ids = data?.added_torrent_ids;
    if (status === 200 && data?.success_count === 1 && data.failure_count === 0 && data.pending_count === 0 && Array.isArray(ids) && ids.length === 1 && validHash(ids[0])) return ids[0].toLowerCase();
    if (status === 202 && data?.success_count === 0 && data.pending_count === 1 && data.failure_count === 0 && Array.isArray(ids) && !ids.length) return null;
    throw unconfirmed();
  }

  async #find(query) {
    const result = await this.http('torrents/info', { query });
    if (!Array.isArray(result) || result.some(item => !validHash(item?.hash) || typeof item.category !== 'string' || typeof item.tags !== 'string' || typeof item.state !== 'string')) {
      throw new AppError('qBittorrent 种子状态回读无效', 502, 'RSS_TORRENT_INVALID');
    }
    return result.map(torrent => ({
      hash: torrent.hash.toLowerCase(), category: torrent.category,
      savePath: torrent.save_path,
      tags: torrent.tags.split(',').map(tag => tag.trim()).filter(Boolean),
      stopped: stoppedStates.has(torrent.state), active: activeStates.has(torrent.state), state: torrent.state
    }));
  }

  async #files(torrent) {
    let data;
    try { ({ data } = await this.http('torrents/files', { query: { hash: torrent.hash }, includeStatus: true })); }
    catch (error) { if (error?.upstreamStatus === 404) throw unconfirmed(); throw error; }
    const indexes = new Set();
    if (!Array.isArray(data) || !data.every(file => {
      if (!Number.isSafeInteger(file?.index) || file.index < 0 || indexes.has(file.index) || !file.name || typeof file.name !== 'string' || !priorities.has(file.priority)) return false;
      indexes.add(file.index);
      return true;
    })) throw new AppError('qBittorrent 文件优先级回读无效', 502, 'RSS_TORRENT_INVALID');
    return {
      ...torrent,
      files: data.map(({ index, name, priority, progress }) => ({
        index, name, priority, ...(Number.isFinite(progress) && progress >= 0 && progress <= 1 ? { progress, ...(progress === 1 ? { complete: true } : {}) } : {})
      })).sort((a, b) => a.index - b.index)
    };
  }

  async inspect(hashOrHashes) {
    const ids = (Array.isArray(hashOrHashes) ? hashOrHashes : [hashOrHashes]).map(id => typeof id === 'string' ? id.toLowerCase() : id);
    if (!ids.length || !ids.every(validHash)) throw new AppError('种子 hash 无效');
    const [torrent, duplicate] = await this.#find({ hashes: ids.join('|') });
    if (duplicate || (torrent && !ids.includes(torrent.hash))) throw unconfirmed();
    return torrent ? this.#files(torrent) : null;
  }

  async reconcile({ hash, tag, category, hashes }) {
    const [torrent, duplicate] = await this.#find(hash ? { hashes: hash } : { tag });
    if (!torrent) return null;
    if (duplicate || !torrent.tags.includes(tag) || torrent.category !== category || (hash && torrent.hash !== hash)
        || (hashes?.length && !hashes.includes(torrent.hash))) throw conflict();
    return this.#files(torrent);
  }

  matches(job, torrent) {
    const selected = new Set(job.selected);
    const actual = new Map(torrent?.files.map(file => [file.index, file]));
    return Boolean(job.files?.length && selected.size && [...selected].every(index => actual.has(index)) && job.files.length === actual.size && job.files.every(file => {
      const current = actual.get(file.index);
      return current?.name === file.name && (current.priority > 0) === selected.has(file.index);
    }));
  }

  async select(job, torrent) {
    if (!torrent.stopped || torrent.hash !== job.hash || !torrent.tags.includes(job.tag) || torrent.category !== job.category) throw conflict();
    const selected = new Set(job.selected);
    for (const priority of [0, 1]) {
      const ids = torrent.files.filter(file => Number(selected.has(file.index)) === priority && Number(file.priority > 0) !== priority).map(file => file.index);
      if (ids.length) await this.http('torrents/filePrio', { method: 'POST', form: { hash: torrent.hash, id: ids.join('|'), priority }, includeStatus: true });
    }
    const current = await this.reconcile(job);
    if (!current?.stopped || !this.matches(job, current)) throw new AppError('qBittorrent 文件或选集回读不一致', 409, 'RSS_TORRENT_SELECTION');
  }

  start(hash) {
    return this.http('torrents/start', { method: 'POST', form: { hashes: hash }, includeStatus: true });
  }

  remove(hash) {
    if (!validHash(hash)) throw new AppError('种子 hash 无效');
    return this.http('torrents/delete', { method: 'POST', form: { hashes: hash, deleteFiles: true }, includeStatus: true });
  }
}
