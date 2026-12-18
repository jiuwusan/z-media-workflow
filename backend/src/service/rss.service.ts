import { ConflictException, Injectable, NotFoundException, ServiceUnavailableException } from '@nestjs/common';
import type { RssItem } from '../model/rss.model';
import { SystemConfigServiceName } from '../model/system-config.entity';
import { isJsonObject, readRssItems } from '../util/rss-items';
import { SystemConfigService } from './system-config.service';

const preferencesPath = '/api/v2/app/preferences';
const itemsPath = '/api/v2/rss/items?withData=true';
const maxResponseBytes = 16 * 1024 * 1024;
const invalidResponse = 'qBittorrent RSS 响应不符合预期';

type QBittorrentConfig = { baseUrl: string | null; apiKey: string | null };
type RssConnection = { baseUrl: string; apiKey: string; signal: AbortSignal };
type RssMutation = { fields: Record<string, string>; conflict: string };

/** 读取有大小上限的响应，避免文章描述或异常响应无限占用内存。 */
async function readJson(response: Response): Promise<unknown> {
  const reader = response.body?.getReader();
  if (!reader) throw new ServiceUnavailableException(invalidResponse);
  const chunks: Uint8Array[] = [];
  let length = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      length += value.byteLength;
      if (length > maxResponseBytes) {
        await reader.cancel();
        throw new ServiceUnavailableException('qBittorrent RSS 响应过大');
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  try {
    return JSON.parse(Buffer.concat(chunks, length).toString('utf8'));
  } catch {
    throw new ServiceUnavailableException(invalidResponse);
  }
}

@Injectable()
export class RssService {
  private pendingWrite: Promise<void> = Promise.resolve();

  /** 通过现有系统配置服务读取 qBittorrent 地址与 API Key。 */
  constructor(private readonly configs: SystemConfigService) {}

  /** 确认 RSS 已启用后读取订阅和文章，仅查询 qBittorrent 已保存的结果。 */
  async readSnapshot() {
    return { items: await this.readItems(await this.connect()) };
  }

  /** 读取当前根目录订阅和下载分类，不返回 qBittorrent 的保存路径。 */
  async readDownloadSnapshot() {
    const connection = await this.connect();
    const [items, categories] = await Promise.all([
      this.readItems(connection),
      this.requestUpstream(connection, '/api/v2/torrents/categories'),
    ]);
    if (!isJsonObject(categories) || !Object.values(categories).every(value => isJsonObject(value) && typeof value.name === 'string')) {
      throw new ServiceUnavailableException('qBittorrent 下载分类响应不符合预期');
    }
    return { items, categories: Object.keys(categories) };
  }

  /** 以订阅地址作为 qBittorrent 根目录订阅名称。 */
  addFeed(url: string) {
    return this.mutate('addFeed', { url, path: url }, '订阅地址或名称已存在');
  }

  /** 在 qBittorrent 中修改原订阅地址。 */
  setFeedUrl(name: string, url: string) {
    return this.mutate('setFeedURL', { path: name, url }, '订阅不存在或新地址已被使用');
  }

  /** 重新核对根目录订阅存在后再删除。 */
  removeFeed(name: string) {
    return this.mutate('removeItem', { path: name }, '订阅已发生变更，请刷新列表后重试', async connection => {
      await this.requireFeed(connection, name);
    });
  }

  /** 核对订阅及可选文章 ID，再将单篇文章或整个订阅标为已读。 */
  markAsRead(name: string, articleId?: string) {
    const fields: Record<string, string> = articleId === undefined
      ? { itemPath: name }
      : { itemPath: name, articleId };
    return this.mutate('markAsRead', fields, '标记已读失败，请刷新列表后重试', async connection => {
      const item = await this.requireFeed(connection, name);
      if (articleId !== undefined && !item.articles.some(article => article.id === articleId)) {
        throw new NotFoundException('RSS 文章不存在');
      }
    });
  }

  /** 顺序执行工具箱发起的写入，防止订阅存在性检查与其他写入交错。 */
  private mutate(
    action: 'addFeed' | 'setFeedURL' | 'removeItem' | 'markAsRead',
    fields: Record<string, string>,
    conflict: string,
    check?: (connection: RssConnection) => Promise<void>,
  ): Promise<void> {
    const result = this.pendingWrite.then(async () => {
      const connection = await this.connect();
      await check?.(connection);
      await this.requestUpstream(connection, `/api/v2/rss/${action}`, { fields, conflict });
    });
    this.pendingWrite = result.catch(() => undefined);
    return result;
  }

  /** 获取本次操作的上游地址和鉴权信息，并确认 RSS 处理已开启。 */
  private async connect(): Promise<RssConnection> {
    const config = await this.configs.get<QBittorrentConfig>(`integration.${SystemConfigServiceName.QBittorrent}`);
    if (!config?.baseUrl || !config.apiKey) {
      throw new ServiceUnavailableException('请先配置 qBittorrent 服务地址与 API Key');
    }

    const connection = { baseUrl: config.baseUrl.replace(/\/+$/, ''), apiKey: config.apiKey, signal: AbortSignal.timeout(5000) };
    const preferences = await this.requestUpstream(connection, preferencesPath);
    if (!isJsonObject(preferences) || typeof preferences.rss_processing_enabled !== 'boolean') {
      throw new ServiceUnavailableException(invalidResponse);
    }
    if (!preferences.rss_processing_enabled) {
      throw new ServiceUnavailableException('qBittorrent 未启用 RSS 处理');
    }
    return connection;
  }

  /** 读取并校验 qBittorrent 当前保存的根目录订阅和文章。 */
  private async readItems(connection: RssConnection): Promise<RssItem[]> {
    const payload = await this.requestUpstream(connection, itemsPath);
    try {
      return readRssItems(payload);
    } catch {
      throw new ServiceUnavailableException(invalidResponse);
    }
  }

  /** 按名称重新核对目标是否为现有根目录订阅。 */
  private async requireFeed(connection: RssConnection, name: string): Promise<RssItem> {
    const feed = (await this.readItems(connection)).find(item => item.name === name);
    if (!feed) throw new NotFoundException('RSS 订阅不存在');
    return feed;
  }

  /** 调用固定的 qBittorrent 路径，保留路径前缀且不向重定向目标发送凭据。 */
  private async requestUpstream(
    { baseUrl, apiKey, signal }: RssConnection,
    path: string,
    mutation?: RssMutation,
  ): Promise<unknown> {
    try {
      const response = await fetch(baseUrl + path, {
        method: mutation ? 'POST' : 'GET',
        headers: { Authorization: `Bearer ${apiKey}` },
        body: mutation ? new URLSearchParams(mutation.fields) : undefined,
        redirect: 'manual',
        signal,
      });
      if (response.ok && !mutation) return await readJson(response);

      await response.body?.cancel();
      if (response.ok) return;
      // 上游冲突内容可能包含私有订阅地址，使用固定的操作提示。
      if (response.status === 409 && mutation) throw new ConflictException(mutation.conflict);
      if (response.status === 401 || response.status === 403) {
        throw new ServiceUnavailableException('qBittorrent 鉴权失败，请检查 API Key');
      }
      if (response.status >= 300 && response.status < 400) {
        throw new ServiceUnavailableException('qBittorrent 返回重定向，请检查服务地址及路径前缀');
      }
      throw new ServiceUnavailableException(`qBittorrent 返回 HTTP ${response.status}`);
    } catch (error) {
      if (error instanceof ServiceUnavailableException || error instanceof ConflictException) throw error;
      throw new ServiceUnavailableException(
        signal.aborted ? '连接 qBittorrent 超时' : '无法连接 qBittorrent，请检查地址和网络',
      );
    }
  }
}
