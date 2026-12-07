import { ConflictException, Injectable, NotFoundException, OnApplicationBootstrap, OnModuleDestroy, Logger } from '@nestjs/common';
import type { TaskKind, TaskState, WorkflowTask } from '../model/workflow';
import { DownloadRulesRepository } from '../persistence/download-rules.repository';
import { WorkflowRepository } from '../persistence/workflow.repository';
import { MediaWorkflowService } from './media-workflow.service';
import { TorrentWorkflowService } from './torrent-workflow.service';

function publicTask(task: WorkflowTask) {
  const { id, kind, title, state, stage, createdAt, updatedAt, message, items, candidates, result } = task;
  return { id, kind, title, state, stage, createdAt, updatedAt, message, items, candidates, result };
}

@Injectable()
export class WorkflowTaskService implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger = new Logger(WorkflowTaskService.name);
  private timer?: NodeJS.Timeout;
  private running?: Promise<void>;
  private lastWarning = 0;

  constructor(
    private readonly tasks: WorkflowRepository,
    private readonly locks: DownloadRulesRepository,
    private readonly media: MediaWorkflowService,
    private readonly torrents: TorrentWorkflowService,
  ) {}

  async list(page: number, kind?: TaskKind, state?: TaskState) {
    const result = await this.tasks.list(page, kind, state);
    return { total: result.total, items: result.items.map((task) => ({ ...publicTask(task), items: [], candidates: [] })) };
  }

  async detail(id: string) {
    const task = await this.tasks.get(id);
    if (!task) throw new NotFoundException('任务不存在');
    if (!task.data.mediaId && (task.kind === 'recognition' || task.kind === 'completed')) {
      // Read responses in bounded groups so large batches do not exhaust the SQL pool.
      for (let start = 0; start < task.items.length; start += 5) {
        await Promise.all(task.items.slice(start, start + 5).map(async (item) => {
          const child = await this.tasks.get(item.id);
          if (child) Object.assign(item, { state: child.state, message: child.message ?? child.stage });
        }));
      }
    }
    return publicTask(task);
  }

  async retry(id: string): Promise<void> {
    const updated = await this.tasks.change(id, (task) => {
      if (task.state !== 'failed') throw new ConflictException('只能重试失败任务');
      if (task.kind === 'cleanup' && !task.data.intent) throw new ConflictException('请重新预览清理候选');
      if (task.kind === 'naming' && !task.data.intent) {
        task.result.changes = undefined;
        task.items = [];
      }
      task.data.attempts = 0;
      task.data.verificationChecks = 0;
      task.state = 'queued';
      task.stage = '等待重试';
      task.message = undefined;
      task.availableAt = Date.now();
    });
    if (!updated) throw new NotFoundException('任务不存在');
  }

  onApplicationBootstrap(): void {
    this.timer = setInterval(() => {
      if (this.running) return;
      this.running = this.tick().catch(() => {
        if (Date.now() - this.lastWarning >= 60_000) {
          this.lastWarning = Date.now();
          this.logger.warn('媒体工作流暂时不可用，请检查数据库迁移和服务配置');
        }
      }).finally(() => { this.running = undefined; });
    }, 1500).unref();
  }

  async onModuleDestroy(): Promise<void> {
    clearInterval(this.timer);
    await this.running;
  }

  async tick(): Promise<void> {
    await this.locks.exclusive('workflow', async () => {
      const task = await this.tasks.claim();
      if (!task) return;
      try {
        if (task.kind === 'naming' || task.kind === 'cleanup' || task.kind === 'cleanup-preview') {
          await this.locks.exclusive('dispatch', () => this.torrents.execute(task));
        } else {
          await this.media.execute(task);
        }
      } catch (error) {
        await this.tasks.change(task.id, (current) => {
          current.state = 'failed';
          current.stage = '任务失败';
          current.message = error instanceof ConflictException || error instanceof NotFoundException
            ? error.message : '工作流依赖暂时不可用，重试时先核对已登记的操作';
        });
      }
    });
  }
}
