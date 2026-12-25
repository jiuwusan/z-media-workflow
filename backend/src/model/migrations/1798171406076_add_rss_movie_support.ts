import type { MigrationInterface, QueryRunner } from 'typeorm';

/** 为 RSS 媒体与下载记录补充电影支持字段、索引及类型枚举。 */
export class AddRssMovieSupport1798171406076 implements MigrationInterface {
  /** 扩展 rss_media.type 与 rss_downloads.type，向后兼容既有剧集数据。 */
  async up(runner: QueryRunner): Promise<void> {
    await runner.query("ALTER TABLE rss_media ADD COLUMN type VARCHAR(16) NOT NULL DEFAULT 'series' AFTER id");
    await runner.query("ALTER TABLE rss_media MODIFY COLUMN season_number VARCHAR(128) NOT NULL DEFAULT ''");
    await runner.query(
      'ALTER TABLE rss_media ADD INDEX IX_rss_media_type_name_year (type, name, release_year), '
      + 'ADD INDEX IX_rss_media_type_name_zh_year (type, name_zh, release_year)',
    );
    await runner.query("ALTER TABLE rss_downloads MODIFY COLUMN type ENUM('episode', 'season', 'movie') NOT NULL");
  }

  /** 回退电影字段、索引与枚举值（仅在无电影数据时安全回退）。 */
  async down(runner: QueryRunner): Promise<void> {
    await runner.query("ALTER TABLE rss_downloads MODIFY COLUMN type ENUM('episode', 'season') NOT NULL");
    await runner.query(
      'ALTER TABLE rss_media DROP INDEX IX_rss_media_type_name_year, '
      + 'DROP INDEX IX_rss_media_type_name_zh_year',
    );
    await runner.query('ALTER TABLE rss_media MODIFY COLUMN season_number VARCHAR(128) NOT NULL');
    await runner.query('ALTER TABLE rss_media DROP COLUMN type');
  }
}
