import type { MigrationInterface, QueryRunner } from 'typeorm';

/** 新增媒体的创建时间和完结时间并补齐历史数据。 */
export class AddRssMediaTimestamps1797177600000 implements MigrationInterface {
  /** 添加字段并从关联下载记录补齐空值，允许迁移中断后重新执行。 */
  async up(runner: QueryRunner): Promise<void> {
    await runner.query('ALTER TABLE rss_media ADD COLUMN IF NOT EXISTS created_at DATETIME(3) NULL, ADD COLUMN IF NOT EXISTS ended_at DATETIME(3) NULL');
    await runner.query(`
      UPDATE rss_media AS media
      INNER JOIN (
        SELECT media_id, MIN(created_at) AS first_download_at,
          MIN(CASE WHEN type = 'season' THEN created_at END) AS first_season_at
        FROM rss_downloads
        GROUP BY media_id
      ) AS dates ON dates.media_id = media.id
      SET media.created_at = COALESCE(media.created_at, dates.first_season_at, dates.first_download_at),
          media.ended_at = COALESCE(media.ended_at, dates.first_season_at)
      WHERE media.created_at IS NULL OR (media.ended_at IS NULL AND dates.first_season_at IS NOT NULL)
    `);
  }

  /** 移除本迁移新增的时间字段。 */
  async down(runner: QueryRunner): Promise<void> {
    await runner.query('ALTER TABLE rss_media DROP COLUMN IF EXISTS ended_at, DROP COLUMN IF EXISTS created_at');
  }
}
