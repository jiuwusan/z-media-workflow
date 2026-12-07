import {
  BadGatewayException,
  BadRequestException,
  ConflictException,
  GatewayTimeoutException,
  Injectable,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { SettingsRepository } from '../persistence/settings.repository';
import { isRecord, readRssFeeds, webUrl } from '../util/rss-items';

type QbittorrentConnection = { url: URL; apiKey: string };
type RssAction = 'addFeed' | 'removeItem' | 'refreshItem';
const REQUEST_TIMEOUT = 5000;

@Injectable()
export class SubscriptionsService {
  constructor(private readonly settings: SettingsRepository) {}

  async list() {
    const connection = await this.getConnection();
    return { feeds: await this.getFeeds(connection, true) };
  }

  async add(url: string, path?: string): Promise<void> {
    const connection = await this.getConnection();
    const form = new URLSearchParams({ url });
    if (path) {
      form.set('path', path);
    }
    await this.request(connection, 'addFeed', form);
  }

  async refresh(path: string): Promise<void> {
    await this.updateFeed(path, 'refreshItem');
  }

  async remove(path: string): Promise<void> {
    await this.updateFeed(path, 'removeItem');
  }

  private async updateFeed(path: string, action: 'refreshItem' | 'removeItem'): Promise<void> {
    const connection = await this.getConnection();
    const feeds = await this.getFeeds(connection, false);
    if (!feeds.some((feed) => feed.path === path)) {
      throw new NotFoundException('订阅源不存在，请重新读取列表');
    }

    const parameter = action === 'refreshItem' ? 'itemPath' : 'path';
    await this.request(connection, action, new URLSearchParams({ [parameter]: path }));
  }

  private async getFeeds(connection: QbittorrentConnection, withData: boolean) {
    const items = await this.request(connection, 'items', new URLSearchParams({ withData: String(withData) }));
    if (!isRecord(items)) {
      throw new BadGatewayException('qBittorrent 返回了无效的订阅数据');
    }
    return readRssFeeds(items);
  }

  private async getConnection(): Promise<QbittorrentConnection> {
    const [setting] = await this.settings.read(['qbittorrent']).catch(() => {
      throw new ServiceUnavailableException('暂时无法读取 qBittorrent 配置');
    });
    const url = webUrl(setting?.value?.url);
    const apiKey = setting?.value?.apiKey;
    if (!url || url.search || url.hash || typeof apiKey !== 'string' || !apiKey.trim()) {
      throw new ServiceUnavailableException('请先在「配置」中保存 qBittorrent 地址和 API Key');
    }
    url.pathname = url.pathname.replace(/\/+$/, '') + '/';
    return { url, apiKey };
  }

  private async request(connection: QbittorrentConnection, action: RssAction | 'items', params: URLSearchParams): Promise<unknown> {
    const target = new URL('api/v2/rss/' + action, connection.url);
    const reading = action === 'items';
    if (reading) {
      target.search = params.toString();
    }

    const timeout = AbortSignal.timeout(REQUEST_TIMEOUT);
    let response: Response;
    try {
      response = await fetch(target, {
        method: reading ? 'GET' : 'POST',
        headers: { Authorization: 'Bearer ' + connection.apiKey },
        body: reading ? undefined : params,
        redirect: 'error',
        signal: timeout,
      });
    } catch {
      if (timeout.aborted) {
        throw new GatewayTimeoutException('qBittorrent 响应超时，请稍后重试');
      }
      throw new BadGatewayException('暂时无法连接 qBittorrent');
    }

    if (!response.ok || !reading) {
      await response.body?.cancel().catch(() => undefined);
      if (response.ok) {
        return;
      }
      if (response.status === 401 || response.status === 403) {
        throw new BadGatewayException('qBittorrent 拒绝访问，请检查 API Key');
      }
      if (!reading && response.status === 409) {
        throw new ConflictException('qBittorrent 拒绝了此次订阅操作，请检查地址或路径是否冲突');
      }
      if (!reading && response.status === 400) {
        throw new BadRequestException('qBittorrent 拒绝了订阅地址或路径');
      }
      throw new BadGatewayException('qBittorrent 暂时无法处理订阅请求');
    }

    try {
      return await response.json();
    } catch {
      if (timeout.aborted) {
        throw new GatewayTimeoutException('qBittorrent 响应超时，请稍后重试');
      }
      throw new BadGatewayException('qBittorrent 返回了无效的订阅数据');
    }
  }
}
