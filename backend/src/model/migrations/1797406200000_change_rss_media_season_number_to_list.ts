import type { MigrationInterface, QueryRunner } from 'typeorm';

/** 将 rss_media.season_number 升级为逗号分隔的两位季号串，以支持多季合集。 */
export class ChangeRssMediaSeasonNumberToList1797406200000 implements MigrationInterface {
  /** 变更列类型为 VARCHAR(128) 并幂等补齐存量单数字季号为两位（如 1 -> 01）。 */
  async up(runner: QueryRunner): Promise<void> {
    await runner.query('ALTER TABLE rss_media MODIFY COLUMN season_number VARCHAR(128) NOT NULL');
    await runner.query(`
      UPDATE rss_media
      SET season_number = LPAD(season_number, 2, '0')
      WHERE season_number REGEXP '^[0-9]$'
    `);
  }

  /** 回退时取逗号列表的首季转为无符号短整型。 */
  async down(runner: QueryRunner): Promise<void> {
    await runner.query(`
      UPDATE rss_media
      SET season_number = CAST(CAST(SUBSTRING_INDEX(season_number, ',', 1) AS UNSIGNED) AS CHAR)
      WHERE season_number REGEXP '^[0-9]+(,[0-9]+)*$'
    `);
    await runner.query('ALTER TABLE rss_media MODIFY COLUMN season_number SMALLINT UNSIGNED NOT NULL');
  }
}
