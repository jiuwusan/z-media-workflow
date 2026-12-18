import { Injectable } from '@nestjs/common';
import type { RssReplacementState } from '../model/rss-download-queue.model';
import { isJsonObject } from '../util/rss-items';
import { RedisService } from './redis.service';

@Injectable()
export class RssReplacementCacheService {
  /** 复用当前开发或发布环境的 Redis 连接。 */
  constructor(private readonly redis: RedisService) {}

  /** 读取下载记录对应的整季核对或清理状态。 */
  async get(id: string): Promise<RssReplacementState | undefined> {
    return this.parse(await this.redis.get(this.key(id)));
  }

  /** 读取一批队列记录的清理状态。 */
  async getMany(ids: string[]): Promise<Map<string, RssReplacementState>> {
    const values = await this.redis.getMany(ids.map(id => this.key(id)));
    const result = new Map<string, RssReplacementState>();
    for (const [index, id] of ids.entries()) {
      const state = this.parse(values[index]);
      if (state) result.set(id, state);
    }
    return result;
  }

  /** 保存清理进度，供后台恢复和记录页查询。 */
  save(id: string, state: RssReplacementState): Promise<void> {
    return this.redis.set(this.key(id), JSON.stringify(state));
  }

  /** 清除已删除下载记录对应的缓存。 */
  delete(id: string): Promise<void> {
    return this.redis.delete(this.key(id));
  }

  /** Redis 客户端另行附加环境前缀。 */
  private key(id: string): string {
    return 'rss-download:replacement:' + id;
  }

  /** 容忍过期格式或损坏的缓存值。 */
  private parse(value: string | null | undefined): RssReplacementState | undefined {
    if (!value) return;
    try {
      const state: unknown = JSON.parse(value);
      if (isJsonObject(state) && typeof state.reason === 'string' && typeof state.updatedAt === 'string'
          && ((state.kind === 'season' && ['waiting', 'review', 'verified'].includes(String(state.status)))
            || (state.kind === 'episode' && typeof state.seasonId === 'string'
              && ['waiting', 'retained', 'deleting', 'removed', 'failed'].includes(String(state.status))))) {
        return state as unknown as RssReplacementState;
      }
    } catch {
      // 无法恢复的状态留给下一轮重新核对。
    }
  }

}
