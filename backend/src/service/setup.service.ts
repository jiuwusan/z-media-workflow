import { ConflictException, Injectable } from '@nestjs/common';
import { QueryFailedError } from 'typeorm';
import { SystemConfig } from '../model/system-config.entity';
import { adminConfigName, readAdminCredentials } from '../util/auth-request';
import { hashPassword } from '../util/password';
import { DatabaseService } from './database.service';

@Injectable()
export class SetupService {
  /** 注入数据库服务，以 system_configs.auth.admin 作为唯一初始化依据。 */
  constructor(private readonly database: DatabaseService) {}

  /** 判断 system_configs 中是否已保存有效的单管理员凭据。 */
  async status() {
    const configs = await this.database.getRepository(SystemConfig);
    const row = await configs.findOneBy({ name: adminConfigName });
    return { initialized: readAdminCredentials(row?.value) !== null };
  }

  /** 在未初始化时原子写入唯一管理员凭据；利用主键唯一约束防止并发重复初始化。 */
  async createAdmin(username: string, password: string) {
    const configs = await this.database.getRepository(SystemConfig);
    const existing = await configs.findOneBy({ name: adminConfigName });
    if (readAdminCredentials(existing?.value) !== null) {
      throw new ConflictException('系统已完成初始化');
    }

    const credentials = await hashPassword(password);
    try {
      await configs.insert({
        name: adminConfigName,
        value: { username, ...credentials, sessionVersion: 0 },
      });
    } catch (error) {
      if (error instanceof QueryFailedError && (error.driverError as { code?: string }).code === 'ER_DUP_ENTRY') {
        throw new ConflictException('系统已完成初始化');
      }
      throw error;
    }

    return { initialized: true };
  }
}
