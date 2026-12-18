import { Injectable, Logger, OnApplicationBootstrap, OnApplicationShutdown } from '@nestjs/common';
import { defaultScanIntervalMinutes, rssDownloadConfigName } from '../model/rss-media.model';
import type { RssDownloadSettings } from '../model/rss-download-preferences.model';
import { maxScanIntervalMinutes } from '../util/rss-download-match';
import { RssDownloadMatchService } from './rss-download-match.service';
import { SystemConfigService } from './system-config.service';

@Injectable()
export class RssDownloadScanService implements OnApplicationBootstrap, OnApplicationShutdown {
  private readonly logger = new Logger(RssDownloadScanService.name);
  private timer?: NodeJS.Timeout;
  private active?: ReturnType<RssDownloadMatchService['scan']>;
  private stopped = false;

  /** 注入配置服务和正式匹配流程。 */
  constructor(private readonly configs: SystemConfigService, private readonly matches: RssDownloadMatchService) {}

  /** 启动周期扫描，不阻塞 HTTP 服务。 */
  onApplicationBootstrap(): void {
    void this.schedule();
  }

  /** 应用停止时取消计时器并停止新的一轮匹配。 */
  onApplicationShutdown(): void {
    this.stopped = true;
    clearTimeout(this.timer);
  }

  /** 当前进程内重复触发共享同一轮匹配。 */
  scan() {
    this.active ??= this.matches.scan(() => this.stopped).finally(() => { this.active = undefined; });
    return this.active;
  }

  /** 每轮完成后重新读取最新扫描间隔。 */
  private async schedule(): Promise<void> {
    let minutes = defaultScanIntervalMinutes;
    try {
      const settings = await this.configs.get<RssDownloadSettings>(rssDownloadConfigName);
      const configured = settings?.scanIntervalMinutes;
      if (typeof configured === 'number' && Number.isInteger(configured) && configured > 0 && configured <= maxScanIntervalMinutes) minutes = configured;
    } catch {
      this.logger.warn('无法读取 RSS 下载扫描配置，将按默认间隔重试');
    }
    if (this.stopped) return;
    this.timer = setTimeout(() => { void this.runScheduled(); }, minutes * 60000).unref();
  }

  /** 后台执行一轮匹配，并避免记录标题、订阅地址等私有数据。 */
  private async runScheduled(): Promise<void> {
    try {
      const result = await this.scan();
      if (result.failed) this.logger.warn('RSS 下载扫描存在失败文章，下一轮重试');
    } catch {
      this.logger.warn('RSS 下载扫描暂不可用，将在下一轮重试');
    } finally {
      if (!this.stopped) await this.schedule();
    }
  }
}
