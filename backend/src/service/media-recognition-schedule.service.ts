import { Injectable, Logger, Optional } from '@nestjs/common';
import type { OnApplicationBootstrap, OnApplicationShutdown, OnModuleInit } from '@nestjs/common';
import { defaultRefreshWaitSeconds, mediaRecognitionConfigName } from '../model/media-recognition.model';
import type { MediaRecognitionSettings } from '../model/media-recognition.model';
import { intervalMinutesToCron } from '../util/cron';
import { DatabaseService } from './database.service';
import { JellyfinService } from './jellyfin.service';
import { MediaRecognitionService } from './media-recognition.service';
import { ScheduledTaskService } from './scheduled-task.service';
import { SystemConfigService } from './system-config.service';

export const mediaRecognitionTaskKey = 'media.recognition';
const defaultMediaRecognitionCron = '0 * * * *';
const configRetryDelayMs = 60_000;
const scheduleLockKey = ':media-recognition-schedule';

/** 负责媒体识别后台定时巡检任务注册、全库串行检查及兼容旧单测的独立排程。 */
@Injectable()
export class MediaRecognitionScheduleService implements OnModuleInit, OnApplicationBootstrap, OnApplicationShutdown {
  private readonly logger = new Logger(MediaRecognitionScheduleService.name);
  private timer?: NodeJS.Timeout;
  private running = false;
  private stopped = false;

  /** 注入数据库咨询锁、Jellyfin 连接、媒体识别服务及统一调度中心。 */
  constructor(
    private readonly database: DatabaseService,
    private readonly jellyfin: JellyfinService,
    private readonly recognition: MediaRecognitionService,
    @Optional() private readonly scheduler?: ScheduledTaskService,
    @Optional() private readonly configs?: SystemConfigService,
  ) {}

  /** 向统一调度中心注册媒体识别后台定时检查任务。 */
  onModuleInit(): void {
    this.scheduler?.register({
      taskKey: mediaRecognitionTaskKey,
      name: '媒体识别后台定时检查',
      moduleName: '媒体识别',
      modulePath: '/admin/media-recognition',
      description: '按 Cron 计划逐库串行检查 Jellyfin 全部电影库和剧集库，待重试条目遵守 24 小时冷却。',
      defaultEnabled: false,
      defaultCron: defaultMediaRecognitionCron,
      resolveLegacyConfig: async () => {
        const settings = await this.recognition.settings();
        return {
          enabled: Boolean(settings.scheduledCheckEnabled),
          cron: intervalMinutesToCron(settings.scheduledCheckIntervalMinutes, defaultMediaRecognitionCron),
        };
      },
      onConfigSaved: async entry => {
        if (!this.configs) return;
        await this.configs.update<Partial<MediaRecognitionSettings>>(mediaRecognitionConfigName, current => ({
          ...(current ?? {}),
          scheduledCheckEnabled: entry.enabled,
        }), { refreshWaitSeconds: defaultRefreshWaitSeconds });
      },
      handler: async ({ trigger, isStopped }) => this.runScheduledWithSummary({ force: trigger === 'manual', isStopped }),
    });
  }

  /** 启动后若未接入统一调度中心则按持久化设置排程；接入后由 ScheduledTaskService 统一排程。 */
  onApplicationBootstrap(): void {
    if (!this.scheduler) void this.scheduleNext();
  }

  /** 应用关闭时取消未触发的定时器，正在执行的单库检查自然结束。 */
  onApplicationShutdown(): void {
    this.stopped = true;
    clearTimeout(this.timer);
    this.timer = undefined;
  }

  /** 管理员更新定时检查开关或配置后，立即按最新配置重新排程。 */
  async reschedule(): Promise<void> {
    if (this.stopped) return;
    if (this.scheduler) {
      await this.scheduler.reschedule(mediaRecognitionTaskKey);
      return;
    }
    clearTimeout(this.timer);
    this.timer = undefined;
    // 若当前正在执行一轮巡检，待其收尾时统一按最新配置重新排程，避免产生重复定时器。
    if (this.running) return;
    await this.scheduleNext();
  }

  /** 执行一轮全库串行定时检查；未开启或未获取咨询锁时返回 false（兼容既有调用方）。 */
  async runScheduledOnce(): Promise<boolean> {
    const result = await this.runScheduledWithSummary({ force: false });
    return result.status === 'succeeded';
  }

  /** 执行全库串行检查并返回结构化结果摘要；手动立即执行时忽略定时开关。 */
  async runScheduledWithSummary(options?: {
    force?: boolean;
    isStopped?: () => boolean;
  }): Promise<{ status: 'succeeded' | 'skipped'; summary: string }> {
    const force = Boolean(options?.force);
    const shouldStop = () => this.stopped || Boolean(options?.isStopped?.());
    if (shouldStop()) return { status: 'skipped', summary: '服务正在停止，已跳过' };

    const isEnabled = async (): Promise<boolean> => {
      if (this.scheduler) {
        const config = await this.scheduler.getTaskConfig(mediaRecognitionTaskKey);
        return config.enabled;
      }
      return (await this.recognition.settings()).scheduledCheckEnabled;
    };

    if (!force && !(await isEnabled())) {
      return { status: 'skipped', summary: '媒体识别定时检查未开启，已跳过' };
    }

    // 通过咨询锁保证多进程或重叠触发时同一时刻仅执行一轮全库巡检。
    const outcome = await this.database.withAdvisoryLock(scheduleLockKey, async () => {
      if (shouldStop()) return { status: 'skipped' as const, summary: '服务正在停止，已跳过' };
      if (!force && !(await isEnabled())) {
        return { status: 'skipped' as const, summary: '媒体识别定时检查未开启，已跳过' };
      }
      const client = await this.jellyfin.connect();
      const libraries = await client.libraries();
      if (!libraries.length) {
        return { status: 'succeeded' as const, summary: 'Jellyfin 暂无可巡检的电影库或剧集库' };
      }

      const cleanedRelocations = typeof this.recognition.reconcileCategoryRelocations === 'function'
        ? await this.recognition.reconcileCategoryRelocations(client, libraries).catch(() => 0)
        : 0;

      let checked = 0;
      let skippedBusy = 0;
      let failedLibs = 0;
      let registered = 0;
      let recognized = 0;
      let retry = 0;
      let repairedEpisodes = 0;

      for (const library of libraries) {
        if (shouldStop()) break;
        if (!force && !(await isEnabled())) break;
        try {
          const task = await this.recognition.checkScheduled(library, client);
          if (!task) {
            skippedBusy++;
            continue;
          }
          checked++;
          registered += task.registered ?? 0;
          recognized += task.recognized ?? 0;
          retry += task.retry ?? 0;
          repairedEpisodes += task.repairedEpisodes ?? 0;
          if (task.status === 'failed') failedLibs++;
        } catch {
          failedLibs++;
          this.logger.warn(`媒体库 ${library.id} 定时识别检查本轮异常，已跳过并继续其余媒体库`);
        }
      }

      const parts = [
        `巡检 ${checked}/${libraries.length} 个媒体库`,
        `新登记 ${registered}`,
        `已识别 ${recognized}`,
        `待重试 ${retry}`,
      ];
      if (cleanedRelocations > 0) parts.push(`清理迁移旧条目 ${cleanedRelocations}`);
      if (repairedEpisodes > 0) parts.push(`纠正集号 ${repairedEpisodes}`);
      if (skippedBusy > 0) parts.push(`跳过忙碌库 ${skippedBusy}`);
      if (failedLibs > 0) parts.push(`异常库 ${failedLibs}`);
      return { status: 'succeeded' as const, summary: parts.join('，') };
    });

    return outcome ?? { status: 'skipped', summary: '已有媒体识别定时检查正在执行，本轮已跳过' };
  }

  /** 执行定时巡检轮次，结束后无论成败均按最新配置重新排程（仅兼容无调度中心场景）。 */
  private async runScheduledRound(): Promise<void> {
    if (this.stopped || this.running) return;
    this.running = true;
    try {
      await this.runScheduledOnce();
    } catch {
      this.logger.warn('媒体识别定时检查本轮异常，将在下一轮重试');
    } finally {
      this.running = false;
      await this.scheduleNext();
    }
  }

  /** 读取最新配置，开启时按间隔安排非阻塞定时器，关闭时不排程（仅兼容无调度中心场景）。 */
  private async scheduleNext(): Promise<void> {
    if (this.stopped) return;
    clearTimeout(this.timer);
    this.timer = undefined;
    try {
      const settings = await this.recognition.settings();
      if (this.stopped || !settings.scheduledCheckEnabled) return;
      const delayMs = settings.scheduledCheckIntervalMinutes * 60_000;
      this.timer = setTimeout(() => { void this.runScheduledRound(); }, delayMs).unref();
    } catch {
      if (this.stopped) return;
      this.logger.warn('无法读取媒体识别定时检查配置，将稍后重试排程');
      this.timer = setTimeout(() => { void this.scheduleNext(); }, configRetryDelayMs).unref();
    }
  }
}
