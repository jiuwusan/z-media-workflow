import type { MigrationInterface, QueryRunner } from 'typeorm';

export class AddSettingsCreatedAt1796947200000 implements MigrationInterface {
  async up(queryRunner: QueryRunner): Promise<void> {
    const table = await queryRunner.getTable('settings');
    const createdAt = table?.findColumnByName('created_at');
    // Each ALTER commits independently, so a retry can resume the backfill.
    if (createdAt && !createdAt.isNullable) {
      return;
    }
    if (!createdAt) {
      await queryRunner.query('ALTER TABLE settings ADD COLUMN created_at DATETIME(6) NULL DEFAULT NULL');
    }

    await queryRunner.query('ALTER TABLE settings ALTER COLUMN created_at SET DEFAULT CURRENT_TIMESTAMP(6)');
    await queryRunner.query(`
      UPDATE settings
      SET created_at = updated_at, updated_at = updated_at
      WHERE created_at IS NULL
    `);
    await queryRunner.query(`
      ALTER TABLE settings MODIFY COLUMN created_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6)
    `);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query('ALTER TABLE settings DROP COLUMN created_at');
  }
}
