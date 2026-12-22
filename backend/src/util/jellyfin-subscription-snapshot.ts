import { randomBytes } from 'node:crypto';
import { BadRequestException, ServiceUnavailableException } from '@nestjs/common';
import type { EntityManager } from 'typeorm';
import {
  directMinClientVersionCode,
  jellyfinSubscriptionSchemaVersion,
} from '../model/jellyfin-subscription.model';
import type {
  JellyfinSubscriptionProxy,
  JellyfinSubscriptionSettings,
  JellyfinSubscriptionSnapshot,
  JellyfinSubscriptionVersionSummary,
} from '../model/jellyfin-subscription.model';
import { JellyfinSubscription } from '../model/jellyfin-subscription.entity';
import { JellyfinSubscriptionVersion } from '../model/jellyfin-subscription-version.entity';
import type { JellyfinUser } from '../model/jellyfin-user.entity';
import { isJsonObject } from './rss-items';

const serverInstanceIdPattern = /^[0-9a-f]{32}$/;
const hostUnsafePattern = /[\u0000-\u0020\u007f/\\?#@]/;

/** 生成 32 位小写十六进制标识（用于 serverInstanceId 与订阅 ID）。 */
export function randomHex32(): string {
  return randomBytes(16).toString('hex');
}

/** 创建默认的订阅全局配置，生成持久化的服务端实例标识。 */
export function defaultSubscriptionSettings(): JellyfinSubscriptionSettings {
  return {
    serverInstanceId: randomHex32(),
    clientBaseUrl: null,
    proxy: null,
  };
}

/** 规范化读取到的全局订阅配置，保证字段结构完整。 */
export function normalizeSubscriptionSettings(raw: unknown): JellyfinSubscriptionSettings {
  if (!isJsonObject(raw)) return defaultSubscriptionSettings();
  const serverInstanceId = typeof raw.serverInstanceId === 'string' && serverInstanceIdPattern.test(raw.serverInstanceId)
    ? raw.serverInstanceId
    : randomHex32();
  const clientBaseUrl = typeof raw.clientBaseUrl === 'string' && raw.clientBaseUrl.trim()
    ? raw.clientBaseUrl.trim().replace(/\/+$/u, '')
    : null;
  let proxy: JellyfinSubscriptionProxy | null = null;
  if (isJsonObject(raw.proxy) && typeof raw.proxy.host === 'string' && raw.proxy.host.trim()
    && typeof raw.proxy.port === 'number' && Number.isInteger(raw.proxy.port)
    && raw.proxy.port >= 1 && raw.proxy.port <= 65535) {
    proxy = {
      type: 'http',
      host: raw.proxy.host.trim(),
      port: raw.proxy.port,
      username: typeof raw.proxy.username === 'string' ? raw.proxy.username : '',
      password: typeof raw.proxy.password === 'string' ? raw.proxy.password : '',
    };
  }
  return { serverInstanceId, clientBaseUrl, proxy };
}

/** 校验可选的客户端覆盖 Jellyfin 访问地址（留空返回 null）。 */
export function parseClientBaseUrl(value: unknown): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string') throw new BadRequestException('客户端访问地址格式无效');
  const trimmed = value.trim();
  if (!trimmed) return null;
  if (!/^https?:\/\//i.test(trimmed) || /[?#\u0000-\u0020\u007f\\]/.test(trimmed)) {
    throw new BadRequestException('请填写有效的 HTTP 或 HTTPS 客户端访问地址');
  }
  const parsed = URL.parse(trimmed);
  if (!parsed || parsed.username || parsed.password || parsed.href.length > 2048) {
    throw new BadRequestException('客户端访问地址无效或包含凭据');
  }
  return parsed.href.replace(/\/+$/u, '');
}

/** 校验并合并全局唯一 HTTP 代理表单；支持密码留空保留原值与清除代理认证。 */
export function parseGlobalProxy(
  raw: unknown,
  existing: JellyfinSubscriptionProxy | null,
): JellyfinSubscriptionProxy | null {
  if (raw === null) return null;
  if (!isJsonObject(raw)) throw new BadRequestException('代理配置格式无效');

  if (typeof raw.host !== 'string') throw new BadRequestException('请填写代理主机地址');
  const host = raw.host.trim();
  if (!host || host.length > 253 || hostUnsafePattern.test(host)) {
    throw new BadRequestException('代理主机地址格式无效');
  }
  const probeUrl = URL.parse(`http://${host.includes(':') && !host.startsWith('[') ? `[${host}]` : host}`);
  if (!probeUrl || !probeUrl.hostname) {
    throw new BadRequestException('代理主机地址格式无效');
  }

  const port = typeof raw.port === 'number' ? raw.port : Number.NaN;
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new BadRequestException('代理端口必须为 1 到 65535 的整数');
  }

  const clearAuth = raw.clearAuth === true;
  if (clearAuth) {
    return { type: 'http', host, port, username: '', password: '' };
  }

  if (raw.username !== undefined && raw.username !== null && typeof raw.username !== 'string') {
    throw new BadRequestException('代理账号格式无效');
  }
  if (raw.password !== undefined && raw.password !== null && typeof raw.password !== 'string') {
    throw new BadRequestException('代理密码格式无效');
  }

  const username = typeof raw.username === 'string' ? raw.username.trim() : '';
  if (username.length > 256 || /[\u0000-\u001f\u007f]/.test(username)) {
    throw new BadRequestException('代理账号格式无效');
  }

  const inputPassword = typeof raw.password === 'string' ? raw.password : '';
  if (inputPassword.length > 1024 || /[\u0000-\u001f\u007f]/.test(inputPassword)) {
    throw new BadRequestException('代理密码格式无效');
  }

  if (!username) {
    if (inputPassword) throw new BadRequestException('填写代理密码时必须同时填写代理账号');
    return { type: 'http', host, port, username: '', password: '' };
  }

  // 编辑代理时密码框留空沿用已有密码，避免管理员每次修改端口或备注都必须重填密码。
  const password = inputPassword || existing?.password || '';
  return { type: 'http', host, port, username, password };
}

/** 比较两份代理配置是否完全一致。 */
export function proxiesEqual(a: JellyfinSubscriptionProxy | null, b: JellyfinSubscriptionProxy | null): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return a.type === b.type && a.host === b.host && a.port === b.port
    && a.username === b.username && a.password === b.password;
}

/** 计算下发给客户端的有效 Jellyfin 地址：clientBaseUrl 优先，否则回退系统全局地址。 */
export function resolveEffectiveJellyfinBaseUrl(
  settings: JellyfinSubscriptionSettings,
  globalBaseUrl: string | null,
): string | null {
  return settings.clientBaseUrl || (globalBaseUrl ? globalBaseUrl.replace(/\/+$/u, '') : null);
}

/** 强制解析有效 Jellyfin 地址，缺失时返回服务未就绪异常。 */
export function requireEffectiveJellyfinBaseUrl(
  settings: JellyfinSubscriptionSettings,
  globalBaseUrl: string | null,
): string {
  const resolved = resolveEffectiveJellyfinBaseUrl(settings, globalBaseUrl);
  if (!resolved) {
    throw new ServiceUnavailableException('请先在系统配置中配置 Jellyfin 服务地址，或填写客户端访问地址');
  }
  return resolved;
}

/** 根据订阅记录、托管用户与全局配置组装下发快照与脱敏版本摘要。 */
export function buildSubscriptionArtifact(params: {
  subscription: Pick<
    JellyfinSubscription,
    'id' | 'useProxy' | 'resolution' | 'totalBitrateBps' | 'refreshIntervalSeconds' | 'minClientVersionCode'
  >;
  user: Pick<JellyfinUser, 'jellyfinUsername' | 'jellyfinPassword'>;
  settings: JellyfinSubscriptionSettings;
  jellyfinBaseUrl: string;
  revision: number;
}): { snapshot: JellyfinSubscriptionSnapshot; summary: JellyfinSubscriptionVersionSummary; effectiveMinClientVersionCode: number } {
  const { subscription, user, settings, jellyfinBaseUrl, revision } = params;
  if (subscription.useProxy && !settings.proxy) {
    throw new BadRequestException('尚未配置全局 HTTP 代理，无法启用代理模式');
  }
  const proxy = subscription.useProxy ? settings.proxy : null;
  // 直连模式要求客户端支持显式 Proxy.NO_PROXY，自动将最低版本抬升至 72。
  const effectiveMinClientVersionCode = subscription.useProxy
    ? subscription.minClientVersionCode
    : Math.max(subscription.minClientVersionCode, directMinClientVersionCode);

  const snapshot: JellyfinSubscriptionSnapshot = {
    schemaVersion: jellyfinSubscriptionSchemaVersion,
    serverInstanceId: settings.serverInstanceId,
    subscriptionId: subscription.id,
    revision,
    minClientVersionCode: effectiveMinClientVersionCode,
    refreshIntervalSeconds: subscription.refreshIntervalSeconds,
    connection: {
      proxy: proxy ? { ...proxy } : null,
      jellyfin: {
        baseUrl: jellyfinBaseUrl,
        username: user.jellyfinUsername,
        password: user.jellyfinPassword,
      },
    },
    playback: {
      resolution: subscription.resolution,
      totalBitrateBps: subscription.totalBitrateBps,
    },
  };

  const summary: JellyfinSubscriptionVersionSummary = {
    useProxy: subscription.useProxy,
    proxyHost: proxy?.host ?? null,
    proxyPort: proxy?.port ?? null,
    jellyfinBaseUrl,
    jellyfinUsername: user.jellyfinUsername,
    resolution: subscription.resolution,
    totalBitrateBps: subscription.totalBitrateBps,
    refreshIntervalSeconds: subscription.refreshIntervalSeconds,
    minClientVersionCode: effectiveMinClientVersionCode,
  };

  return { snapshot, summary, effectiveMinClientVersionCode };
}

/** 对比两份下发快照除 revision 外的内容是否一致，用于避免无实质变更时无意义递增版本。 */
export function snapshotPayloadEqual(a: JellyfinSubscriptionSnapshot, b: JellyfinSubscriptionSnapshot): boolean {
  return JSON.stringify({ ...a, revision: 0 }) === JSON.stringify({ ...b, revision: 0 });
}

/** 在指定事务中为受影响的启用订阅批量重算并发布新版本，返回实际生成新版本的条数。 */
export async function republishSubscriptionsInTransaction(params: {
  manager: EntityManager;
  subscriptions: JellyfinSubscription[];
  usersById: Map<string, JellyfinUser>;
  settings: JellyfinSubscriptionSettings;
  jellyfinBaseUrl: string;
  note: string;
}): Promise<number> {
  const { manager, subscriptions, usersById, settings, jellyfinBaseUrl, note } = params;
  if (!subscriptions.length) return 0;

  const subRepo = manager.getRepository(JellyfinSubscription);
  const verRepo = manager.getRepository(JellyfinSubscriptionVersion);
  let synced = 0;

  for (const subscription of subscriptions) {
    if (!subscription.enabled) continue;
    const user = usersById.get(subscription.userId);
    if (!user) continue;

    const latest = await verRepo.findOneBy({
      subscriptionId: subscription.id,
      revision: subscription.currentRevision,
    });
    const nextRevision = subscription.currentRevision + 1;
    const { snapshot, summary, effectiveMinClientVersionCode } = buildSubscriptionArtifact({
      subscription,
      user,
      settings,
      jellyfinBaseUrl,
      revision: nextRevision,
    });

    if (latest) {
      try {
        const previous = JSON.parse(latest.snapshotJson) as JellyfinSubscriptionSnapshot;
        if (snapshotPayloadEqual(previous, snapshot)) continue;
      } catch {
        // 旧快照解析失败时允许直接生成新的有效快照覆盖。
      }
    }

    subscription.currentRevision = nextRevision;
    subscription.minClientVersionCode = effectiveMinClientVersionCode;
    await subRepo.save(subscription);
    await verRepo.save(verRepo.create({
      subscriptionId: subscription.id,
      revision: nextRevision,
      snapshotJson: JSON.stringify(snapshot),
      summaryJson: summary,
      note,
    }));
    synced += 1;
  }

  return synced;
}
