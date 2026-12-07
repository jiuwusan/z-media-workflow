import type { MigrationInterface, QueryRunner } from 'typeorm';

type ConfigTable = 'settings' | 'system_configs';

export class RenameSettingsToSystemConfigs1797033600000 implements MigrationInterface {
  async up(queryRunner: QueryRunner): Promise<void> {
    await renameConfigTable(queryRunner, 'settings', 'system_configs');
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await renameConfigTable(queryRunner, 'system_configs', 'settings');
  }
}

async function renameConfigTable(queryRunner: QueryRunner, source: ConfigTable, target: ConfigTable): Promise<void> {
  if (await queryRunner.hasTable(source)) {
    await queryRunner.query(`RENAME TABLE \`${source}\` TO \`${target}\``);
    return;
  }

  // The rename may have committed before TypeORM recorded the migration.
  const table = await queryRunner.getTable(target);
  if (!table?.findColumnByName('name')?.isPrimary ||
      !['value', 'created_at', 'updated_at', 'deleted'].every((name) => table.findColumnByName(name))) {
    throw new Error(`Cannot verify configuration table rename from ${source} to ${target}`);
  }
}
