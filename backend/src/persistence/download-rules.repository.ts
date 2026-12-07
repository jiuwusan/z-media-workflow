import { createHash } from 'node:crypto';
import { Injectable } from '@nestjs/common';
import type { PoolConnection } from 'mysql2';
import { DataSource, type EntityManager } from 'typeorm';
import type { DownloadState } from '../model/download-rules';

@Injectable()
export class DownloadRulesRepository {
  constructor(private readonly dataSource: DataSource) {}

  read(): Promise<DownloadState> {
    return this.readState(this.dataSource.manager);
  }

  async clock(): Promise<number> {
    const [row] = await this.dataSource.manager.query(`
      SELECT CAST(UNIX_TIMESTAMP(CURRENT_TIMESTAMP(3)) * 1000 AS UNSIGNED) AS milliseconds
    `) as { milliseconds: number | string }[];
    const milliseconds = Number(row?.milliseconds);
    if (!Number.isSafeInteger(milliseconds) || milliseconds <= 0) {
      throw new Error('无法读取下载队列的数据库时钟');
    }
    return milliseconds;
  }

  change<T>(update: (state: DownloadState) => T): Promise<T> {
    return this.dataSource.transaction(async (manager) => {
      const state = await this.readState(manager, true);
      const result = update(state);
      if (result instanceof Promise) {
        throw new Error('下载规则存储变更必须同步完成');
      }

      try {
        await manager.query('UPDATE download_rule_state SET payload = ? WHERE id = 1', [JSON.stringify(state)]);
      } catch {
        throw new Error('无法保存下载规则状态');
      }
      return result;
    });
  }

  async exclusive<T>(kind: 'scan' | 'dispatch' | 'workflow' | 'notify-added' | 'notify-done', work: () => Promise<T>): Promise<T | undefined> {
    const database = this.dataSource.driver.database;
    if (!database) {
      throw new Error('缺少下载规则存储的数据库名');
    }

    // The lock namespace is shared by every database on this server.
    const namespace = createHash('sha256').update(database.toLowerCase()).digest('hex').slice(0, 32);
    const name = `z-media-workflow:${namespace}:${kind}`;
    const runner = this.dataSource.createQueryRunner();
    let connection: PoolConnection | undefined;
    let safeToReuse = false;
    try {
      connection = await runner.connect() as PoolConnection;
      const [lock] = await runner.query('SELECT GET_LOCK(?, 0) AS acquired', [name]) as { acquired: number | null }[];
      if (lock?.acquired === 0) {
        safeToReuse = true;
        return undefined;
      }
      if (lock?.acquired !== 1) {
        throw new Error('无法获取下载规则互斥锁');
      }

      try {
        return await work();
      } finally {
        const [lock] = await runner.query('SELECT RELEASE_LOCK(?) AS released', [name]) as { released: number | null }[];
        if (lock?.released !== 1) {
          throw new Error('无法确认下载规则互斥锁已释放');
        }
        safeToReuse = true;
      }
    } finally {
      // A pooled session with an uncertain lock state must be disconnected before reuse.
      if (!safeToReuse) {
        connection?.destroy();
      }
      await runner.release();
    }
  }

  private async readState(manager: EntityManager, lock = false): Promise<DownloadState> {
    const [row] = await manager.query(`
      SELECT CAST(payload AS CHAR CHARACTER SET utf8mb4) AS state_json
      FROM download_rule_state WHERE id = 1${lock ? ' FOR UPDATE' : ''}
    `) as { state_json: string }[];
    if (!row) {
      throw new Error('缺少下载规则状态，请应用数据库迁移');
    }

    try {
      const state: unknown = JSON.parse(row.state_json);
      if (state && typeof state === 'object' && !Array.isArray(state)) {
        return state as DownloadState;
      }
    } catch {
      // The stored payload can contain private download URLs.
    }
    throw new Error('下载规则状态格式无效');
  }
}
