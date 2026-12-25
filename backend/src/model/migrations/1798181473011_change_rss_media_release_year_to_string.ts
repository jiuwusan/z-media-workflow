import type { MigrationInterface, QueryRunner } from 'typeorm';

/** 将 rss_media.release_year 升级为规范字符串（单年 YYYY 或电影合集起止年 YYYY,YYYY）。 */
export class ChangeRssMediaReleaseYearToString1798181473011 implements MigrationInterface {
  /** 变更列类型为 VARCHAR(16) NULL，存量整型年份自动转为等值字符串。 */
  async up(runner: QueryRunner): Promise<void> {
    await runner.query('ALTER TABLE rss_media MODIFY COLUMN release_year VARCHAR(16) NULL');
  }

  /** 回退时取逗号起止年的起始年份转为无符号短整型。 */
  async down(runner: QueryRunner): Promise<void> {
    await runner.query(`
      UPDATE rss_media
      SET release_year = CAST(CAST(SUBSTRING_INDEX(release_year, ',', 1) AS UNSIGNED) AS CHAR)
      WHERE release_year REGEXP '^[0-9]+(,[0-9]+)*$'
    `);
    await runner.query('ALTER TABLE rss_media MODIFY COLUMN release_year SMALLINT UNSIGNED NULL');
  }
}
