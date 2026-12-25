import type { MigrationInterface, QueryRunner } from 'typeorm';

/** 为 RSS 简介兜底回写扩展 rss_media.root_dir / description 以及 media_recognition_records.extra / match_method。 */
export class AddDescriptionFallback1798191882119 implements MigrationInterface {
  /** 新增目录关联字段、简介字段及识别记录扩展 JSON 列，并扩容 match_method。 */
  async up(runner: QueryRunner): Promise<void> {
    await runner.query(
      'ALTER TABLE rss_media '
      + 'ADD COLUMN root_dir VARCHAR(255) NULL AFTER mixed_dir, '
      + 'ADD COLUMN description TEXT NULL AFTER root_dir, '
      + 'ADD INDEX IX_rss_media_type_root_dir (type, root_dir), '
      + 'ADD INDEX IX_rss_media_type_mixed_dir (type, mixed_dir)',
    );
    await runner.query(
      'ALTER TABLE media_recognition_records '
      + 'MODIFY COLUMN match_method VARCHAR(16) NULL, '
      + 'ADD COLUMN extra JSON NULL AFTER selected_candidate',
    );
  }

  /** 回退识别记录扩展列并恢复 match_method 长度，移除 rss_media 新增列与索引。 */
  async down(runner: QueryRunner): Promise<void> {
    await runner.query('UPDATE media_recognition_records SET match_method = NULL WHERE CHAR_LENGTH(match_method) > 8');
    await runner.query(
      'ALTER TABLE media_recognition_records '
      + 'DROP COLUMN extra, '
      + 'MODIFY COLUMN match_method VARCHAR(8) NULL',
    );
    await runner.query(
      'ALTER TABLE rss_media '
      + 'DROP INDEX IX_rss_media_type_mixed_dir, '
      + 'DROP INDEX IX_rss_media_type_root_dir, '
      + 'DROP COLUMN description, '
      + 'DROP COLUMN root_dir',
    );
  }
}
