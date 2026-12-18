import { Injectable } from '@nestjs/common';
import { ReadinessReport } from '../model/health.model';
import { DatabaseService } from './database.service';
import { RedisService } from './redis.service';

@Injectable()
export class HealthService {
  /** 注入 MariaDB 和 Redis 的连接服务。 */
  constructor(private readonly database: DatabaseService, private readonly redis: RedisService) {}

  /** 分别检查 MariaDB 和 Redis，汇总后端就绪状态。 */
  async checkReadiness(): Promise<ReadinessReport> {
    const [mariadb, redis] = await Promise.allSettled([
      this.database.ping(),
      this.redis.ping(),
    ]);

    return {
      status: mariadb.status === 'fulfilled' && redis.status === 'fulfilled' ? 'ok' : 'unavailable',
      dependencies: {
        mariadb: mariadb.status === 'fulfilled' ? 'up' : 'down',
        redis: redis.status === 'fulfilled' ? 'up' : 'down',
      },
    };
  }
}
