import { Injectable, ServiceUnavailableException } from '@nestjs/common';
import type { QBittorrentQueueFile, QBittorrentQueueTorrent } from '../model/rss-download-queue.model';
import { SystemConfigServiceName } from '../model/system-config.entity';
import { isJsonObject } from '../util/rss-items';
import { hasRssTorrent } from '../util/rss-download-match';
import { detectRssCallbackHost } from '../util/rss-notification';
import type { RssNotificationPreferences } from '../util/rss-notification';
import { SystemConfigService } from './system-config.service';

type QBittorrentConfig = { baseUrl: string | null; apiKey: string | null };
const qbInfiniteEtaSeconds = 8_640_000;

/** qBittorrent 明确拒绝添加时，队列可以在间隔后重试。 */
export class QBittorrentAddRejected extends Error {}

/** qBittorrent 明确拒绝重命名（如路径冲突或非法）时，调用方可按策略降级保留原目录。 */
export class QBittorrentRenameRejected extends Error {}

export class QBittorrentDownloadClient {
  /** 连接系统配置中的 qBittorrent。 */
  constructor(private readonly baseUrl: string, private readonly apiKey: string) {}

  /** 仅在后端读取用于比较和写回的四项 qBittorrent 设置。 */
  async notificationPreferences(): Promise<RssNotificationPreferences> {
    const data = await this.json('/app/preferences');
    if (!isJsonObject(data) || typeof data.autorun_on_torrent_added_enabled !== 'boolean'
        || typeof data.autorun_on_torrent_added_program !== 'string' || typeof data.autorun_enabled !== 'boolean'
        || typeof data.autorun_program !== 'string') {
      throw new ServiceUnavailableException('qBittorrent 通知配置响应异常');
    }
    return {
      autorun_on_torrent_added_enabled: data.autorun_on_torrent_added_enabled,
      autorun_on_torrent_added_program: data.autorun_on_torrent_added_program,
      autorun_enabled: data.autorun_enabled,
      autorun_program: data.autorun_program,
    };
  }

  /** 仅写入调用者提供的通知字段，其他 qBittorrent 配置由上游保留。 */
  async saveNotificationPreferences(patch: Partial<RssNotificationPreferences>): Promise<void> {
    const response = await this.request('/app/setPreferences', new URLSearchParams({ json: JSON.stringify(patch) }));
    await response.body?.cancel();
  }

  /** 以当前配置的 qBittorrent 地址识别工具箱本机出口。 */
  detectNotificationHost() {
    return detectRssCallbackHost(this.baseUrl);
  }

  /** 查询分类名，不返回分类路径。 */
  async categories(): Promise<string[]> {
    const value = await this.json('/torrents/categories');
    if (!isJsonObject(value)) throw new ServiceUnavailableException('qBittorrent 分类响应异常');
    return Object.keys(value);
  }

  /** 读取单个任务的唯一标记或已知哈希，并附带可供实时进度展示的速率与体积字段。 */
  async torrents(filter: { tag?: string; hashes?: string } = {}): Promise<QBittorrentQueueTorrent[]> {
    const value = await this.json('/torrents/info?' + new URLSearchParams(filter));
    if (!Array.isArray(value)) throw new ServiceUnavailableException('qBittorrent 任务响应异常');
    return value.map(item => {
      if (!isJsonObject(item) || typeof item.hash !== 'string' || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/iu.test(item.hash)
          || typeof item.state !== 'string' || typeof item.category !== 'string' || typeof item.tags !== 'string') {
        throw new ServiceUnavailableException('qBittorrent 任务响应异常');
      }
      const progress = typeof item.progress === 'number' && item.progress >= 0 && item.progress <= 1 ? item.progress : null;
      const size = typeof item.size === 'number' && Number.isFinite(item.size) && item.size >= 0 ? item.size : undefined;
      const amountLeft = typeof item.amount_left === 'number' && Number.isFinite(item.amount_left) && item.amount_left >= 0
        ? item.amount_left : undefined;
      const dlSpeed = typeof item.dlspeed === 'number' && Number.isFinite(item.dlspeed) && item.dlspeed >= 0
        ? item.dlspeed : undefined;
      // qBittorrent 用 8640000 表示无穷大 ETA，负值或非有限数同样视为未知。
      const eta = typeof item.eta === 'number' && Number.isFinite(item.eta)
        ? (item.eta >= 0 && item.eta < qbInfiniteEtaSeconds ? Math.trunc(item.eta) : null)
        : undefined;
      return { hash: item.hash.toLowerCase(), state: item.state, category: item.category, tags: item.tags.split(',').map(tag => tag.trim()).filter(Boolean),
        progress, ...(size !== undefined ? { size } : {}), ...(amountLeft !== undefined ? { amountLeft } : {}),
        ...(dlSpeed !== undefined ? { dlSpeed } : {}), ...(eta !== undefined ? { eta } : {}),
        ...(typeof item.name === 'string' ? { name: item.name } : {}),
        ...(typeof item.auto_tmm === 'boolean' ? { autoTmm: item.auto_tmm } : {}),
        contentPath: typeof item.content_path === 'string' ? item.content_path : undefined,
        savePath: typeof item.save_path === 'string' ? item.save_path : undefined,
        downloadPath: typeof item.download_path === 'string' ? item.download_path : undefined };
    });
  }

  /** 验证 qBittorrent 支持停止添加；验证过的版本允许磁力链接仅先接收元数据。 */
  async addMode(isMagnet: boolean): Promise<'stopped' | 'metadata'> {
    const version = (await (await this.request('/app/version')).text()).trim();
    const match = /^v?(\d+)\.(\d+)\.(\d+)/u.exec(version);
    if (!match || Number(match[1]) < 5) throw new ServiceUnavailableException('qBittorrent 版本不支持停止添加');
    const [, major, minor, patch] = match.map(Number);
    return isMagnet && (major > 5 || minor > 2 || (minor === 2 && patch >= 3)) ? 'metadata' : 'stopped';
  }

  /** 仅将原始地址提交给 qBittorrent，添加时不启动正文下载。 */
  async add(url: string, category: string, tag: string, mode: 'stopped' | 'metadata'): Promise<string | null> {
    if (!hasRssTorrent({ torrentURL: url })) throw new QBittorrentAddRejected('种子地址无效');
    const form = new FormData();
    const fields = {
      urls: url, category, tags: tag, autoTMM: 'true',
      stopped: mode === 'metadata' ? 'false' : 'true',
      stopCondition: mode === 'metadata' ? 'MetadataReceived' : 'None',
    };
    for (const [name, value] of Object.entries(fields)) form.set(name, value);
    const response = await this.request('/torrents/add', form, [409]);
    const body = (await response.text()).trim();
    if (body === 'Fails.' || response.status === 409) throw new QBittorrentAddRejected('qBittorrent 明确拒绝添加种子');
    if (body === 'Ok.') return null;
    let result: unknown;
    try { result = JSON.parse(body); } catch { /* 保留未知结果，交由队列通过标签回查。 */ }
    if (isJsonObject(result) && Array.isArray(result.added_torrent_ids) && result.failure_count === 0
        && ((result.success_count === 1 && result.pending_count === 0 && result.added_torrent_ids.length === 1)
          || (result.pending_count === 1 && result.success_count === 0 && result.added_torrent_ids.length === 0))) {
      const [id] = result.added_torrent_ids;
      return typeof id === 'string' && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/iu.test(id) ? id.toLowerCase() : null;
    }
    throw new ServiceUnavailableException('qBittorrent 添加响应不明确');
  }

  /** 为已核对的种子哈希添加一个订阅标签。 */
  async addTag(hash: string, tag: string): Promise<void> {
    const response = await this.request('/torrents/addTags', new URLSearchParams({ hashes: hash, tags: tag }));
    await response.body?.cancel();
  }

  /** 确认临时标签已从全局标签列表移除。 */
  async tags(): Promise<string[]> {
    const value = await this.json('/torrents/tags');
    if (!Array.isArray(value) || value.some(tag => typeof tag !== 'string')) throw new ServiceUnavailableException('qBittorrent 标签响应异常');
    return value;
  }

  /** 清理本次生成的临时标签，同时移除全局标签条目。 */
  async deleteTemporaryTag(tag: string): Promise<void> {
    if (!/^rss-[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u.test(tag)) {
      throw new ServiceUnavailableException('qBittorrent 临时标签格式异常');
    }
    const response = await this.request('/torrents/deleteTags', new URLSearchParams({ tags: tag }));
    await response.body?.cancel();
  }

  /** 读取文件索引与下载优先级，元数据尚未到达时返回空列表。 */
  async files(hash: string): Promise<QBittorrentQueueFile[]> {
    const response = await this.request('/torrents/files?' + new URLSearchParams({ hash }), undefined, [404, 409]);
    if (!response.ok) {
      await response.body?.cancel();
      return [];
    }
    const value: unknown = await response.json();
    if (!Array.isArray(value)) throw new ServiceUnavailableException('qBittorrent 文件清单响应异常');
    return value.map(item => {
      if (!isJsonObject(item) || typeof item.index !== 'number' || !Number.isSafeInteger(item.index) || item.index < 0
          || typeof item.name !== 'string' || !item.name || typeof item.priority !== 'number' || ![0, 1, 4, 6, 7].includes(item.priority)) {
        throw new ServiceUnavailableException('qBittorrent 文件清单响应异常');
      }
      return { index: item.index, name: item.name, priority: item.priority,
        progress: typeof item.progress === 'number' && item.progress >= 0 && item.progress <= 1 ? item.progress : undefined };
    });
  }

  /** 重命名种子内部目录，HTTP 400/409 视为明确拒绝。 */
  async renameFolder(hash: string, oldPath: string, newPath: string): Promise<void> {
    const response = await this.request('/torrents/renameFolder', new URLSearchParams({ hash, oldPath, newPath }), [400, 409]);
    await response.body?.cancel();
    if (!response.ok) throw new QBittorrentRenameRejected('qBittorrent 拒绝重命名目录（HTTP ' + response.status + '）');
  }

  /** 重命名或移动种子内部单个文件，HTTP 400/409 视为明确拒绝。 */
  async renameFile(hash: string, oldPath: string, newPath: string): Promise<void> {
    const response = await this.request('/torrents/renameFile', new URLSearchParams({ hash, oldPath, newPath }), [400, 409]);
    await response.body?.cancel();
    if (!response.ok) throw new QBittorrentRenameRejected('qBittorrent 拒绝重命名文件（HTTP ' + response.status + '）');
  }

  /** 分批修改预先校验过的文件索引，避免超长请求。 */
  async setPriority(hash: string, indexes: number[], priority: 0 | 1): Promise<void> {
    for (let offset = 0; offset < indexes.length; offset += 500) {
      const response = await this.request('/torrents/filePrio', new URLSearchParams({
        hash, id: indexes.slice(offset, offset + 500).join('|'), priority: String(priority),
      }));
      await response.body?.cancel();
    }
  }

  /** 启动已核对优先级的受管任务。 */
  async start(hash: string): Promise<void> {
    const response = await this.request('/torrents/start', new URLSearchParams({ hashes: hash }));
    await response.body?.cancel();
  }

  /** 暂停处于异常运行状态的受管任务。 */
  async stop(hash: string): Promise<void> {
    const response = await this.request('/torrents/stop', new URLSearchParams({ hashes: hash }));
    await response.body?.cancel();
  }

  /** 批量开启或关闭种子的自动 Torrent 管理（Auto TMM）。 */
  async setAutoManagement(hashes: string | string[], enable = true): Promise<void> {
    const list = [...new Set((Array.isArray(hashes) ? hashes : [hashes]).map(hash => hash.trim().toLowerCase()).filter(Boolean))];
    if (!list.length) return;
    for (let offset = 0; offset < list.length; offset += 200) {
      const response = await this.request('/torrents/setAutoManagement', new URLSearchParams({
        hashes: list.slice(offset, offset + 200).join('|'),
        enable: enable ? 'true' : 'false',
      }));
      await response.body?.cancel();
    }
  }

  /** 批量修改种子的 qBittorrent 保存分类（配合 Auto TMM 自动触发保存路径移动）。 */
  async setCategory(hashes: string | string[], category: string): Promise<void> {
    const list = [...new Set((Array.isArray(hashes) ? hashes : [hashes]).map(hash => hash.trim().toLowerCase()).filter(Boolean))];
    if (!list.length) return;
    for (let offset = 0; offset < list.length; offset += 200) {
      const response = await this.request('/torrents/setCategory', new URLSearchParams({
        hashes: list.slice(offset, offset + 200).join('|'),
        category,
      }));
      await response.body?.cancel();
    }
  }

  /** 仅删除已经由替换流程核验过的一个任务和其文件。 */
  async deleteTorrentWithFiles(hash: string): Promise<void> {
    if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u.test(hash)) throw new ServiceUnavailableException('无效的清理任务哈希');
    const response = await this.request('/torrents/delete', new URLSearchParams({ hashes: hash, deleteFiles: 'true' }));
    await response.body?.cancel();
  }

  /** 读取固定 qBittorrent API 路径返回的 JSON。 */
  private async json(path: string): Promise<unknown> {
    return (await this.request(path)).json();
  }

  /** 固定请求 Web API 地址，拒绝重定向并限制等待时间。 */
  private async request(path: string, body?: FormData | URLSearchParams, allow: number[] = []): Promise<Response> {
    let response: Response;
    try {
      response = await fetch(this.baseUrl + '/api/v2' + path, {
        method: body ? 'POST' : 'GET', body, headers: { Authorization: 'Bearer ' + this.apiKey },
        redirect: 'error', signal: AbortSignal.timeout(5000),
      });
    } catch {
      throw new ServiceUnavailableException('qBittorrent 连接失败或超时');
    }
    if (response.ok || allow.includes(response.status)) return response;
    await response.body?.cancel().catch(() => undefined);
    throw new ServiceUnavailableException('qBittorrent 返回 HTTP ' + response.status);
  }
}

@Injectable()
export class QBittorrentDownloadService {
  /** 使用现有系统配置服务读取 qBittorrent 连接。 */
  constructor(private readonly configs: SystemConfigService) {}

  /** 建立绑定到当前地址的下载 API 客户端。 */
  async connect(): Promise<QBittorrentDownloadClient> {
    const config = await this.configs.get<QBittorrentConfig>('integration.' + SystemConfigServiceName.QBittorrent);
    if (!config?.baseUrl || !config.apiKey) throw new ServiceUnavailableException('请先配置 qBittorrent 服务地址与 API Key');
    return new QBittorrentDownloadClient(config.baseUrl.replace(/\/+$/, ''), config.apiKey);
  }
}
