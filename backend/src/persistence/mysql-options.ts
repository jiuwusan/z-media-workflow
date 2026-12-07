import type { MysqlConnectionOptions } from 'typeorm/driver/mysql/MysqlConnectionOptions';
import type { Environment } from '../config/environment';
import { Administrator } from './administrator.entity';
import { CreateAdministrators1796601600000 } from './migrations/1796601600000-create-administrators';
import { RenameAdministratorsToUsers1796688000000 } from './migrations/1796688000000-rename-administrators-to-users';
import { CreateSettings1796774400000 } from './migrations/1796774400000-create-settings';
import { UpdateSettingsColumns1796860800000 } from './migrations/1796860800000-update-settings-columns';
import { AddSettingsCreatedAt1796947200000 } from './migrations/1796947200000-add-settings-created-at';
import { RenameSettingsToSystemConfigs1797033600000 } from './migrations/1797033600000-rename-settings-to-system-configs';
import { CreateDownloadRuleState1797120000000 } from './migrations/1797120000000-create-download-rule-state';
import { CreateWorkflowTasks1797206400000 } from './migrations/1797206400000-create-workflow-tasks';
import { Setting } from './setting.entity';

type ReadConfig = <Key extends keyof Environment>(key: Key) => Environment[Key];

export function mysqlOptions(read: ReadConfig): MysqlConnectionOptions {
  return {
    type: 'mysql',
    host: read('MYSQL_HOST'),
    port: read('MYSQL_PORT'),
    username: read('MYSQL_USER'),
    password: read('MYSQL_PASSWORD'),
    database: read('MYSQL_DATABASE'),
    charset: 'utf8mb4',
    connectTimeout: 3000,
    ssl: read('MYSQL_TLS') ? { rejectUnauthorized: true, verifyIdentity: true } : undefined,
    extra: {
      waitForConnections: false,
      allowPublicKeyRetrieval: read('MYSQL_ALLOW_PUBLIC_KEY_RETRIEVAL'),
    },
    entities: [Administrator, Setting],
    migrations: [
      CreateAdministrators1796601600000,
      RenameAdministratorsToUsers1796688000000,
      CreateSettings1796774400000,
      UpdateSettingsColumns1796860800000,
      AddSettingsCreatedAt1796947200000,
      RenameSettingsToSystemConfigs1797033600000,
      CreateDownloadRuleState1797120000000,
      CreateWorkflowTasks1797206400000,
    ],
    synchronize: false,
  };
}
