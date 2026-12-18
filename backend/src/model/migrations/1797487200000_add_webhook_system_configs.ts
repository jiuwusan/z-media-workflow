import type { MigrationInterface, QueryRunner } from 'typeorm';

/** 初始化飞书与钉钉 Webhook 系统配置默认空记录。 */
export class AddWebhookSystemConfigs1797487200000 implements MigrationInterface {
  /** 幂等插入飞书与钉钉默认配置，保留已有记录不覆盖。 */
  async up(runner: QueryRunner): Promise<void> {
    const empty = JSON.stringify({ webhookUrl: null, secret: null });
    await runner.query(
      'INSERT IGNORE INTO system_configs (name, value) VALUES (?, ?), (?, ?)',
      ['integration.feishu', empty, 'integration.dingtalk', empty],
    );
  }

  /** 删除本迁移新增的飞书与钉钉系统配置记录。 */
  async down(runner: QueryRunner): Promise<void> {
    await runner.query("DELETE FROM system_configs WHERE name IN ('integration.feishu', 'integration.dingtalk')");
  }
}
