import { createHash, randomBytes } from 'node:crypto';
import { GoneException, Injectable, ServiceUnavailableException } from '@nestjs/common';
import { sessionRenewalMilliseconds, sessionSeconds } from '../util/auth-request';
import type { AuthUser } from '../util/auth-request';
import { RedisService } from './redis.service';

// KEYS[1] 为当前令牌键，KEYS[2] 为单管理员状态键。当前部署使用单节点 Redis。
const readIdentity = `
local session = redis.call('GET', KEYS[1])
if not session then return false end
if session == 'replaced' then return 2 end
local version, generation = string.match(session, '^(%d+):(%x+)$')
if not version then return false end
local account = redis.call('GET', KEYS[2])
local prefix = version .. ':' .. generation .. ':'
if not account or string.sub(account, 1, #prefix) ~= prefix then return false end
local identity = string.sub(account, #prefix + 1)
if ARGV[1] == '' then return {identity, 0} end
local remaining = redis.call('PTTL', KEYS[1])
if remaining < 0 then return false end
if remaining > tonumber(ARGV[1]) then return {identity, 0} end
-- 校验和换发在同一脚本执行。旧键只保留短暂的冲突标记，不再用于鉴权。
redis.call('SET', KEYS[3], session, 'EX', ARGV[2])
redis.call('SET', KEYS[1], 'replaced', 'EX', 30)
return {identity, 1}
`;

const issueSession = `
if (redis.call('GET', KEYS[2]) or '') ~= ARGV[1] then return 0 end
redis.call('SET', KEYS[2], ARGV[2])
redis.call('SET', KEYS[1], ARGV[3], 'EX', ARGV[4])
redis.call('DEL', unpack(KEYS, 3))
return 1
`;

const revokeSession = `
if redis.call('GET', KEYS[1]) == 'replaced' then return 2 end
return redis.call('DEL', KEYS[1])
`;

/** 管理 Redis 中的单管理员鉴权状态和限时会话。 */
@Injectable()
export class SessionService {
  private readonly namespace = process.env.AUTH_SESSION_NAMESPACE?.trim() || 'v2';
  private readonly accountKey = `auth:account:${this.namespace}:admin`;

  /** 注入负责 Redis 连接和环境键前缀的服务。 */
  constructor(private readonly redis: RedisService) {}

  /** 在配置行锁内签发会话；若检测到 Redis 状态已变化，则拒绝覆盖。 */
  async issue(user: AuthUser, sessionVersion: number, rateKey: string, previousToken?: string): Promise<string> {
    const current = await this.redis.get(this.accountKey);
    const active = current?.match(/^(\d+):([a-f0-9]{32}):/);
    // 撤销、缓存丢失或版本变化后生成新标识，避免剩余的旧会话重新生效。
    const generation = active?.[1] === String(sessionVersion) ? active[2] : randomBytes(16).toString('hex');
    const token = randomBytes(32).toString('base64url');
    const keys = [this.sessionKey(token), this.accountKey, rateKey];
    if (previousToken) keys.push(this.sessionKey(previousToken));

    const issued = await this.redis.evaluate(issueSession, keys, [
      current ?? '',
      `${sessionVersion}:${generation}:${JSON.stringify(user)}`,
      `${sessionVersion}:${generation}`,
      String(sessionSeconds),
    ]);
    if (issued !== 1) throw new ServiceUnavailableException('会话状态发生变化，请重试');
    return token;
  }

  /** 核对会话及账号状态，在续期窗口内原子替换令牌。 */
  async authenticate(token: string, allowRenewal: boolean): Promise<{ user: AuthUser; replacement?: string } | 'replaced' | null> {
    const replacement = allowRenewal ? randomBytes(32).toString('base64url') : undefined;
    const keys = [this.sessionKey(token), this.accountKey];
    if (replacement) keys.push(this.sessionKey(replacement));
    const result = await this.redis.evaluate(readIdentity, keys, [
      replacement ? String(sessionRenewalMilliseconds) : '',
      String(sessionSeconds),
    ]);
    if (result === 2) return 'replaced';
    if (!Array.isArray(result) || typeof result[0] !== 'string') return null;
    return { user: JSON.parse(result[0]) as AuthUser, replacement: result[1] === 1 ? replacement : undefined };
  }

  /** 写入不可用标记，立即撤销全部已有会话。 */
  async revokeAll(): Promise<void> {
    await this.redis.set(this.accountKey, `revoked:${randomBytes(16).toString('hex')}`);
  }

  /** 删除单个会话，使其无法继续使用。 */
  async revokeToken(token: string): Promise<void> {
    // 若换发抢先完成，要求浏览器用新 Cookie 重试注销。
    const result = await this.redis.evaluate(revokeSession, [this.sessionKey(token)]);
    if (result === 2) throw new GoneException('会话已换发，请重试');
  }

  /** 使用令牌摘要生成业务键，避免在 Redis 保存浏览器令牌。 */
  private sessionKey(token: string): string {
    const digest = createHash('sha256').update(token).digest('hex');
    return `auth:session:${this.namespace}:${digest}`;
  }
}
