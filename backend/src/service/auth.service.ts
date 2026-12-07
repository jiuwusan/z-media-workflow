import { HttpException, HttpStatus, Injectable, ServiceUnavailableException, UnauthorizedException } from '@nestjs/common';
import { createHash, randomBytes } from 'node:crypto';
import { ConfigService } from '@nestjs/config';
import type { Environment } from '../config/environment';
import { AdministratorRepository } from '../persistence/administrator.repository';
import { RedisConnection } from '../persistence/redis.connection';
import { verifyPassword } from '../util/password';

export const SESSION_MAX_AGE = 8 * 60 * 60;
const COUNT_LOGIN = `
  local attempts = redis.call('INCR', KEYS[1])
  if attempts == 1 then redis.call('EXPIRE', KEYS[1], 60) end
  return attempts
`;

async function waitForRedis<T>(command: Promise<T>): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error('Redis operation timed out')), 2000);
  });

  try {
    return await Promise.race([command, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

@Injectable()
export class AuthService {
  private readonly prefix: string;

  constructor(
    private readonly administrators: AdministratorRepository,
    private readonly redis: RedisConnection,
    config: ConfigService<Environment, true>,
  ) {
    this.prefix = `z-media-workflow:${config.get('MYSQL_DATABASE', { infer: true })}:auth:`;
  }

  async login(username: string, password: string, clientAddress: string, previousToken?: string): Promise<string> {
    try {
      const client = this.client();
      const attemptsKey = this.prefix + 'login-attempts:' + createHash('sha256').update(clientAddress).digest('hex');
      const attempts = await waitForRedis(client.eval(COUNT_LOGIN, { keys: [attemptsKey] }));
      if (Number(attempts) > 10) {
        throw new HttpException('登录尝试过于频繁，请稍后重试', HttpStatus.TOO_MANY_REQUESTS);
      }

      const administrator = await this.administrators.findForLogin(username);
      if (!administrator || administrator.username !== username ||
          !await verifyPassword(password, administrator.passwordHash)) {
        throw new UnauthorizedException('用户名或密码错误');
      }

      const token = randomBytes(32).toString('hex');
      await this.revoke(previousToken);
      await waitForRedis(this.client().set(this.sessionKey(token), '1', { EX: SESSION_MAX_AGE }));
      return token;
    } catch (error) {
      if (error instanceof HttpException) {
        throw error;
      }
      throw new ServiceUnavailableException('暂时无法登录，请稍后重试');
    }
  }

  async isAuthenticated(token: string | undefined): Promise<boolean> {
    if (!token) {
      return false;
    }

    try {
      return await waitForRedis(this.client().get(this.sessionKey(token))) === '1';
    } catch {
      throw new ServiceUnavailableException('暂时无法验证会话，请稍后重试');
    }
  }

  async revoke(token: string | undefined): Promise<void> {
    if (token) {
      try {
        await waitForRedis(this.client().del(this.sessionKey(token)));
      } catch {
        throw new ServiceUnavailableException('暂时无法结束会话，请稍后重试');
      }
    }
  }

  private client() {
    return this.redis.client.withCommandOptions({ abortSignal: AbortSignal.timeout(2000) });
  }

  private sessionKey(token: string): string {
    return this.prefix + 'session:' + createHash('sha256').update(token).digest('hex');
  }
}
