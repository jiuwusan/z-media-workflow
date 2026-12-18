import { Injectable, OnApplicationShutdown, ServiceUnavailableException } from '@nestjs/common';
import Redis from 'ioredis';
import type { ChainableCommander } from 'ioredis';
import { redisOptions } from '../database/redis-options';

/** 封装共享 Redis 客户端。调用方使用业务键，客户端统一添加环境前缀。 */
@Injectable()
export class RedisService implements OnApplicationShutdown {
  private readonly client = new Redis(redisOptions());

  /** 通过 PING 验证 Redis 连通性。 */
  async ping(): Promise<void> {
    await this.client.ping();
  }

  /** 读取当前环境下的字符串值，键不存在时返回 null。 */
  get(key: string): Promise<string | null> {
    return this.run(() => this.client.get(key));
  }

  /** 按键的输入顺序批量读取值，继续使用当前环境前缀。 */
  getMany(keys: string[]): Promise<Array<string | null>> {
    return keys.length ? this.run(() => this.client.mget(...keys)) : Promise.resolve([]);
  }

  /** 写入 Redis 字符串，可指定过期秒数。 */
  async set(key: string, value: string, ttlSeconds?: number): Promise<void> {
    await this.run(() => ttlSeconds === undefined ? this.client.set(key, value) : this.client.setex(key, ttlSeconds, value));
  }

  /** 原子执行 Lua 脚本，业务键由客户端统一添加环境前缀。 */
  evaluate(script: string, keys: string[], args: string[] = []): Promise<unknown> {
    return this.run(() => this.client.eval(script, keys.length, ...keys, ...args));
  }

  /** 递增计数，只在尚无过期时间时设置有效期。 */
  async incrementWithExpiry(key: string, seconds: number): Promise<number> {
    const result = await this.execute(this.client.multi().incr(key).expire(key, seconds, 'NX'));
    return Number(result[0][1]);
  }

  /** 删除当前环境下的指定业务键。 */
  async delete(key: string): Promise<void> {
    await this.run(() => this.client.del(key));
  }

  /** 应用退出时关闭由本服务持有的连接。 */
  onApplicationShutdown(): void {
    this.client.disconnect();
  }

  /** 执行事务，并将 Redis 返回的命令错误向调用方传递。 */
  private async execute(transaction: ChainableCommander) {
    return this.run(async () => {
      const result = await transaction.exec();
      if (!result) throw new Error('Redis transaction did not execute');
      for (const [error] of result) {
        if (error) throw error;
      }
      return result;
    });
  }

  /** 将 Redis 操作失败统一映射为服务暂不可用。 */
  private async run<T>(operation: () => Promise<T>): Promise<T> {
    try {
      return await operation();
    } catch {
      throw new ServiceUnavailableException('会话服务暂不可用，请稍后重试');
    }
  }
}
