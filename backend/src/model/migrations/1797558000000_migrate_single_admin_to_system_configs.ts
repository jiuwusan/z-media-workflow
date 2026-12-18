import type { MigrationInterface, QueryRunner } from 'typeorm';

const adminConfigName = 'auth.admin';

type LegacyAdminRow = {
  username: string;
  passwordHash: string;
  passwordSalt: string;
  sessionVersion: number | string;
};

type ConfigValueRow = {
  value: string;
};

/** 切换为单管理员模式：将已有可用管理员凭据迁入 system_configs.auth.admin，并删除多用户表 users。 */
export class MigrateSingleAdminToSystemConfigs1797558000000 implements MigrationInterface {
  /** 迁移首个可用管理员到 system_configs（空库保持未初始化状态），然后移除 users 表。 */
  async up(runner: QueryRunner): Promise<void> {
    if (await runner.hasTable('users')) {
      const admins = await runner.query(`
        SELECT username, password_hash AS passwordHash, password_salt AS passwordSalt, session_version AS sessionVersion
        FROM users
        WHERE role = 'admin' AND is_deleted = 0 AND is_disabled = 0
        ORDER BY id ASC
        LIMIT 1
      `) as LegacyAdminRow[];
      const admin = admins[0];
      if (admin) {
        const value = JSON.stringify({
          username: admin.username,
          passwordHash: admin.passwordHash,
          passwordSalt: admin.passwordSalt,
          sessionVersion: Number(admin.sessionVersion) || 0,
        });
        await runner.query(
          'INSERT IGNORE INTO system_configs (name, value) VALUES (?, ?)',
          [adminConfigName, value],
        );
      }
      await runner.query('DROP TABLE IF EXISTS users');
    }
  }

  /** 回退时重建 users 表，并将 system_configs.auth.admin 还原为管理员账号记录。 */
  async down(runner: QueryRunner): Promise<void> {
    await runner.query(`CREATE TABLE IF NOT EXISTS users (
      id INT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
      username VARCHAR(64) NOT NULL,
      password_hash CHAR(64) NOT NULL,
      password_salt CHAR(32) NOT NULL,
      role ENUM('admin', 'user') NOT NULL,
      is_disabled TINYINT NOT NULL DEFAULT 0,
      is_deleted TINYINT NOT NULL DEFAULT 0,
      session_version INT UNSIGNED NOT NULL DEFAULT 0,
      UNIQUE KEY UQ_users_username (username)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);

    const rows = await runner.query(
      'SELECT `value` FROM system_configs WHERE name = ? LIMIT 1',
      [adminConfigName],
    ) as ConfigValueRow[];
    const raw = rows[0]?.value;
    if (raw) {
      try {
        const parsed = JSON.parse(raw) as Partial<LegacyAdminRow>;
        if (typeof parsed.username === 'string' && typeof parsed.passwordHash === 'string' && typeof parsed.passwordSalt === 'string') {
          await runner.query(
            `INSERT IGNORE INTO users (username, password_hash, password_salt, role, is_disabled, is_deleted, session_version)
             VALUES (?, ?, ?, 'admin', 0, 0, ?)`,
            [parsed.username, parsed.passwordHash, parsed.passwordSalt, Number(parsed.sessionVersion) || 0],
          );
        }
      } catch {
        // 配置损坏时跳过还原，避免阻断回退流程。
      }
      await runner.query('DELETE FROM system_configs WHERE name = ?', [adminConfigName]);
    }
  }
}
