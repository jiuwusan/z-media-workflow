import type { MigrationInterface, QueryRunner } from 'typeorm';

/** 为 rss_media 新增生命周期状态、状态变更时间及清理说明字段。 */
export class AddRssMediaStatus1797382800000 implements MigrationInterface {
  /** 新增状态列与联合索引，支持完结到期清理、永久保留与剧季屏蔽。 */
  async up(runner: QueryRunner): Promise<void> {
    await runner.query(`
      ALTER TABLE rss_media
        ADD COLUMN IF NOT EXISTS status VARCHAR(16) NOT NULL DEFAULT 'active',
        ADD COLUMN IF NOT EXISTS status_updated_at DATETIME(3) NULL,
        ADD COLUMN IF NOT EXISTS cleanup_note VARCHAR(255) NULL,
        ADD INDEX IF NOT EXISTS IX_rss_media_status_ended (status, is_ended, ended_at)
    `);
  }

  /** 移除本迁移新增的状态索引和字段。 */
  async down(runner: QueryRunner): Promise<void> {
    await runner.query(`
      ALTER TABLE rss_media
        DROP INDEX IF EXISTS IX_rss_media_status_ended,
        DROP COLUMN IF EXISTS cleanup_note,
        DROP COLUMN IF EXISTS status_updated_at,
        DROP COLUMN IF EXISTS status
    `);
  }
}
