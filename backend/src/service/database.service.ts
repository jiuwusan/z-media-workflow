import { setTimeout as delay } from 'node:timers/promises';
import { Injectable } from '@nestjs/common';
import { DataSource } from 'typeorm';
import type { EntityManager, EntityTarget, ObjectLiteral, Repository } from 'typeorm';

/** 管理业务使用的 MariaDB 仓储和数据库就绪探测。 */
@Injectable()
export class DatabaseService {
  private readinessCheck?: Promise<void>;
  private initialization?: Promise<DataSource>;

  /** 接收 NestJS 管理的 TypeORM 数据源。 */
  constructor(private readonly dataSource: DataSource) {}

  /** 按需连接数据库，获取指定实体的 TypeORM 仓储。 */
  async getRepository<Entity extends ObjectLiteral>(entity: EntityTarget<Entity>): Promise<Repository<Entity>> {
    const dataSource = await this.getDataSource();
    return dataSource.getRepository(entity);
  }

  /** 按读已提交隔离级别执行事务，锁定读可获取最新已提交的行。 */
  async transaction<T>(work: (manager: EntityManager) => Promise<T>): Promise<T> {
    const dataSource = await this.getDataSource();
    return dataSource.transaction('READ COMMITTED', work);
  }

  /** 使用当前数据库范围内的会话锁，离开任务后在原连接上释放。 */
  async withAdvisoryLock<T>(key: string, work: () => Promise<T>): Promise<T | undefined> {
    const runner = (await this.getDataSource()).createQueryRunner();
    await runner.connect();
    let acquired = false;
    try {
      const [result] = await runner.query('SELECT GET_LOCK(SHA2(CONCAT(DATABASE(), ?), 256), 0) AS acquired', [key]);
      acquired = Number(result?.acquired) === 1;
      if (acquired) return await work();
    } finally {
      try {
        if (acquired) await runner.query('SELECT RELEASE_LOCK(SHA2(CONCAT(DATABASE(), ?), 256))', [key]);
      } finally {
        await runner.release();
      }
    }
  }

  /** 取得已连接的数据源，并让并发调用复用同一次初始化。 */
  private async getDataSource(): Promise<DataSource> {
    if (this.initialization) return this.initialization;
    if (this.dataSource.isInitialized) return this.dataSource;

    this.initialization = this.dataSource.initialize().finally(() => {
      this.initialization = undefined;
    });
    return this.initialization;
  }

  /** 复用进行中的数据库探测，并限制就绪检查的等待时间。 */
  async ping(): Promise<void> {
    this.readinessCheck ??= this.probe().finally(() => {
      this.readinessCheck = undefined;
    });

    const timer = new AbortController();
    try {
      await Promise.race([
        this.readinessCheck,
        delay(4500, undefined, { signal: timer.signal }).then(() => {
          throw new Error('MariaDB readiness check timed out');
        }),
      ]);
    } finally {
      timer.abort();
    }
  }

  /** 发送轻量查询，验证 MariaDB 可以执行 SQL。 */
  private async probe(): Promise<void> {
    const dataSource = await this.getDataSource();
    await dataSource.query('SELECT 1');
  }
}
