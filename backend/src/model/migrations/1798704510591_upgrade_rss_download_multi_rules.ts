import type { MigrationInterface, QueryRunner } from 'typeorm';

/** 创建多规则下载表 rss_download_rules，为 rss_media 增加无外键 rule_id 归属列，并为 rss_downloads 扩展 av 类型。 */
export class UpgradeRssDownloadMultiRules1798704510591 implements MigrationInterface {
  /** 建立全非空必填约束的 rss_download_rules 表，并以最小无冗余方式扩展 rss_media 与 rss_downloads。 */
  async up(runner: QueryRunner): Promise<void> {
    await runner.query(`CREATE TABLE IF NOT EXISTS rss_download_rules (
      id UUID NOT NULL PRIMARY KEY,
      name VARCHAR(128) NOT NULL,
      enabled TINYINT(1) NOT NULL DEFAULT 1,
      sort_order INT UNSIGNED NOT NULL DEFAULT 100,
      jellyfin_library_id VARCHAR(64) NOT NULL,
      jellyfin_library_name VARCHAR(255) NOT NULL,
      jellyfin_library_type VARCHAR(16) NOT NULL,
      resource_types JSON NOT NULL,
      feeds JSON NOT NULL,
      qb_category VARCHAR(255) NOT NULL,
      selected_options JSON NOT NULL,
      required_keywords JSON NOT NULL,
      blocked_words JSON NOT NULL,
      min_release_year SMALLINT UNSIGNED NULL,
      variety_mode VARCHAR(16) NOT NULL DEFAULT 'candidate',
      retention_days INT UNSIGNED NOT NULL DEFAULT 60,
      created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
      updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
      UNIQUE KEY UQ_rss_download_rules_name (name),
      KEY IX_rss_download_rules_sort (sort_order, created_at),
      KEY IX_rss_download_rules_qb_category (qb_category)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);

    await runner.query(
      'ALTER TABLE rss_media '
      + 'ADD COLUMN rule_id UUID NULL AFTER description, '
      + 'ADD INDEX IX_rss_media_rule_id (rule_id)',
    );

    await runner.query(
      'ALTER TABLE rss_downloads '
      + "MODIFY COLUMN type ENUM('episode', 'season', 'movie', 'av') NOT NULL",
    );
  }

  /** 逆序回退 rss_downloads 枚举、rss_media.rule_id 列与索引并删除 rss_download_rules 表。 */
  async down(runner: QueryRunner): Promise<void> {
    await runner.query(
      'ALTER TABLE rss_downloads '
      + "MODIFY COLUMN type ENUM('episode', 'season', 'movie') NOT NULL",
    );

    await runner.query(
      'ALTER TABLE rss_media '
      + 'DROP INDEX IX_rss_media_rule_id, '
      + 'DROP COLUMN rule_id',
    );

    await runner.query('DROP TABLE IF EXISTS rss_download_rules');
  }
}
