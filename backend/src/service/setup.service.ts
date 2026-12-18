import { ConflictException, Injectable } from '@nestjs/common';
import { UserRole } from '../model/user.entity';
import { UserService } from './user.service';

@Injectable()
export class SetupService {
  /** 注入负责查询和创建账号的用户服务。 */
  constructor(private readonly users: UserService) {}

  /** 用户表已有任何记录即视为已初始化，禁用和软删除的记录也计入。 */
  async status() {
    const initialized = await this.users.hasUsers();
    return { initialized };
  }

  /** 在用户表为空时创建管理员，并发通过空表检查的请求可各自创建。 */
  async createAdmin(username: string, password: string) {
    if (await this.users.hasUsers()) throw new ConflictException('系统已完成初始化');
    await this.users.create(username, password, UserRole.Admin);

    return { initialized: true };
  }
}
