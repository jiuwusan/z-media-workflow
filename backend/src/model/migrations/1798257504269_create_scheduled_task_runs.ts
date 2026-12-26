import type { MigrationInterface, QueryRunner } from 'typeorm';

/** 创建定时任务执行记录表 scheduled_task_runs，支撑按任务分页审计与 7 天留存裁剪。 */
export class CreateScheduledTaskRuns1798257504269 implements MigrationInterface {
  /** 新建 scheduled_task_runs 表及查询/裁剪所需索引。 */
  async up(runner: QueryRunner): Promise<void> {
    await runner.query(`CREATE TABLE IF NOT EXISTS scheduled_task_runs (
      id CHAR(36) NOT NULL PRIMARY KEY,
      task_key VARCHAR(64) NOT NULL,
      trigger_source VARCHAR(16) NOT NULL,
      status VARCHAR(16) NOT NULL,
      started_at DATETIME(3) NOT NULL,
      finished_at DATETIME(3) NULL,
      duration_ms INT UNSIGNED NULL,
      summary VARCHAR(255) NULL,
      error_message VARCHAR(500) NULL,
      KEY IX_scheduled_task_runs_task_started (task_key, started_at),
      KEY IX_scheduled_task_runs_started (started_at)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);
  }

  /** 回退本迁移：删除 scheduled_task_runs 表。 */
  async down(runner: QueryRunner): Promise<void> {
    await runner.query('DROP TABLE IF EXISTS scheduled_task_runs');
  }
}
