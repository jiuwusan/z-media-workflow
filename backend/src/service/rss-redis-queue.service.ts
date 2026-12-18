import { randomUUID } from 'node:crypto';
import type { RssQueuePhase } from '../model/rss-download-queue.model';
import {
  claimRssJob, enqueueRssJob, peekRssJob, readRssJob, removeRssJob, renewRssJob, rescheduleRssJob, reserveRssAddition, rssFileCheckWindow,
} from '../util/rss-redis-queue-scripts';
import type { RedisService } from './redis.service';

type Phase = RssQueuePhase;
export const rssFileCheckIntervalMs = 5_000;
const fileCheckTimeoutMs = 300_000;
export type RssQueueLease = { id: string; leaseToken: string; phase: Phase; attempts: number; probes: number; message: string };

/** 管理单实例 Redis 等待队列、领取租约以及添加请求的限速。 */
export class RssRedisQueueService {
  constructor(private readonly redis: Pick<RedisService, 'evaluate'>, private readonly prefix = 'rss-download:queue') {}

  /** 首次投递时写入队列，同一记录再次投递时保留原任务及顺序。 */
  async enqueue(id: string, phase: Phase = 'ready', nextAttemptAt: number | '+inf' = 0): Promise<void> {
    await this.redis.evaluate(enqueueRssJob, this.keys(id), [id, phase, String(nextAttemptAt), '0']);
  }

  /** 手动复查时唤醒等待中的任务，保留原队列序号。 */
  async wake(id: string, phase: Phase): Promise<void> {
    await this.redis.evaluate(enqueueRssJob, this.keys(id), [id, phase, '0', '1']);
  }

  /** 读取基于 Redis 时钟的文件检查窗口，首次访问时登记起点。 */
  async fileCheckWindow(id: string) {
    const [bound, now] = await this.redis.evaluate(rssFileCheckWindow, [this.keys(id)[2]], []) as [number, number];
    const firstCheckAt = bound + rssFileCheckIntervalMs;
    return { firstCheckAt, waitMs: firstCheckAt - now, remainingMs: bound + fileCheckTimeoutMs - now };
  }

  /** 唤醒等哈希的任务；重复回调保留已有文件检查的调度和等待原因。 */
  async scheduleFileCheck(id: string): Promise<void> {
    const { firstCheckAt } = await this.fileCheckWindow(id);
    await this.redis.evaluate(enqueueRssJob, this.keys(id), [id, 'files', String(firstCheckAt), 'files']);
  }

  /** 回读记录的调度阶段、提示和下次可领取时间。 */
  async view(id: string) {
    const [phase, message, due] = await this.redis.evaluate(readRssJob, this.keys(id)) as string[];
    return phase ? { phase, message: message || null, nextAttemptAt: Number(due) > 0 && Number.isFinite(Number(due))
      ? new Date(Number(due)) : null } : undefined;
  }

  /** 记录共享补偿的回查次数，计数保存在 Redis 等待任务中。 */
  async countProbe(id: string): Promise<number> {
    return Number(await this.redis.evaluate("return redis.call('HINCRBY', KEYS[1], 'probes', 1)", [this.keys(id)[2]]));
  }

  /** 原子领取到期任务或超时租约。竞争落败时由下一次领取继续。 */
  async claim(leaseMs: number): Promise<RssQueueLease | null> {
    const [id, member] = await this.redis.evaluate(peekRssJob, this.keys('').slice(0, 2)) as string[];
    if (!id) return null;
    const leaseToken = randomUUID();
    const [phase, attempts, probes, message] = await this.redis.evaluate(
      claimRssJob, this.keys(id), [id, member, leaseToken, String(leaseMs)],
    ) as string[];
    if (!phase) return null;
    return { id, leaseToken, phase: phase as Phase, attempts: Number(attempts), probes: Number(probes), message };
  }

  /** 在当前令牌仍有效时续租。 */
  async renew(lease: RssQueueLease, leaseMs: number): Promise<boolean> {
    return (await this.redis.evaluate(renewRssJob, this.keys(lease.id), [
      lease.id, lease.leaseToken, String(leaseMs),
    ])) === 1;
  }

  /** 释放有效租约，保留顺序并安排稍后回查。 */
  async reschedule(lease: RssQueueLease, next: { delayMs: number | '+inf'; phase: Phase; message: string; probe?: boolean }): Promise<boolean> {
    return (await this.redis.evaluate(rescheduleRssJob, this.keys(lease.id), [
      lease.id, lease.leaseToken, String(next.delayMs), next.phase, next.message, next.probe ? '1' : '0',
    ])) === 1;
  }

  /** 检查租约并预留添加间隔，返回 0 表示获准、正数表示下次允许的时间、-1 表示租约失效。 */
  async reserveAddition(lease: RssQueueLease, intervalMs: number): Promise<number> {
    return Number(await this.redis.evaluate(reserveRssAddition, this.keys(lease.id), [
      lease.id, lease.leaseToken, String(intervalMs),
    ]));
  }

  /** 数据库已确认添加阶段结束后，由当前执行者清除任务。 */
  async finish(lease: RssQueueLease): Promise<boolean> {
    return (await this.redis.evaluate(removeRssJob, this.keys(lease.id), [lease.id, lease.leaseToken])) === 1;
  }

  /** 根据数据库确认为结束或已删除的记录清除残留。 */
  async discard(id: string): Promise<void> {
    await this.redis.evaluate(removeRssJob, this.keys(id), [id, '']);
  }

  /** 扫描当前待执行项和租约集合，供补投程序核对失效记录。 */
  async *queuedIds(): AsyncGenerator<string[]> {
    for (const [index, key] of this.keys('').slice(0, 2).entries()) {
      let cursor = '0';
      do {
        const [next, entries] = await this.redis.evaluate(
          "return redis.call('ZSCAN', KEYS[1], ARGV[1], 'COUNT', 100)", [key], [cursor],
        ) as [string, string[]];
        cursor = next;
        const ids = entries.filter((_, offset) => offset % 2 === 0).map(value => index === 0 ? value.slice(17) : value);
        if (ids.length) yield ids;
      } while (cursor !== '0');
    }
  }

  /** 保留每条 Lua 命令共用的键顺序，环境前缀由 RedisService 追加。 */
  private keys(id: string): string[] {
    return ['ready', 'leases', 'job:' + id, 'sequence', 'lastAddRequestedAt'].map(suffix => this.prefix + ':' + suffix);
  }
}
