import { createHttpClient } from '../gateway/http.js';
import { AppError } from '../util/error.js';
import { sleep } from '../util/timing.js';

const hashPattern = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i;
const magnetTopic = /^urn:(?:btih:(?:[a-f0-9]{40}|[a-z2-7]{32})|btmh:1220[a-f0-9]{64})$/i;
const stoppedStates = new Set(['stoppedDL', 'stoppedUP']);
const activeStates = new Set(['downloading', 'uploading', 'stalledDL', 'stalledUP', 'queuedDL', 'queuedUP', 'checkingDL', 'checkingUP', 'forcedDL', 'forcedUP']);
const priorities = new Set([0, 1, 6, 7]);

function validHash(hash) {
  return typeof hash === 'string' && hashPattern.test(hash);
}

function validateSource(source) {
  const invalid = () => new AppError('RSS 下载链接无效', 400, 'RSS_INVALID_SOURCE');
  if (typeof source !== 'string' || !source.isWellFormed() || /[\s\u0000-\u001f\u007f\\]/u.test(source)) throw invalid();
  let url;
  try { url = new URL(source); } catch { throw invalid(); }
  if (/^https?:\/\/[^/]/i.test(source) && url.hostname && !url.username && !url.password) return;
  if (/^magnet:\?/i.test(source) && url.searchParams.getAll('xt').some(topic => magnetTopic.test(topic))) return;
  throw invalid();
}

function validFile(file) {
  return Number.isSafeInteger(file?.index) && file.index >= 0 && typeof file.name === 'string' && file.name.length > 0;
}

function orderedFiles(files) {
  if (!Array.isArray(files) || !files.every(validFile)) return null;
  const ordered = [...files].sort((left, right) => left.index - right.index);
  return ordered.every((file, index) => file.index === index) ? ordered : null;
}

function sameFiles(expected, actual) {
  return expected.length === actual.length && expected.every((file, index) => file.name === actual[index].name);
}

function unconfirmed() {
  return new AppError('暂未确认 qBittorrent 选集提交结果', 504, 'RSS_SUBMIT_UNCONFIRMED');
}

function conflict() {
  return new AppError('qBittorrent 已存在其他任务或分类不一致', 409, 'RSS_TORRENT_CONFLICT');
}

function requireCurrentRule(job) {
  if (job.shouldStart && !job.shouldStart()) throw new AppError('规则已暂停或修改', 409, 'RSS_RULE_CHANGED');
}

function checkSelection(torrent, expected, { category, tag }) {
  if (!torrent.tags.includes(tag)) throw conflict();
  if (torrent.category !== category) throw torrent.stopped ? conflict() : unconfirmed();
  if (!sameFiles(expected, torrent.files) || expected.some((file, index) => (file.priority === 0) !== (torrent.files[index].priority === 0))) {
    if (!torrent.stopped) throw unconfirmed();
    throw new AppError('qBittorrent 文件清单或下载优先级回读不一致', 409, 'RSS_TORRENT_SELECTION');
  }
}

export class RssTorrentService {
  constructor(config, { http } = {}) {
    this.http = http ?? createHttpClient({
      baseUrl: `${config.qbtUrl}api/v2/`,
      headers: { Authorization: `Bearer ${config.qbtKey}` },
      timeoutMs: config.requestTimeoutMs
    });
  }

  async #metadata(source) {
    validateSource(source);
    let response;
    try {
      // qBittorrent 5.2.3 percent-decodes this argument after normal HTTP parameter decoding.
      response = await this.http('torrents/fetchMetadata', { method: 'POST', form: { source: encodeURIComponent(source) }, includeStatus: true });
    } catch (error) {
      if ([400, 415, 422].includes(error?.upstreamStatus)) throw new AppError('qBittorrent 无法读取 RSS 种子元数据', 422, 'RSS_METADATA_REJECTED');
      if ([404, 405, 501].includes(error?.upstreamStatus)) throw new AppError('qBittorrent 不支持读取种子元数据', 422, 'RSS_METADATA_UNSUPPORTED');
      if ([401, 403].includes(error?.upstreamStatus)) throw new AppError('无法访问 qBittorrent 种子元数据接口', 403, 'RSS_METADATA_INACCESSIBLE');
      throw new AppError('读取 qBittorrent 种子元数据失败', 502, 'RSS_METADATA_FAILED');
    }
    if (response?.status === 202) throw new AppError('qBittorrent 种子元数据仍在获取，请稍后重试', 504, 'RSS_METADATA_PENDING');
    const data = response?.data;
    const files = Array.isArray(data?.info?.files) && orderedFiles(data.info.files.map((file, index) => ({ index, name: file?.path })));
    if (response?.status !== 200 || !validHash(data?.hash) || !files?.length) throw new AppError('qBittorrent 种子元数据响应无效', 502, 'RSS_METADATA_INVALID');
    const hash = data.hash.toLowerCase();
    const hashes = [...new Set([hash, data.infohash_v1, data.infohash_v2].filter(validHash).map(value => value.toLowerCase()))];
    return { hash, hashes, files };
  }

  async metadata(source) {
    const { hash, hashes, files } = await this.#metadata(source);
    return { hash, files, ...(hashes.length > 1 ? { hashes } : {}) };
  }

  async #find(hashes) {
    const result = await this.http('torrents/info', { query: { hashes: hashes.join('|') } });
    if (!Array.isArray(result) || result.length > hashes.length || result.some(item => !validHash(item?.hash) || !hashes.includes(item.hash.toLowerCase()))) {
      throw new AppError('qBittorrent 种子状态回读无效', 502, 'RSS_TORRENT_INVALID');
    }
    return result;
  }

  async inspect(hashOrHashes) {
    const ids = Array.isArray(hashOrHashes) ? hashOrHashes : [hashOrHashes];
    if (!ids.length || !ids.every(validHash)) throw new AppError('种子 hash 无效');
    const [torrent, duplicate] = await this.#find(ids.map(id => id.toLowerCase()));
    if (duplicate) throw unconfirmed();
    if (!torrent) return null;
    const hash = torrent.hash.toLowerCase();
    if (typeof torrent.category !== 'string' || typeof torrent.tags !== 'string' || typeof torrent.state !== 'string') {
      throw new AppError('qBittorrent 种子状态回读无效', 502, 'RSS_TORRENT_INVALID');
    }
    let data;
    try { ({ data } = await this.http('torrents/files', { query: { hash }, includeStatus: true })); }
    catch (error) { if (error?.upstreamStatus === 404) throw unconfirmed(); throw error; }
    const files = orderedFiles(data);
    if (!files || !files.every(file => priorities.has(file.priority))) throw new AppError('qBittorrent 文件优先级回读无效', 502, 'RSS_TORRENT_INVALID');
    return {
      hash, category: torrent.category, tags: torrent.tags.split(',').map(tag => tag.trim()).filter(Boolean),
      stopped: stoppedStates.has(torrent.state), state: torrent.state,
      files: files.map(({ index, name, priority, progress }) => {
        const file = { index, name, priority };
        if (Number.isFinite(progress) && progress >= 0 && progress <= 1) {
          file.progress = progress;
          file.complete = progress === 1;
        }
        return file;
      })
    };
  }

  async #confirm(hash, accept) {
    for (let attempt = 0; attempt < 5; attempt++) {
      const torrent = await this.inspect(hash);
      if (torrent && accept(torrent)) return torrent;
      if (attempt < 4) await sleep(200);
    }
    throw unconfirmed();
  }

  async #add(job, expected) {
    const { source, hash, category, tag } = job;
    const metadata = await this.#metadata(source);
    if (metadata.hash !== hash || !sameFiles(expected, metadata.files)) throw new AppError('RSS 种子元数据已变化', 409, 'RSS_METADATA_CHANGED');
    const categories = await this.http('torrents/categories');
    if (!categories || typeof categories !== 'object' || Array.isArray(categories)) throw new AppError('qBittorrent 分类回读无效', 502);
    if (!Object.hasOwn(categories, category)) throw new AppError('qBittorrent 下载分类已不存在', 409, 'RSS_CATEGORY_MISSING');
    const existing = await this.#find(metadata.hashes);
    if (existing.length) {
      if (existing.length !== 1 || existing[0].hash.toLowerCase() !== hash) throw conflict();
      const torrent = await this.inspect(hash);
      if (!torrent) throw unconfirmed();
      return torrent;
    }
    requireCurrentRule(job);
    let response;
    try {
      response = await this.http('torrents/add', {
        method: 'POST', includeStatus: true,
        form: { urls: source, stopped: true, category, tags: tag, filePriorities: expected.map(file => file.priority).join(','), contentLayout: 'Original' }
      });
    } catch (error) {
      if (error.upstreamStatus === 409) throw conflict();
      if ([400, 415, 422].includes(error.upstreamStatus)) throw new AppError('qBittorrent 拒绝了选集提交', 422, 'RSS_TORRENT_REJECTED');
      throw unconfirmed();
    }
    const { status, data } = response ?? {};
    if (status !== 200 || data?.success_count !== 1 || data.failure_count !== 0 || data.pending_count !== 0
        || !Array.isArray(data.added_torrent_ids) || data.added_torrent_ids.length !== 1
        || !validHash(data.added_torrent_ids[0]) || data.added_torrent_ids[0].toLowerCase() !== hash) throw unconfirmed();
    return this.#confirm(hash, torrent => torrent.state !== 'checkingResumeData');
  }

  async submit(job) {
    const { source, selected, category, tag } = job;
    validateSource(source);
    const files = orderedFiles(job.files);
    const indexes = new Set(Array.isArray(selected) ? selected : []);
    if (!validHash(job.hash) || !files?.length || !indexes.size || [...indexes].some(index => !Number.isSafeInteger(index) || index < 0 || index >= files.length)
        || typeof category !== 'string' || !category.trim() || /[\r\n\0]/.test(category)
        || typeof tag !== 'string' || !tag || /[,\s\u0000-\u001f\u007f]/u.test(tag)) throw new AppError('RSS 选集提交参数无效');
    const hash = job.hash.toLowerCase();
    const expected = files.map(file => ({ ...file, priority: indexes.has(file.index) ? 1 : 0 }));
    const existing = await this.inspect(hash);
    const torrent = existing ?? await this.#add({ ...job, hash }, expected);
    checkSelection(torrent, expected, job);
    if (!torrent.stopped) {
      if (existing && activeStates.has(torrent.state)) return;
      throw unconfirmed();
    }
    requireCurrentRule(job);
    try {
      await this.http('torrents/start', { method: 'POST', form: { hashes: hash } });
      await this.#confirm(hash, current => {
        checkSelection(current, expected, job);
        return activeStates.has(current.state);
      });
    } catch { throw unconfirmed(); }
  }

  async confirmed(job) {
    const torrent = await this.inspect(job.hash);
    if (!torrent) return 'absent';
    if (!activeStates.has(torrent.state)) return 'pending';
    const selected = new Set(job.selected);
    const expected = orderedFiles(job.files)?.map(file => ({ ...file, priority: selected.has(file.index) ? 1 : 0 }));
    if (!expected?.length) throw unconfirmed();
    checkSelection(torrent, expected, job);
    return 'accepted';
  }
}
