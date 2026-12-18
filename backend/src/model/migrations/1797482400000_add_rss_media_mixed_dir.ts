import type { MigrationInterface, QueryRunner } from 'typeorm';

/** 为 rss_media 新增分集统一保存的混合目录字段，首次处理分集时生成并固化。 */
export class AddRssMediaMixedDir1797482400000 implements MigrationInterface {
  /** 添加可空混合目录列，存量记录保持 NULL，待后续新分集按需生成并固化。 */
  async up(runner: QueryRunner): Promise<void> {
    await runner.query('ALTER TABLE rss_media ADD COLUMN IF NOT EXISTS mixed_dir VARCHAR(255) NULL');
  }

  /** 移除本迁移新增的混合目录列。 */
  async down(runner: QueryRunner): Promise<void> {
    await runner.query('ALTER TABLE rss_media DROP COLUMN IF EXISTS mixed_dir');
  }
}
