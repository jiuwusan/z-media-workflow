import { createHash, randomBytes } from 'node:crypto';
import { Injectable, ServiceUnavailableException } from '@nestjs/common';
import { sessionSeconds } from '../util/auth-request';
import type { AuthUser } from '../util/auth-request';
import { RedisService } from './redis.service';

// KEYS[2] 是已加环境前缀的账号键前缀。当前部署使用单节点 Redis。
const readIdentity = `
local session = redis.call('GET', KEYS[1])
if not session then return false end
local id, version, generation = string.match(session, '^(%d+):(%d+):(%x+)$')
if not id then return false end
local account = redis.call('GET', KEYS[2] .. id)
local prefix = version .. ':' .. generation .. ':'
if not account or string.sub(account, 1, #prefix) ~= prefix then return false end
return string.sub(account, #prefix + 1)
`;

const issueSession = `
if (redis.call('GET', KEYS[2]) or '') ~= ARGV[1] then return 0 end
redis.call('SET', KEYS[2], ARGV[2])
redis.call('SET', KEYS[1], ARGV[3], 'EX', ARGV[4])
redis.call('DEL', unpack(KEYS, 3))
return 1
`;

/** 管理 Redis 中的账号鉴权状态和限时会话。 */
@Injectable()
export class SessionService {
  private readonly namespace = process.env.AUTH_SESSION_NAMESPACE?.trim() || 'v2';
  private readonly accountPrefix = `auth:account:${this.namespace}:`;

  /** 注入负责 Redis 连接和环境键前缀的服务。 */
  constructor(private readonly redis: RedisService) {}

  /** 在账号行锁内签发会话；若检测到 Redis 状态已变化，则拒绝覆盖。 */
  async issue(user: AuthUser, sessionVersion: number, rateKey: string, previousToken?: string): Promise<string> {
    const key = this.accountPrefix + user.id;
    const current = await this.redis.get(key);
    const active = current?.match(/^(\d+):([a-f0-9]{32}):/);
    // 冻结、缓存丢失或版本变化后生成新标识，避免剩余的旧会话重新生效。
    const generation = active?.[1] === String(sessionVersion) ? active[2] : randomBytes(16).toString('hex');
    const token = randomBytes(32).toString('base64url');
    const keys = [this.sessionKey(token), key, rateKey];
    if (previousToken) keys.push(this.sessionKey(previousToken));

    const issued = await this.redis.evaluate(issueSession, keys, [
      current ?? '',
      `${sessionVersion}:${generation}:${JSON.stringify(user)}`,
      `${user.id}:${sessionVersion}:${generation}`,
      String(sessionSeconds),
    ]);
    if (issued !== 1) throw new ServiceUnavailableException('会话状态发生变化，请重试');
    return token;
  }

  /** 一次 Redis 调用核对会话与当前账号版本，并读取公开身份字段。 */
  async findUser(token: string): Promise<AuthUser | null> {
    const user = await this.redis.evaluate(readIdentity, [this.sessionKey(token), this.accountPrefix]);
    return typeof user === 'string' ? JSON.parse(user) as AuthUser : null;
  }

  /** 在账号行锁内写入不可用标记，立即撤销全部会话。 */
  async revokeAccount(id: number): Promise<void> {
    await this.redis.set(this.accountPrefix + id, `revoked:${randomBytes(16).toString('hex')}`);
  }

  /** 删除单个会话，使其无法继续使用。 */
  async revokeToken(token: string): Promise<void> {
    await this.redis.delete(this.sessionKey(token));
  }

  /** 使用令牌摘要生成业务键，避免在 Redis 保存浏览器令牌。 */
  private sessionKey(token: string): string {
    const digest = createHash('sha256').update(token).digest('hex');
    return `auth:session:${this.namespace}:${digest}`;
  }
}
