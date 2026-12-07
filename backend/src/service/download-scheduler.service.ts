import { Injectable, Logger, OnApplicationBootstrap, OnApplicationShutdown } from '@nestjs/common';
import { DownloadDispatcherService } from './download-dispatcher.service';
import { DownloadPlannerService } from './download-planner.service';

@Injectable()
export class DownloadSchedulerService implements OnApplicationBootstrap, OnApplicationShutdown {
  private readonly logger = new Logger(DownloadSchedulerService.name);
  private readonly timers: NodeJS.Timeout[] = [];
  private readonly running = new Set<Promise<void>>();

  constructor(
    private readonly planner: DownloadPlannerService,
    private readonly dispatcher: DownloadDispatcherService,
  ) {}

  onApplicationBootstrap(): void {
    this.schedule(() => this.planner.scan(), 3000, '规则扫描');
    this.schedule(() => this.dispatcher.tick(), 1000, '下载队列');
  }

  async onApplicationShutdown(): Promise<void> {
    for (const timer of this.timers) clearInterval(timer);
    await Promise.allSettled(this.running);
  }

  private schedule(run: () => Promise<void>, interval: number, label: string): void {
    let pending: Promise<void> | undefined;
    let lastWarning = 0;
    this.timers.push(setInterval(() => {
      if (pending) return;
      const task = run().catch(() => {
        if (Date.now() - lastWarning > 60_000) {
          lastWarning = Date.now();
          this.logger.warn(label + '暂时不可用，请检查数据库迁移和服务配置');
        }
      }).finally(() => {
        this.running.delete(task);
        pending = undefined;
      });
      pending = task;
      this.running.add(task);
    }, interval).unref());
  }
}
