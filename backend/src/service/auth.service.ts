import { createHash } from 'node:crypto';
import { HttpException, HttpStatus, Injectable, UnauthorizedException } from '@nestjs/common';
import { ApiCode } from '../model/api-response.model';
import { SystemConfig } from '../model/system-config.entity';
import { adminConfigName, readAdminCredentials } from '../util/auth-request';
import type { AuthUser } from '../util/auth-request';
import { verifyPassword } from '../util/password';
import { DatabaseService } from './database.service';
import { RedisService } from './redis.service';
import { SessionService } from './session.service';

const dummyCredentials = { passwordHash: '0'.repeat(64), passwordSalt: '0'.repeat(32) };

/** 生成 Redis 键所需的摘要，避免在 Redis 中直接暴露尝试过的用户名。 */
function digest(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

@Injectable()
export class AuthService {
  /** 注入数据库、限流与会话管理服务。 */
  constructor(
    private readonly database: DatabaseService,
    private readonly redis: RedisService,
    private readonly sessions: SessionService,
  ) {}

  /** 校验 system_configs.auth.admin 凭据，签发限时会话并撤销当前浏览器提交的旧会话。 */
  async login(username: string, password: string, previousToken?: string) {
    const configs = await this.database.getRepository(SystemConfig);
    const row = await configs.findOneBy({ name: adminConfigName });
    const admin = readAdminCredentials(row?.value);
    const matchedName = admin !== null && admin.username.toLowerCase() === username.toLowerCase();
    // 命中管理员用户名（忽略大小写）时统一归入管理员限流桶，避免通过变换大小写绕过。
    const rateKey = matchedName ? 'auth:login:admin' : `auth:login:name:${digest(username.toLowerCase())}`;
    await this.recordAttempt(rateKey);

    // 未初始化或用户名不匹配时仍执行密码派生，保持失败耗时一致。
    const valid = await verifyPassword(password, admin ?? dummyCredentials);
    if (!admin || admin.username !== username || !valid) {
      throw new UnauthorizedException({ code: ApiCode.InvalidCredentials, message: '账号或密码错误' });
    }

    return this.database.transaction(async manager => {
      // 密码校验后加行锁复核凭据版本，避免与凭据更新并发时签发旧版本会话。
      const locked = await manager.getRepository(SystemConfig).findOne({
        where: { name: adminConfigName },
        lock: { mode: 'pessimistic_write' },
      });
      const current = readAdminCredentials(locked?.value);
      if (!current || current.username !== admin.username || current.sessionVersion !== admin.sessionVersion) {
        throw new UnauthorizedException({ code: ApiCode.InvalidCredentials, message: '账号或密码错误' });
      }
      const identity: AuthUser = { username: current.username };
      const token = await this.sessions.issue(identity, current.sessionVersion, rateKey, previousToken);
      return { user: identity, token };
    });
  }

  /** 撤销指定浏览器会话，使该令牌无法继续访问受保护接口。 */
  async logout(token: string): Promise<void> {
    await this.sessions.revokeToken(token);
  }

  /** 限制 15 分钟内的登录尝试次数。 */
  private async recordAttempt(key: string): Promise<void> {
    if (await this.redis.incrementWithExpiry(key, 900) > 10) {
      throw new HttpException('尝试次数过多，请稍后再试', HttpStatus.TOO_MANY_REQUESTS);
    }
  }
}
