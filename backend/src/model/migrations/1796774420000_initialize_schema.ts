import type { MigrationInterface, QueryRunner } from 'typeorm';

const schema = [
  {
    name: 'users',
    columns: ['id', 'username', 'password_hash', 'password_salt', 'role', 'is_disabled', 'is_deleted', 'session_version'],
    sql: `CREATE TABLE users (
      id INT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
      username VARCHAR(64) NOT NULL,
      password_hash CHAR(64) NOT NULL,
      password_salt CHAR(32) NOT NULL,
      role ENUM('admin', 'user') NOT NULL,
      is_disabled TINYINT NOT NULL DEFAULT 0,
      is_deleted TINYINT NOT NULL DEFAULT 0,
      session_version INT UNSIGNED NOT NULL DEFAULT 0,
      UNIQUE KEY UQ_users_username (username)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
  },
  {
    name: 'system_configs',
    columns: ['name', 'value'],
    sql: 'CREATE TABLE system_configs (name VARCHAR(120) NOT NULL PRIMARY KEY, `value` TEXT NOT NULL)'
      + ' ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci',
  },
  {
    name: 'media_technical_options',
    columns: ['category', 'value', 'display_name', 'aliases', 'priority', 'enabled'],
    sql: `CREATE TABLE media_technical_options (
      category VARCHAR(24) NOT NULL,
      value VARCHAR(128) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin NOT NULL,
      display_name VARCHAR(128) NOT NULL,
      aliases TEXT NOT NULL,
      priority INT UNSIGNED NOT NULL DEFAULT 100,
      enabled TINYINT(1) NOT NULL DEFAULT 0,
      PRIMARY KEY (category, value)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_uca1400_ai_ci`,
  },
  {
    name: 'rss_media',
    columns: ['id', 'name', 'name_zh', 'release_year', 'season_number', 'is_ended'],
    sql: `CREATE TABLE rss_media (
      id UUID NOT NULL PRIMARY KEY,
      name VARCHAR(255) NULL,
      name_zh VARCHAR(255) NULL,
      release_year SMALLINT UNSIGNED NULL,
      season_number SMALLINT UNSIGNED NOT NULL,
      is_ended TINYINT(1) NOT NULL DEFAULT 0,
      KEY IX_rss_media_season_year (season_number, release_year),
      KEY IX_rss_media_name_season_year (name, season_number, release_year),
      KEY IX_rss_media_name_zh_season_year (name_zh, season_number, release_year)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
  },
  {
    name: 'rss_downloads',
    columns: ['id', 'episodes', 'rss_name', 'rss_link', 'torrent_url', 'reason', 'media_id', 'type', 'source',
      'status', 'message', 'torrent_hash', 'torrent_files', 'created_at'],
    sql: `CREATE TABLE rss_downloads (
      id UUID NOT NULL PRIMARY KEY,
      episodes TEXT NOT NULL,
      rss_name VARCHAR(255) NULL,
      rss_link TEXT NULL,
      torrent_url TEXT NULL,
      reason TEXT NOT NULL,
      media_id UUID NOT NULL,
      type ENUM('episode', 'season') NOT NULL,
      source ENUM('rss', 'manual') NOT NULL DEFAULT 'rss',
      status VARCHAR(16) NOT NULL DEFAULT 'pending',
      message VARCHAR(255) NULL,
      torrent_hash VARCHAR(64) NULL,
      torrent_files JSON NULL,
      created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
      KEY IX_rss_downloads_media_id_type (media_id, type),
      KEY IX_rss_downloads_torrent_url (torrent_url(191)),
      KEY IX_rss_downloads_status_created_at (status, created_at, id),
      KEY IX_rss_downloads_torrent_hash (torrent_hash),
      CONSTRAINT FK_rss_downloads_media FOREIGN KEY (media_id) REFERENCES rss_media (id)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_uca1400_ai_ci`,
  },
];

/** 建立当前数据库结构，允许已完成开发期迁移的数据库登记相同基线。 */
export class InitializeSchema1796774420000 implements MigrationInterface {
  /** 校验已有业务表，创建缺失的表并补齐默认配置。 */
  async up(runner: QueryRunner): Promise<void> {
    const existing = new Set<string>();
    for (const { name, columns } of schema) {
      const table = await runner.getTable(name);
      if (!table) continue;
      const actual = new Set(table.columns.map(column => column.name));
      if (actual.size !== columns.length || columns.some(column => !actual.has(column))) {
        throw new Error(`数据库表 ${name} 与当前基线结构不一致，请先核对表结构`);
      }
      existing.add(name);
    }
    for (const { name, sql } of schema) {
      if (!existing.has(name)) await runner.query(sql);
    }

    const service = { baseUrl: null, apiKey: null, defaultModel: null };
    const defaults = [
      ['integration.jellyfin', service],
      ['integration.qbittorrent', service],
      ['integration.deepseek', { ...service, baseUrl: 'https://api.deepseek.com' }],
      ['rss.download', {
        enabled: false, scanIntervalMinutes: 15, queueAddIntervalSeconds: 10,
        syncFallbackEnabled: false, episodeCategory: null, seasonCategory: null,
      }],
      ['rss.download.notifications', { autoConfigure: false }],
    ] as const;
    await runner.query(
      'INSERT INTO system_configs (name, `value`) VALUES (?, ?), (?, ?), (?, ?), (?, ?), (?, ?)'
        + ' ON DUPLICATE KEY UPDATE name = VALUES(name)',
      defaults.flatMap(([name, value]) => [name, JSON.stringify(value)]),
    );
  }

  /** 阻止误回退基线并删除已有业务数据。 */
  async down(): Promise<void> {
    throw new Error('数据库基线不可回退，请通过后续迁移调整结构');
  }
}
