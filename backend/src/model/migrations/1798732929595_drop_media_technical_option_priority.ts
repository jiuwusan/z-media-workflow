import type { MigrationInterface, QueryRunner } from 'typeorm';

/** 移除 media_technical_options 表的全局 priority 列，技术参数择优顺序改由单条下载规则 selected_options 保存的数组顺序决定。 */
export class DropMediaTechnicalOptionPriority1798732929595 implements MigrationInterface {
  /** 删除 media_technical_options.priority 列。 */
  async up(runner: QueryRunner): Promise<void> {
    await runner.query('ALTER TABLE media_technical_options DROP COLUMN priority');
  }

  /** 回退恢复 media_technical_options.priority 列及默认值 100。 */
  async down(runner: QueryRunner): Promise<void> {
    await runner.query(
      'ALTER TABLE media_technical_options '
      + 'ADD COLUMN priority INT UNSIGNED NOT NULL DEFAULT 100 AFTER aliases',
    );
  }
}
