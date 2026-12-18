import type { RedisOptions } from 'ioredis';
import { readPort } from '../util/env';

/** 读取 Redis 连接参数，并按应用和数据库名隔离 Redis 键。 */
export function redisOptions(): RedisOptions {
  return {
    host: process.env.REDIS_HOST,
    port: readPort('REDIS_PORT', 6379),
    password: process.env.REDIS_PASSWORD,
    keyPrefix: `z-media-workflow:${process.env.MARIADB_DATABASE ?? 'default'}:`,
    // 首次执行 Redis 命令时才连接，应用启动无需等待缓存可用。
    lazyConnect: true,
    connectTimeout: 2000,
    commandTimeout: 2500,
    maxRetriesPerRequest: 0,
  };
}
