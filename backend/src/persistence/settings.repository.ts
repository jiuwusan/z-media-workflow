import { Injectable } from '@nestjs/common';
import { DataSource, In } from 'typeorm';
import { Setting } from './setting.entity';

@Injectable()
export class SettingsRepository {
  constructor(private readonly dataSource: DataSource) {}

  read(names: readonly string[]): Promise<Setting[]> {
    return this.dataSource.getRepository(Setting).findBy({ name: In(names), deleted: false });
  }

  async merge(updates: ReadonlyMap<string, Record<string, unknown>>): Promise<void> {
    await this.dataSource.transaction(async (manager) => {
      for (const [name, fields] of updates) {
        const value = JSON.stringify(fields);
        await manager.query(`
          INSERT INTO system_configs (\`name\`, \`value\`, deleted)
          VALUES (?, ?, 0)
          ON DUPLICATE KEY UPDATE
            \`value\` = IF(deleted = 0, JSON_MERGE_PATCH(\`value\`, ?), ?),
            deleted = 0
        `, [name, value, value, value]);
      }
    });
  }
}
