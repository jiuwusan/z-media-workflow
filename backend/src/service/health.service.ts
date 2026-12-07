import { Injectable } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { RedisConnection } from '../persistence/redis.connection';
import { checkDependency } from '../util/check-dependency';

@Injectable()
export class HealthService {
  private mysqlProbe?: Promise<unknown>;
  constructor(
    private readonly mysql: DataSource,
    private readonly redis: RedisConnection,
  ) {}

  async readiness() {
    const [mysql, redis] = await Promise.all([
      checkDependency(() => this.pingMysql(), 2000),
      checkDependency(() => this.redis.ping(), 2000),
    ]);

    return {
      status: mysql === 'up' && redis === 'up' ? 'ok' as const : 'unavailable' as const,
      mysql,
      redis,
    };
  }

  private pingMysql(): Promise<unknown> {
    this.mysqlProbe ??= this.mysql.query('SELECT 1').finally(() => {
      this.mysqlProbe = undefined;
    });

    return this.mysqlProbe;
  }
}
