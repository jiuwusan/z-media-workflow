import type { MigrationInterface, QueryRunner } from 'typeorm';

export class UpdateSettingsColumns1796860800000 implements MigrationInterface {
  async up(queryRunner: QueryRunner): Promise<void> {
    const table = await queryRunner.getTable('settings');
    const columns = new Set(table?.columns.map((column) => column.name));
    // The ALTER may have committed before TypeORM recorded the migration.
    if (columns.has('name') && columns.has('value') && columns.has('deleted') &&
        !columns.has('setting_key') && !columns.has('setting_value')) {
      return;
    }

    await queryRunner.query(`
      ALTER TABLE settings
        RENAME COLUMN setting_key TO \`name\`,
        CHANGE COLUMN setting_value \`value\` JSON NOT NULL,
        ADD COLUMN deleted TINYINT(1) NOT NULL DEFAULT 0
    `);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      ALTER TABLE settings
        RENAME COLUMN \`name\` TO setting_key,
        CHANGE COLUMN \`value\` setting_value JSON NOT NULL,
        DROP COLUMN deleted
    `);
  }
}
