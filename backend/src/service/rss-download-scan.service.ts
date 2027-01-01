import { Injectable, Logger, OnApplicationBootstrap, OnApplicationShutdown, OnModuleInit, Optional } from '@nestjs/common';
import { defaultScanIntervalMinutes, rssDownloadConfigName } from '../model/rss-media.model';
import type { RssDownloadSettings } from '../model/rss-download-preferences.model';
import { intervalMinutesToCron } from '../util/cron';
import { defaultRssDownloadSettings, maxScanIntervalMinutes } from '../util/rss-download-match';
import { RssDownloadMatchService } from './rss-download-match.service';
import { ScheduledTaskService } from './scheduled-task.service';
import { SystemConfigService } from './system-config.service';

export const rssScanTaskKey = 'rss.scan';
const defaultRssScanCron = '*/15 * * * *';

@Injectable()
export class RssDownloadScanService implements OnModuleInit, OnApplicationBootstrap, OnApplicationShutdown {
  private readonly logger = new Logger(RssDownloadScanService.name);
  private timer?: NodeJS.Timeout;
  private active?: ReturnType<RssDownloadMatchService['scan']>;
  private stopped = false;

  /** 注入配置服务、匹配流程及统一调度中心（单测未注入时降级沿用内置定时器）。 */
  constructor(
    private readonly configs: SystemConfigService,
    private readonly matches: RssDownloadMatchService,
    @Optional() private readonly scheduler?: ScheduledTaskService,
  ) {}

  /** 向统一调度中心注册 RSS 订阅扫描与匹配任务。 */
  onModuleInit(): void {
    this.scheduler?.register({
      taskKey: rssScanTaskKey,
      name: 'RSS 订阅扫描与匹配',
      moduleName: 'RSS 下载',
      modulePath: '/admin/rss-download',
      description: '按 Cron 计划同步已启用 RSS 订阅源最新 XML 并执行多规则匹配入库；启用开关与 RSS 自动下载总开关同步联动。',
      defaultEnabled: false,
      defaultCron: defaultRssScanCron,
      resolveLegacyConfig: async () => {
        const settings = await this.configs.get<RssDownloadSettings>(rssDownloadConfigName);
        if (!settings) return null;
        return {
          enabled: Boolean(settings.enabled),
          cron: intervalMinutesToCron(settings.scanIntervalMinutes, defaultRssScanCron),
        };
      },
      onConfigSaved: async entry => {
        // 与 RSS 自动下载总开关双向联动，确保扫描、队列投递与整季替换状态一致。
        await this.configs.update<RssDownloadSettings>(rssDownloadConfigName, current => ({
          ...(current ?? defaultRssDownloadSettings),
          enabled: entry.enabled,
        }), { ...defaultRssDownloadSettings });
      },
      handler: async () => this.runScheduledScan(),
    });
  }

  /** 未接入统一调度中心时保留兼容的周期扫描；接入后由 ScheduledTaskService 统一排程。 */
  onApplicationBootstrap(): void {
    if (!this.scheduler) void this.schedule();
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

  /** 供统一调度中心执行的扫描入口，返回结构化执行摘要。 */
  async runScheduledScan(): Promise<{ status: 'succeeded' | 'skipped'; summary: string }> {
    const settings = await this.configs.get<RssDownloadSettings>(rssDownloadConfigName);
    if (!settings?.enabled) {
      return { status: 'skipped', summary: 'RSS 自动下载总开关未开启，已跳过' };
    }
    const result = await this.scan();
    if (result.failed) this.logger.warn('RSS 下载扫描存在失败文章，下一轮重试');
    if (result.processed === 0 && result.queued === 0 && result.failed === 0) {
      return { status: 'succeeded', summary: '本轮无待处理订阅文章' };
    }
    return {
      status: 'succeeded',
      summary: `处理 ${result.processed} 篇，入队 ${result.queued} 条，失败 ${result.failed} 篇`,
    };
  }

  /** 仅在无统一调度中心的独立测试场景下保留旧的间隔调度逻辑。 */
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
