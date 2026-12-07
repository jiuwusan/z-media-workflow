import type { MysqlConnectionOptions } from 'typeorm/driver/mysql/MysqlConnectionOptions';
import type { Environment } from '../config/environment';
import { Administrator } from './administrator.entity';
import { CreateAdministrators1796601600000 } from './migrations/1796601600000-create-administrators';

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
    entities: [Administrator],
    migrations: [CreateAdministrators1796601600000],
    synchronize: false,
  };
}
