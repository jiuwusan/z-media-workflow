import type { MigrationInterface, QueryRunner } from 'typeorm';
import { defaultRefreshWaitSeconds, mediaRecognitionConfigName } from '../media-recognition.model';

/** 单独建立 Jellyfin 识别记录和模块配置。 */
export class CreateMediaRecognitionRecords1797004800000 implements MigrationInterface {
  /** 新增记录表和默认刷新等待时间。 */
  async up(runner: QueryRunner): Promise<void> {
    await runner.query(`CREATE TABLE IF NOT EXISTS media_recognition_records (
      jellyfin_item_id VARCHAR(32) NOT NULL PRIMARY KEY,
      jellyfin_library_id VARCHAR(32) NOT NULL,
      media_type VARCHAR(8) NOT NULL,
      source_name TEXT NULL,
      parsed_name VARCHAR(255) NULL,
      parsed_year SMALLINT UNSIGNED NULL,
      selected_candidate TEXT NULL,
      match_method VARCHAR(8) NULL,
      status VARCHAR(16) NOT NULL DEFAULT 'pending',
      message VARCHAR(255) NULL,
      last_attempt_at DATETIME(3) NULL,
      last_task_id UUID NULL,
      recognized_at DATETIME(3) NULL,
      created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
      KEY IX_media_recognition_library_status_item (jellyfin_library_id, status, jellyfin_item_id)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);
    await runner.query('INSERT INTO system_configs (name, `value`) VALUES (?, ?) ON DUPLICATE KEY UPDATE name = VALUES(name)',
      [mediaRecognitionConfigName, JSON.stringify({ refreshWaitSeconds: defaultRefreshWaitSeconds })]);
  }

  /** 回退本迁移引入的识别记录和模块配置。 */
  async down(runner: QueryRunner): Promise<void> {
    await runner.query('DELETE FROM system_configs WHERE name = ?', [mediaRecognitionConfigName]);
    await runner.query('DROP TABLE IF EXISTS media_recognition_records');
  }
}
