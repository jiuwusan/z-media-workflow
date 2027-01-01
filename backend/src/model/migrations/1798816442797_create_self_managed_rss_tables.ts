import type { MigrationInterface, QueryRunner } from 'typeorm';

/** 创建系统自管 RSS 订阅源表 rss_feeds 与本地文章缓存表 rss_articles。 */
export class CreateSelfManagedRssTables1798816442797 implements MigrationInterface {
  /** 建立 rss_feeds 与 rss_articles 两张表及其唯一约束、查询索引与级联删除外键。 */
  async up(runner: QueryRunner): Promise<void> {
    await runner.query(`CREATE TABLE IF NOT EXISTS rss_feeds (
      id UUID NOT NULL PRIMARY KEY,
      name VARCHAR(128) NOT NULL,
      url TEXT NOT NULL,
      site_title VARCHAR(255) NULL,
      enabled TINYINT(1) NOT NULL DEFAULT 1,
      max_articles INT UNSIGNED NOT NULL DEFAULT 100,
      last_build_date VARCHAR(128) NULL,
      last_synced_at DATETIME(3) NULL,
      last_attempt_at DATETIME(3) NULL,
      last_error VARCHAR(255) NULL,
      created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
      updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
      UNIQUE KEY UQ_rss_feeds_name (name)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);

    await runner.query(`CREATE TABLE IF NOT EXISTS rss_articles (
      id UUID NOT NULL PRIMARY KEY,
      feed_id UUID NOT NULL,
      article_guid VARCHAR(512) NOT NULL,
      title TEXT NOT NULL,
      link TEXT NULL,
      torrent_url TEXT NULL,
      canonical_torrent_url VARCHAR(512) NULL,
      category VARCHAR(255) NULL,
      author VARCHAR(255) NULL,
      comments TEXT NULL,
      description MEDIUMTEXT NULL,
      published_at DATETIME(3) NULL,
      raw_date VARCHAR(128) NULL,
      is_read TINYINT(1) NOT NULL DEFAULT 0,
      fetched_at DATETIME(3) NOT NULL,
      created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
      UNIQUE KEY UQ_rss_articles_feed_guid (feed_id, article_guid),
      KEY IX_rss_articles_feed_published (feed_id, published_at, created_at),
      KEY IX_rss_articles_feed_canonical (feed_id, canonical_torrent_url),
      CONSTRAINT FK_rss_articles_feed FOREIGN KEY (feed_id) REFERENCES rss_feeds (id) ON DELETE CASCADE
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);
  }

  /** 按外键依赖逆序移除 rss_articles 与 rss_feeds 两张表。 */
  async down(runner: QueryRunner): Promise<void> {
    await runner.query('DROP TABLE IF EXISTS rss_articles');
    await runner.query('DROP TABLE IF EXISTS rss_feeds');
  }
}
