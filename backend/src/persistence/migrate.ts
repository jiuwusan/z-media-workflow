import { DataSource } from 'typeorm';
import { EnvironmentError, validateEnvironment } from '../config/environment';
import { mysqlOptions } from './mysql-options';

async function migrate(): Promise<void> {
  const environment = validateEnvironment(process.env);
  const dataSource = new DataSource(mysqlOptions((key) => environment[key]));
  await dataSource.initialize();
  try {
    const migrations = await dataSource.runMigrations({ transaction: 'none' });
    console.log(`已应用 ${migrations.length} 个数据库迁移`);
  } finally {
    await dataSource.destroy();
  }
}

void migrate().catch((error: unknown) => {
  console.error(error instanceof EnvironmentError ? error.message : '数据库迁移失败，请检查连接和数据库权限');
  process.exitCode = 1;
});
