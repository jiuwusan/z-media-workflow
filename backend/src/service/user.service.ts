import { ConflictException, ForbiddenException, Injectable, NotFoundException, UnauthorizedException } from '@nestjs/common';
import { QueryFailedError } from 'typeorm';
import { User, UserRole } from '../model/user.entity';
import { hashPassword } from '../util/password';
import { DatabaseService } from './database.service';
import { SessionService } from './session.service';

/** 用户管理接口可返回的账号字段。 */
type UserSummary = Pick<User, 'id' | 'username' | 'role' | 'isDisabled' | 'isDeleted'>;
type StatusChange = 'disable' | 'enable' | 'delete';
const summaryFields = { id: true, username: true, role: true, isDisabled: true, isDeleted: true } as const;

@Injectable()
export class UserService {
  /** 注入数据库和账号会话服务。 */
  constructor(private readonly database: DatabaseService, private readonly sessions: SessionService) {}

  /** 判断用户表是否已有记录，禁用和软删除的记录也计入。 */
  async hasUsers(): Promise<boolean> {
    const users = await this.database.getRepository(User);
    return users.exists();
  }

  /** 读取用户管理列表所需的字段，最新账号排在前面。 */
  async list(): Promise<UserSummary[]> {
    const users = await this.database.getRepository(User);
    return users.find({
      select: summaryFields,
      order: { id: 'DESC' },
    });
  }

  /** 更新账号状态，并在同一事务内保护最后一名可用管理员及更新会话版本。 */
  async changeStatus(actorId: number, id: number, action: StatusChange): Promise<UserSummary> {
    const invalidatesSession = action !== 'enable';
    if (actorId === id && invalidatesSession) {
      throw new ForbiddenException('不能禁用或删除自己的账号');
    }

    return this.database.transaction(async manager => {
      const users = manager.getRepository(User);
      // 状态更新时按相同顺序锁定可用管理员，后续事务重新读取剩余账号。
      const availableAdmins = await users.createQueryBuilder('user')
        .select('user.id')
        .where({ role: UserRole.Admin, isDisabled: false, isDeleted: false })
        .orderBy('user.id', 'ASC')
        .setLock('pessimistic_write')
        .getMany();
      // 操作者必须保持可用，且无法禁用或删除自己，因此事务提交后仍有可用管理员。
      if (!availableAdmins.some(admin => admin.id === actorId)) {
        throw new UnauthorizedException('请先登录');
      }

      const user = await users.findOne({
        where: { id },
        select: { ...summaryFields, sessionVersion: true },
        lock: { mode: 'pessimistic_write' },
      });
      if (!user) throw new NotFoundException('用户不存在');
      if (user.isDeleted) throw new ConflictException('用户已删除');

      const { sessionVersion, ...summary } = user;
      if (action !== 'delete' && summary.isDisabled === (action === 'disable')) return summary;

      // 持有账号行锁时先撤销会话，再写入数据库，避免更新完成后仍接受旧会话。
      if (invalidatesSession) await this.sessions.revokeAccount(id);
      if (action === 'delete') summary.isDeleted = true;
      else summary.isDisabled = action === 'disable';
      await users.update(id, {
        isDisabled: summary.isDisabled,
        isDeleted: summary.isDeleted,
        sessionVersion: sessionVersion + Number(invalidatesSession),
      });
      return summary;
    });
  }

  /** 创建可用账号并返回公开字段，用户名冲突时返回业务错误。 */
  async create(username: string, password: string, role: UserRole): Promise<UserSummary> {
    const users = await this.database.getRepository(User);
    const credentials = await hashPassword(password);
    const isDisabled = false;
    const isDeleted = false;
    try {
      const result = await users.insert({ username, role, ...credentials, isDisabled, isDeleted });
      return { id: result.identifiers[0].id, username, role, isDisabled, isDeleted };
    } catch (error) {
      if (error instanceof QueryFailedError && (error.driverError as { code?: string }).code === 'ER_DUP_ENTRY') {
        throw new ConflictException('用户名已存在');
      }
      throw error;
    }
  }
}
