import type { MigrationInterface, QueryRunner } from 'typeorm';
import { jellyfinSubscriptionConfigName } from '../jellyfin-subscription.model';

/** 创建 Jellyfin 订阅管理所需的托管用户、订阅、版本快照与设备反馈四张业务表。 */
export class CreateJellyfinSubscriptions1797938100000 implements MigrationInterface {
  /** 建立四张表及其唯一索引与外键约束。 */
  async up(runner: QueryRunner): Promise<void> {
    await runner.query(`CREATE TABLE IF NOT EXISTS jellyfin_users (
      id UUID NOT NULL PRIMARY KEY,
      jellyfin_user_id VARCHAR(64) NOT NULL,
      jellyfin_username VARCHAR(256) NOT NULL,
      jellyfin_password VARCHAR(1024) NOT NULL,
      note VARCHAR(255) NULL,
      created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
      updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
      UNIQUE KEY UX_jellyfin_users_jf_id (jellyfin_user_id)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);

    await runner.query(`CREATE TABLE IF NOT EXISTS jellyfin_subscriptions (
      id CHAR(32) NOT NULL PRIMARY KEY,
      label VARCHAR(120) NOT NULL,
      user_id UUID NOT NULL,
      use_proxy TINYINT(1) NOT NULL DEFAULT 0,
      resolution VARCHAR(16) NOT NULL DEFAULT '1080p',
      total_bitrate_bps INT UNSIGNED NOT NULL DEFAULT 4000000,
      refresh_interval_seconds INT UNSIGNED NOT NULL DEFAULT 900,
      min_client_version_code INT UNSIGNED NOT NULL DEFAULT 72,
      enabled TINYINT(1) NOT NULL DEFAULT 1,
      current_revision INT UNSIGNED NOT NULL DEFAULT 1,
      token VARCHAR(128) COLLATE ascii_bin NOT NULL,
      created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
      updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
      UNIQUE KEY UX_jellyfin_sub_token (token),
      KEY IX_jellyfin_sub_user (user_id),
      CONSTRAINT FK_jellyfin_sub_user FOREIGN KEY (user_id) REFERENCES jellyfin_users (id) ON DELETE RESTRICT
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);

    await runner.query(`CREATE TABLE IF NOT EXISTS jellyfin_subscription_versions (
      id UUID NOT NULL PRIMARY KEY,
      subscription_id CHAR(32) NOT NULL,
      revision INT UNSIGNED NOT NULL,
      snapshot_json LONGTEXT NOT NULL,
      summary_json LONGTEXT NOT NULL,
      note VARCHAR(255) NOT NULL DEFAULT '',
      created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
      UNIQUE KEY UX_jellyfin_sub_ver (subscription_id, revision),
      CONSTRAINT FK_jellyfin_sub_ver_sub FOREIGN KEY (subscription_id) REFERENCES jellyfin_subscriptions (id) ON DELETE CASCADE
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);

    await runner.query(`CREATE TABLE IF NOT EXISTS jellyfin_subscription_feedbacks (
      id UUID NOT NULL PRIMARY KEY,
      subscription_id CHAR(32) NOT NULL,
      device_id VARCHAR(128) NOT NULL,
      platform VARCHAR(16) NOT NULL,
      version_code INT UNSIGNED NOT NULL,
      revision INT UNSIGNED NOT NULL,
      status VARCHAR(16) NOT NULL,
      error_code VARCHAR(32) NOT NULL DEFAULT '',
      seen_at DATETIME(3) NOT NULL,
      UNIQUE KEY UX_jellyfin_sub_fb_dev (subscription_id, device_id),
      KEY IX_jellyfin_sub_fb_seen (subscription_id, seen_at),
      CONSTRAINT FK_jellyfin_sub_fb_sub FOREIGN KEY (subscription_id) REFERENCES jellyfin_subscriptions (id) ON DELETE CASCADE
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);
  }

  /** 按外键依赖逆序移除四张表，并清理全局订阅配置键。 */
  async down(runner: QueryRunner): Promise<void> {
    await runner.query('DROP TABLE IF EXISTS jellyfin_subscription_feedbacks');
    await runner.query('DROP TABLE IF EXISTS jellyfin_subscription_versions');
    await runner.query('DROP TABLE IF EXISTS jellyfin_subscriptions');
    await runner.query('DROP TABLE IF EXISTS jellyfin_users');
    await runner.query('DELETE FROM system_configs WHERE name = ?', [jellyfinSubscriptionConfigName]);
  }
}
