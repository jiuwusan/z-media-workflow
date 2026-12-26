import { Injectable, Logger } from '@nestjs/common';
import type { OnApplicationBootstrap, OnApplicationShutdown } from '@nestjs/common';
import { DatabaseService } from './database.service';
import { JellyfinService } from './jellyfin.service';
import { MediaRecognitionService } from './media-recognition.service';

const configRetryDelayMs = 60_000;
const scheduleLockKey = ':media-recognition-schedule';

/** 负责媒体识别后台定时巡检的周期排程、动态重排与全库串行检查。 */
@Injectable()
export class MediaRecognitionScheduleService implements OnApplicationBootstrap, OnApplicationShutdown {
  private readonly logger = new Logger(MediaRecognitionScheduleService.name);
  private timer?: NodeJS.Timeout;
  private running = false;
  private stopped = false;

  /** 注入数据库咨询锁、Jellyfin 连接和媒体识别服务。 */
  constructor(
    private readonly database: DatabaseService,
    private readonly jellyfin: JellyfinService,
    private readonly recognition: MediaRecognitionService,
  ) {}

  /** 启动后按持久化设置排定下一次定时检查，避免重启瞬间集中全库扫描。 */
  onApplicationBootstrap(): void {
    void this.scheduleNext();
  }

  /** 应用关闭时取消未触发的定时器，正在执行的单库检查自然结束。 */
  onApplicationShutdown(): void {
    this.stopped = true;
    clearTimeout(this.timer);
    this.timer = undefined;
  }

  /** 管理员更新定时检查开关或间隔后，立即按最新配置重新排程。 */
  async reschedule(): Promise<void> {
    if (this.stopped) return;
    clearTimeout(this.timer);
    this.timer = undefined;
    // 若当前正在执行一轮巡检，待其收尾时统一按最新配置重新排程，避免产生重复定时器。
    if (this.running) return;
    await this.scheduleNext();
  }

  /** 执行一轮全库串行定时检查；未开启或未获取咨询锁时返回 false。 */
  async runScheduledOnce(): Promise<boolean> {
    if (this.stopped) return false;
    const initialSettings = await this.recognition.settings();
    if (!initialSettings.scheduledCheckEnabled) return false;
    // 通过咨询锁保证多进程或重叠触发时同一时刻仅执行一轮全库巡检。
    return await this.database.withAdvisoryLock(scheduleLockKey, async () => {
      if (this.stopped) return false;
      const currentSettings = await this.recognition.settings();
      if (!currentSettings.scheduledCheckEnabled) return false;
      const client = await this.jellyfin.connect();
      const libraries = await client.libraries();
      for (const library of libraries) {
        if (this.stopped) break;
        const latestSettings = await this.recognition.settings();
        if (!latestSettings.scheduledCheckEnabled) break;
        try {
          await this.recognition.checkScheduled(library, client);
        } catch {
          this.logger.warn(`媒体库 ${library.id} 定时识别检查本轮异常，已跳过并继续其余媒体库`);
        }
      }
      return true;
    }) ?? false;
  }

  /** 执行定时巡检轮次，结束后无论成败均按最新配置重新排程。 */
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

  /** 读取最新配置，开启时按间隔安排非阻塞定时器，关闭时不排程。 */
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
