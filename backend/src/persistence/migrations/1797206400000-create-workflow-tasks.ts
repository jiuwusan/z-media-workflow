import type { MigrationInterface, QueryRunner } from 'typeorm';

export class CreateWorkflowTasks1797206400000 implements MigrationInterface {
  async up(runner: QueryRunner): Promise<void> {
    await runner.query(`
      CREATE TABLE IF NOT EXISTS workflow_tasks (
        id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin PRIMARY KEY,
        kind VARCHAR(24) NOT NULL,
        state VARCHAR(12) NOT NULL,
        queue_key CHAR(64) CHARACTER SET ascii COLLATE ascii_bin NULL,
        mutation_key CHAR(64) CHARACTER SET ascii COLLATE ascii_bin NULL,
        permanent_key TINYINT(1) NOT NULL DEFAULT 0,
        available_at BIGINT UNSIGNED NOT NULL,
        created_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
        payload JSON NOT NULL,
        UNIQUE KEY uq_workflow_queue_key (queue_key),
        UNIQUE KEY uq_workflow_mutation_key (mutation_key),
        KEY ix_workflow_tasks_poll (state, available_at, id),
        KEY ix_workflow_tasks_kind (kind, state, created_at)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
    `);
    await runner.query(`
      CREATE TABLE IF NOT EXISTS workflow_media_progress (
        instance_id CHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
        media_id VARCHAR(128) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
        confirmed_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
        PRIMARY KEY (instance_id, media_id)
      ) ENGINE=InnoDB
    `);
  }

  async down(runner: QueryRunner): Promise<void> {
    await runner.query('DROP TABLE workflow_media_progress');
    await runner.query('DROP TABLE workflow_tasks');
  }
}
