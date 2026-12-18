import { createHash } from 'node:crypto';
import { HttpException, HttpStatus, Injectable, UnauthorizedException } from '@nestjs/common';
import { ApiCode } from '../model/api-response.model';
import { User } from '../model/user.entity';
import type { AuthUser } from '../util/auth-request';
import { verifyPassword } from '../util/password';
import { DatabaseService } from './database.service';
import { RedisService } from './redis.service';
import { SessionService } from './session.service';

const dummyCredentials = { passwordHash: '0'.repeat(64), passwordSalt: '0'.repeat(32) };

/** 生成 Redis 键所需的摘要，避免在 Redis 中存储浏览器会话令牌。 */
function digest(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

@Injectable()
export class AuthService {
  /** 注入账号查询、限流和会话管理依赖。 */
  constructor(
    private readonly database: DatabaseService,
    private readonly redis: RedisService,
    private readonly sessions: SessionService,
  ) {}

  /** 校验账号密码，创建新的限时会话并撤销当前浏览器提交的旧会话。 */
  async login(username: string, password: string, previousToken?: string) {
    const users = await this.database.getRepository(User);
    const user = await users.findOne({
      where: { username },
      select: {
        id: true, username: true, role: true, isDisabled: true, isDeleted: true,
        passwordHash: true, passwordSalt: true, sessionVersion: true,
      },
    });
    // 查到账号后按账号 ID 限流，避免通过修改用户名大小写绕过。
    const account = user ? `id:${user.id}` : `name:${digest(username.toLowerCase())}`;
    const rateKey = `auth:login:${account}`;
    await this.recordAttempt(rateKey);

    // 不存在的账号也执行密码派生，使两种失败的处理流程一致。
    const valid = await verifyPassword(password, user ?? dummyCredentials);
    if (!user || !valid || user.isDisabled || user.isDeleted) {
      throw new UnauthorizedException({ code: ApiCode.InvalidCredentials, message: '账号或密码错误' });
    }

    return this.database.transaction(async manager => {
      // 密码验证后重新锁定并核对账号版本，避免与禁用、启用或删除并发时签发旧会话。
      const current = await manager.getRepository(User).findOne({
        where: { id: user.id, sessionVersion: user.sessionVersion, isDisabled: false, isDeleted: false },
        select: { id: true, username: true, role: true },
        lock: { mode: 'pessimistic_write' },
      });
      if (!current) {
        throw new UnauthorizedException({ code: ApiCode.InvalidCredentials, message: '账号或密码错误' });
      }
      const identity: AuthUser = { id: current.id, username: current.username, role: current.role };
      const token = await this.sessions.issue(identity, user.sessionVersion, rateKey, previousToken);
      return { user: identity, token };
    });
  }

  /** 撤销指定浏览器会话，使该令牌无法继续访问受保护接口。 */
  async logout(token: string): Promise<void> {
    await this.sessions.revokeToken(token);
  }

  /** 限制账号在 15 分钟内的登录尝试次数。 */
  private async recordAttempt(key: string): Promise<void> {
    if (await this.redis.incrementWithExpiry(key, 900) > 10) {
      throw new HttpException('尝试次数过多，请稍后再试', HttpStatus.TOO_MANY_REQUESTS);
    }
  }
}
