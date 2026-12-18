import { Injectable, Logger, OnApplicationBootstrap, OnApplicationShutdown } from '@nestjs/common';
import { In } from 'typeorm';
import { RssMediaRecord } from '../model/rss-media-record.entity';
import { rssQueuePhase, rssRecordPages, runnableRssStatuses } from '../util/rss-queue-records';
import { DatabaseService } from './database.service';
import { RedisService } from './redis.service';
import { RssRedisQueueService } from './rss-redis-queue.service';

const recoveryDelayMs = 60_000;

/** 从 MariaDB 投递和恢复 Redis 队列。 */
@Injectable()
export class RssQueueDeliveryService implements OnApplicationBootstrap, OnApplicationShutdown {
  private readonly logger = new Logger(RssQueueDeliveryService.name);
  readonly queue: RssRedisQueueService;
  private timer?: NodeJS.Timeout;
  private stopped = false;

  /** 注入共用数据库和 Redis 客户端。 */
  constructor(private readonly database: DatabaseService, redis: RedisService) {
    this.queue = new RssRedisQueueService(redis);
  }

  /** 后端启动时安排 Redis 队列补投。 */
  onApplicationBootstrap(): void {
    void this.runRecovery();
  }

  /** 结束补投循环，避免停机时继续调度。 */
  onApplicationShutdown(): void {
    this.stopped = true;
    clearTimeout(this.timer);
  }

  /** 按已提交记录的入队顺序投递，只返回暂时无法确认的种子地址。 */
  async deliver(urls: string[]): Promise<Set<string>> {
    const unconfirmed = new Set<string>();
    if (!urls.length) return unconfirmed;
    const repository = await this.database.getRepository(RssMediaRecord);
    const rows = await repository.find({
      where: { torrentURL: In(urls) },
      order: { createdAt: 'ASC', id: 'ASC' },
    });
    const order = new Map(urls.map((url, index) => [url, index]));
    rows.sort((a, b) => (order.get(a.torrentURL ?? '') ?? 0) - (order.get(b.torrentURL ?? '') ?? 0));
    for (const row of rows) {
      try {
        if (runnableRssStatuses.includes(row.status)) await this.enqueue(row);
        else await this.queue.discard(row.id);
      } catch {
        // Redis 有可能已经处理但响应丢失，下一次仍按同一 UUID 幂等确认。
        if (row.torrentURL) unconfirmed.add(row.torrentURL);
      }
    }
    return unconfirmed;
  }

  /** 分批补投未终结记录，并核对 Redis 中的终态或已删除残留。 */
  async reconcile(): Promise<void> {
    const repository = await this.database.getRepository(RssMediaRecord);
    for await (const rows of rssRecordPages(repository, runnableRssStatuses)) {
      if (this.stopped) return;
      for (const row of rows) await this.enqueue(row);
    }
    for await (const ids of this.queue.queuedIds()) {
      if (this.stopped) return;
      const active = await repository.find({
        select: { id: true },
        where: { id: In(ids), status: In(runnableRssStatuses) },
      });
      const known = new Set(active.map(row => row.id));
      for (const id of ids) if (!known.has(id)) await this.queue.discard(id);
    }
  }

  /** 根据哈希、选集和业务状态恢复调度阶段。 */
  private enqueue(row: RssMediaRecord): Promise<void> {
    const phase = rssQueuePhase(row);
    return this.queue.enqueue(row.id, phase, phase === 'awaiting_add' ? '+inf' : 0);
  }

  /** 每轮结束后再调度下一轮，连接故障留待下次恢复。 */
  private async runRecovery(): Promise<void> {
    try {
      await this.reconcile();
    } catch {
      this.logger.warn('RSS Redis 队列补投未完成，将在下一轮重试');
    } finally {
      if (!this.stopped) this.timer = setTimeout(() => { void this.runRecovery(); }, recoveryDelayMs).unref();
    }
  }
}
