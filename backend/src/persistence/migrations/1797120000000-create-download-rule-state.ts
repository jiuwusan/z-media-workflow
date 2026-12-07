import type { MigrationInterface, QueryRunner } from 'typeorm';
import { emptyDownloadState } from '../../model/download-rules';

export class CreateDownloadRuleState1797120000000 implements MigrationInterface {
  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      CREATE TABLE IF NOT EXISTS download_rule_state (
        id TINYINT UNSIGNED NOT NULL PRIMARY KEY,
        payload JSON NOT NULL
      ) ENGINE=InnoDB
    `);
    await queryRunner.query(`
      INSERT INTO download_rule_state (id, payload) VALUES (1, ?)
      ON DUPLICATE KEY UPDATE id = 1
    `, [JSON.stringify(emptyDownloadState())]);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query('DROP TABLE IF EXISTS download_rule_state');
  }
}
