import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { createClient } from 'redis';
import type { Environment } from '../config/environment';
import { checkDependency } from '../util/check-dependency';

@Injectable()
export class RedisConnection implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(RedisConnection.name);
  private connectedOnce = false;
  readonly client: ReturnType<typeof createClient>;

  constructor(config: ConfigService<Environment, true>) {
    this.client = createClient({
      url: config.get('REDIS_URL', { infer: true }),
      disableOfflineQueue: true,
      socket: {
        connectTimeout: 3000,
        reconnectStrategy: (retries) => this.connectedOnce
          ? Math.min(250 * (retries + 1), 3000)
          : false,
      },
    });

    this.client.on('error', () => this.logger.warn('Redis 连接异常'));
  }

  async onModuleInit(): Promise<void> {
    const status = await checkDependency(() => this.client.connect(), 5000);
    if (status === 'down') {
      this.onModuleDestroy();
      throw new Error('无法连接 Redis，请检查服务状态和 REDIS_URL');
    }

    this.connectedOnce = true;
  }

  async ping(): Promise<void> {
    await this.client.withCommandOptions({ abortSignal: AbortSignal.timeout(2000) }).ping();
  }

  onModuleDestroy(): void {
    if (this.client.isOpen) {
      this.client.destroy();
    }
  }
}
