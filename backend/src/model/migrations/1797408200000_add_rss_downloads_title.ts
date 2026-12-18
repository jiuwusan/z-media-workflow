import type { MigrationInterface, QueryRunner } from 'typeorm';

/** 为 rss_downloads 新增原始标题字段，记录 RSS 标题或手动导入内容名。 */
export class AddRssDownloadsTitle1797408200000 implements MigrationInterface {
  /** 添加可空原始标题列，存量历史记录保持 NULL。 */
  async up(runner: QueryRunner): Promise<void> {
    await runner.query('ALTER TABLE rss_downloads ADD COLUMN IF NOT EXISTS title TEXT NULL');
  }

  /** 移除本迁移新增的原始标题列。 */
  async down(runner: QueryRunner): Promise<void> {
    await runner.query('ALTER TABLE rss_downloads DROP COLUMN IF EXISTS title');
  }
}
