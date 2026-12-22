import { randomBytes } from 'node:crypto';
import {
  BadRequestException,
  ConflictException,
  HttpException,
  HttpStatus,
  Injectable,
  NotFoundException,
  UnauthorizedException,
} from '@nestjs/common';
import { In } from 'typeorm';
import { ApiCode } from '../model/api-response.model';
import { JellyfinSubscriptionFeedback } from '../model/jellyfin-subscription-feedback.entity';
import { JellyfinSubscriptionVersion } from '../model/jellyfin-subscription-version.entity';
import { JellyfinSubscription } from '../model/jellyfin-subscription.entity';
import {
  defaultMinClientVersionCode,
  defaultRefreshIntervalSeconds,
  jellyfinSubscriptionBitrates,
  jellyfinSubscriptionFeedbackErrors,
  jellyfinSubscriptionFeedbackPlatforms,
  jellyfinSubscriptionFeedbackStatuses,
  jellyfinSubscriptionResolutions,
  maxRefreshIntervalSeconds,
  maxSubscriptionFeedbacks,
  minRefreshIntervalSeconds,
} from '../model/jellyfin-subscription.model';
import type {
  JellyfinSubscriptionFeedbackError,
  JellyfinSubscriptionFeedbackPlatform,
  JellyfinSubscriptionFeedbackStatus,
  JellyfinSubscriptionResolution,
  JellyfinSubscriptionSnapshot,
  JellyfinSubscriptionVersionSummary,
} from '../model/jellyfin-subscription.model';
import { JellyfinUser } from '../model/jellyfin-user.entity';
import {
  buildSubscriptionArtifact,
  randomHex32,
  requireEffectiveJellyfinBaseUrl,
  snapshotPayloadEqual,
} from '../util/jellyfin-subscription-snapshot';
import { DatabaseService } from './database.service';
import { JellyfinService } from './jellyfin.service';
import { JellyfinSubscriptionAdminService } from './jellyfin-subscription-admin.service';
import { RedisService } from './redis.service';

const subscriptionIdPattern = /^[0-9a-f]{32}$/;
const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const tokenPattern = /^[A-Za-z0-9._~-]{16,128}$/;
const controlCharPattern = /[\u0000-\u001f\u007f]/;
const positiveIntHeaderPattern = /^[1-9]\d{0,8}$/;
const clientRateWindowSeconds = 60;
const clientRateLimitPerWindow = 120;

export const subscriptionClientConfigPath = '/api/jellyfin-subscription/client/config';

export type SaveSubscriptionInput = {
  label?: unknown;
  userId?: unknown;
  useProxy?: unknown;
  resolution?: unknown;
  totalBitrateBps?: unknown;
  refreshIntervalSeconds?: unknown;
  minClientVersionCode?: unknown;
  token?: unknown;
  note?: unknown;
};

export type SubscriptionFeedbackItem = {
  id: string;
  deviceId: string;
  platform: JellyfinSubscriptionFeedbackPlatform;
  versionCode: number;
  revision: number;
  status: JellyfinSubscriptionFeedbackStatus;
  errorCode: JellyfinSubscriptionFeedbackError;
  seenAt: string;
};

export type SubscriptionListItem = {
  id: string;
  label: string;
  userId: string;
  jellyfinUserId: string | null;
  jellyfinUsername: string | null;
  userNote: string | null;
  useProxy: boolean;
  resolution: JellyfinSubscriptionResolution;
  totalBitrateBps: number;
  refreshIntervalSeconds: number;
  minClientVersionCode: number;
  enabled: boolean;
  currentRevision: number;
  latestFeedback: SubscriptionFeedbackItem | null;
  feedbackCount: number;
  createdAt: string;
  updatedAt: string;
};

export type SubscriptionVersionItem = {
  id: string;
  revision: number;
  summary: JellyfinSubscriptionVersionSummary;
  note: string;
  createdAt: string;
};

export type ClientConfigResult =
  | {
      unchanged: true;
      etag: string;
      revision: number;
    }
  | {
      unchanged: false;
      etag: string;
      feedbackUrl: string;
      config: JellyfinSubscriptionSnapshot;
    };

export type ClientFeedbackInput = {
  deviceId?: unknown;
  platform?: unknown;
  versionCode?: unknown;
  revision?: unknown;
  status?: unknown;
  errorCode?: unknown;
};

/** 生成 43 位 Base64URL 随机访问令牌。 */
export function generateSubscriptionToken(): string {
  return randomBytes(32).toString('base64url');
}

/** 构造按 Z Media Workflow 规范组织的无 ID 相对订阅链接。 */
export function buildSubscriptionLink(token: string): string {
  return `${subscriptionClientConfigPath}#${token}`;
}

/** 构造客户端增量同步使用的强 ETag。 */
export function buildSubscriptionEtag(serverInstanceId: string, subscriptionId: string, revision: number): string {
  return `"${serverInstanceId}:${subscriptionId}:${revision}"`;
}

/** 解析并校验订阅显示名称。 */
function parseLabel(value: unknown): string {
  if (typeof value !== 'string') throw new BadRequestException('请填写订阅名称');
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 120 || controlCharPattern.test(trimmed)) {
    throw new BadRequestException('订阅名称长度须为 1 到 120 个字符且不能包含控制字符');
  }
  return trimmed;
}

/** 校验托管用户 UUID 参数。 */
function parseUserId(value: unknown): string {
  if (typeof value !== 'string' || !uuidPattern.test(value.trim())) {
    throw new BadRequestException('请选择有效的托管用户');
  }
  return value.trim();
}

/** 校验分辨率枚举。 */
function parseResolution(value: unknown): JellyfinSubscriptionResolution {
  if (typeof value !== 'string' || !jellyfinSubscriptionResolutions.includes(value as JellyfinSubscriptionResolution)) {
    throw new BadRequestException('分辨率上限参数无效');
  }
  return value as JellyfinSubscriptionResolution;
}

/** 校验总码率上限枚举（bps）。 */
function parseTotalBitrateBps(value: unknown): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || !jellyfinSubscriptionBitrates.includes(value as (typeof jellyfinSubscriptionBitrates)[number])) {
    throw new BadRequestException('总码率上限参数无效');
  }
  return value;
}

/** 校验刷新间隔（300–86400 秒，省略时使用默认值）。 */
function parseRefreshIntervalSeconds(value: unknown): number {
  if (value === undefined || value === null) return defaultRefreshIntervalSeconds;
  if (typeof value !== 'number' || !Number.isInteger(value)
    || value < minRefreshIntervalSeconds || value > maxRefreshIntervalSeconds) {
    throw new BadRequestException(`刷新间隔须为 ${minRefreshIntervalSeconds} 到 ${maxRefreshIntervalSeconds} 之间的整数秒`);
  }
  return value;
}

/** 校验最低客户端构建号（正整数，省略时使用默认值 72）。 */
function parseMinClientVersionCode(value: unknown): number {
  if (value === undefined || value === null) return defaultMinClientVersionCode;
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1 || value > 999_999) {
    throw new BadRequestException('最低客户端构建号须为正整数');
  }
  return value;
}

/** 校验可选自定义令牌；留空时自动生成 43 位随机串。 */
function parseOrGenerateToken(value: unknown): string {
  if (value === undefined || value === null) return generateSubscriptionToken();
  if (typeof value !== 'string') throw new BadRequestException('订阅令牌格式无效');
  const trimmed = value.trim();
  if (!trimmed) return generateSubscriptionToken();
  if (!tokenPattern.test(trimmed)) {
    throw new BadRequestException('自定义令牌须为 16 到 128 位 URL 安全字符（字母、数字及 . _ ~ -）');
  }
  return trimmed;
}

/** 校验可选发布备注。 */
function parsePublishNote(value: unknown, fallback: string): string {
  if (value === undefined || value === null) return fallback;
  if (typeof value !== 'string') throw new BadRequestException('版本备注格式无效');
  const trimmed = value.trim();
  if (!trimmed) return fallback;
  if (trimmed.length > 255 || controlCharPattern.test(trimmed)) {
    throw new BadRequestException('版本备注不能超过 255 个字符且不能包含控制字符');
  }
  return trimmed;
}

/** 校验 32 位小写十六进制订阅标识。 */
function assertSubscriptionId(id: string): string {
  if (!subscriptionIdPattern.test(id)) throw new NotFoundException('订阅不存在');
  return id;
}

/** 从 Authorization 请求头提取 Bearer 令牌。 */
function parseBearerToken(header: string | undefined): string | null {
  if (typeof header !== 'string') return null;
  const match = /^Bearer\s+([A-Za-z0-9._~-]{16,128})$/i.exec(header.trim());
  return match ? match[1] : null;
}

/** 检查 If-None-Match 请求头是否命中当前 ETag（支持逗号列表与弱标签）。 */
function matchesIfNoneMatch(header: string | undefined, expectedEtag: string): boolean {
  if (typeof header !== 'string' || !header.trim()) return false;
  return header
    .split(',')
    .map(part => part.trim())
    .some(candidate => candidate === expectedEtag || candidate === `W/${expectedEtag}`);
}

/** 序列化单条设备反馈记录。 */
function toFeedbackItem(row: JellyfinSubscriptionFeedback): SubscriptionFeedbackItem {
  return {
    id: row.id,
    deviceId: row.deviceId,
    platform: row.platform,
    versionCode: row.versionCode,
    revision: row.revision,
    status: row.status,
    errorCode: row.errorCode,
    seenAt: row.seenAt.toISOString(),
  };
}

/** 序列化脱敏订阅列表项（绝不返回 token 与用户密码）。 */
function toSubscriptionItem(
  sub: JellyfinSubscription,
  user: JellyfinUser | null | undefined,
  latestFeedback: JellyfinSubscriptionFeedback | null,
  feedbackCount: number,
): SubscriptionListItem {
  return {
    id: sub.id,
    label: sub.label,
    userId: sub.userId,
    jellyfinUserId: user?.jellyfinUserId ?? null,
    jellyfinUsername: user?.jellyfinUsername ?? null,
    userNote: user?.note ?? null,
    useProxy: sub.useProxy,
    resolution: sub.resolution,
    totalBitrateBps: sub.totalBitrateBps,
    refreshIntervalSeconds: sub.refreshIntervalSeconds,
    minClientVersionCode: sub.minClientVersionCode,
    enabled: sub.enabled,
    currentRevision: sub.currentRevision,
    latestFeedback: latestFeedback ? toFeedbackItem(latestFeedback) : null,
    feedbackCount,
    createdAt: sub.createdAt.toISOString(),
    updatedAt: sub.updatedAt.toISOString(),
  };
}

@Injectable()
export class JellyfinSubscriptionService {
  /** 注入数据库、Redis、全局 Jellyfin 服务与订阅全局配置服务。 */
  constructor(
    private readonly database: DatabaseService,
    private readonly redis: RedisService,
    private readonly jellyfin: JellyfinService,
    private readonly admin: JellyfinSubscriptionAdminService,
  ) {}

  /** 查询全部订阅列表（脱敏，不含令牌与密码），附带关联托管用户信息与最近反馈摘要。 */
  async listSubscriptions(): Promise<SubscriptionListItem[]> {
    const [subRepo, userRepo, fbRepo] = await Promise.all([
      this.database.getRepository(JellyfinSubscription),
      this.database.getRepository(JellyfinUser),
      this.database.getRepository(JellyfinSubscriptionFeedback),
    ]);
    const subscriptions = await subRepo.find({ order: { createdAt: 'DESC' } });
    if (!subscriptions.length) return [];

    const userIds = Array.from(new Set(subscriptions.map(item => item.userId)));
    const subIds = subscriptions.map(item => item.id);
    const [users, feedbacks] = await Promise.all([
      userRepo.findBy({ id: In(userIds) }),
      fbRepo.find({ where: { subscriptionId: In(subIds) }, order: { seenAt: 'DESC' } }),
    ]);

    const usersById = new Map(users.map(user => [user.id, user]));
    const latestFeedbackBySub = new Map<string, JellyfinSubscriptionFeedback>();
    const feedbackCountBySub = new Map<string, number>();
    for (const fb of feedbacks) {
      feedbackCountBySub.set(fb.subscriptionId, (feedbackCountBySub.get(fb.subscriptionId) ?? 0) + 1);
      if (!latestFeedbackBySub.has(fb.subscriptionId)) {
        latestFeedbackBySub.set(fb.subscriptionId, fb);
      }
    }

    return subscriptions.map(sub => toSubscriptionItem(
      sub,
      usersById.get(sub.userId),
      latestFeedbackBySub.get(sub.id) ?? null,
      feedbackCountBySub.get(sub.id) ?? 0,
    ));
  }

  /** 新建订阅并在同一事务中自动发布 v1 版本，返回订阅摘要与无 ID 相对链接。 */
  async createSubscription(input: SaveSubscriptionInput): Promise<{
    subscription: SubscriptionListItem;
    link: string;
  }> {
    const label = parseLabel(input.label);
    const userId = parseUserId(input.userId);
    if (typeof input.useProxy !== 'boolean') throw new BadRequestException('请明确指定连接方式');
    const useProxy = input.useProxy;
    const resolution = parseResolution(input.resolution);
    const totalBitrateBps = parseTotalBitrateBps(input.totalBitrateBps);
    const refreshIntervalSeconds = parseRefreshIntervalSeconds(input.refreshIntervalSeconds);
    const minClientVersionCode = parseMinClientVersionCode(input.minClientVersionCode);
    const token = parseOrGenerateToken(input.token);
    const note = parsePublishNote(input.note, '首次创建');

    const [settings, globalConfig, userRepo] = await Promise.all([
      this.admin.ensureSettings(),
      this.jellyfin.readConfig(),
      this.database.getRepository(JellyfinUser),
    ]);
    const jellyfinBaseUrl = requireEffectiveJellyfinBaseUrl(settings, globalConfig.baseUrl);
    if (useProxy && !settings.proxy) {
      throw new BadRequestException('尚未配置全局 HTTP 代理，无法启用代理模式');
    }

    const managedUser = await userRepo.findOneBy({ id: userId });
    if (!managedUser) throw new BadRequestException('所选托管用户不存在');

    // 当全局 Jellyfin 可访问时，核对托管用户在 Jellyfin 中未被删除，防止绑定失效账号。
    if (globalConfig.configured) {
      try {
        const client = await this.jellyfin.connect();
        const remote = await client.user(managedUser.jellyfinUserId);
        if (!remote) {
          throw new BadRequestException('该托管用户在 Jellyfin 中已不存在，无法用于新建订阅');
        }
      } catch (error) {
        if (error instanceof BadRequestException) throw error;
      }
    }

    const created = await this.database.transaction(async manager => {
      const subRepo = manager.getRepository(JellyfinSubscription);
      const verRepo = manager.getRepository(JellyfinSubscriptionVersion);
      const txUser = await manager.getRepository(JellyfinUser).findOneBy({ id: userId });
      if (!txUser) throw new BadRequestException('所选托管用户不存在');

      const duplicateToken = await subRepo.findOneBy({ token });
      if (duplicateToken && duplicateToken.token === token) {
        throw new ConflictException('该订阅令牌已被其他订阅使用');
      }

      const id = randomHex32();
      const { snapshot, summary, effectiveMinClientVersionCode } = buildSubscriptionArtifact({
        subscription: { id, useProxy, resolution, totalBitrateBps, refreshIntervalSeconds, minClientVersionCode },
        user: txUser,
        settings,
        jellyfinBaseUrl,
        revision: 1,
      });

      const savedSub = await subRepo.save(subRepo.create({
        id,
        label,
        userId: txUser.id,
        useProxy,
        resolution,
        totalBitrateBps,
        refreshIntervalSeconds,
        minClientVersionCode: effectiveMinClientVersionCode,
        enabled: true,
        currentRevision: 1,
        token,
      }));
      await verRepo.save(verRepo.create({
        subscriptionId: savedSub.id,
        revision: 1,
        snapshotJson: JSON.stringify(snapshot),
        summaryJson: summary,
        note,
      }));
      return { sub: savedSub, user: txUser };
    });

    return {
      subscription: toSubscriptionItem(created.sub, created.user, null, 0),
      link: buildSubscriptionLink(token),
    };
  }

  /** 更新订阅配置；仅当快照内容存在实质变更时自动发布新版本（revision + 1）。 */
  async updateSubscription(id: string, input: SaveSubscriptionInput): Promise<{
    subscription: SubscriptionListItem;
    published: boolean;
  }> {
    assertSubscriptionId(id);
    const label = parseLabel(input.label);
    const userId = parseUserId(input.userId);
    if (typeof input.useProxy !== 'boolean') throw new BadRequestException('请明确指定连接方式');
    const useProxy = input.useProxy;
    const resolution = parseResolution(input.resolution);
    const totalBitrateBps = parseTotalBitrateBps(input.totalBitrateBps);
    const refreshIntervalSeconds = parseRefreshIntervalSeconds(input.refreshIntervalSeconds);
    const minClientVersionCode = parseMinClientVersionCode(input.minClientVersionCode);
    const note = parsePublishNote(input.note, '更新订阅配置');

    const [settings, globalConfig] = await Promise.all([
      this.admin.ensureSettings(),
      this.jellyfin.readConfig(),
    ]);
    const jellyfinBaseUrl = requireEffectiveJellyfinBaseUrl(settings, globalConfig.baseUrl);
    if (useProxy && !settings.proxy) {
      throw new BadRequestException('尚未配置全局 HTTP 代理，无法启用代理模式');
    }

    const result = await this.database.transaction(async manager => {
      const subRepo = manager.getRepository(JellyfinSubscription);
      const verRepo = manager.getRepository(JellyfinSubscriptionVersion);
      const userRepo = manager.getRepository(JellyfinUser);
      const fbRepo = manager.getRepository(JellyfinSubscriptionFeedback);

      const sub = await subRepo.findOneBy({ id });
      if (!sub) throw new NotFoundException('订阅不存在');
      const user = await userRepo.findOneBy({ id: userId });
      if (!user) throw new BadRequestException('所选托管用户不存在');

      const nextRevision = sub.currentRevision + 1;
      const { snapshot, summary, effectiveMinClientVersionCode } = buildSubscriptionArtifact({
        subscription: { id: sub.id, useProxy, resolution, totalBitrateBps, refreshIntervalSeconds, minClientVersionCode },
        user,
        settings,
        jellyfinBaseUrl,
        revision: nextRevision,
      });

      const latestVersion = await verRepo.findOneBy({
        subscriptionId: sub.id,
        revision: sub.currentRevision,
      });

      let unchanged = false;
      if (latestVersion) {
        try {
          const previous = JSON.parse(latestVersion.snapshotJson) as JellyfinSubscriptionSnapshot;
          unchanged = snapshotPayloadEqual(previous, snapshot);
        } catch {
          unchanged = false;
        }
      }

      sub.label = label;
      sub.userId = user.id;
      sub.useProxy = useProxy;
      sub.resolution = resolution;
      sub.totalBitrateBps = totalBitrateBps;
      sub.refreshIntervalSeconds = refreshIntervalSeconds;
      sub.minClientVersionCode = effectiveMinClientVersionCode;

      if (!unchanged) {
        sub.currentRevision = nextRevision;
        await subRepo.save(sub);
        await verRepo.save(verRepo.create({
          subscriptionId: sub.id,
          revision: nextRevision,
          snapshotJson: JSON.stringify(snapshot),
          summaryJson: summary,
          note,
        }));
      } else {
        await subRepo.save(sub);
      }

      const feedbacks = await fbRepo.find({ where: { subscriptionId: sub.id }, order: { seenAt: 'DESC' } });
      return {
        subscription: toSubscriptionItem(sub, user, feedbacks[0] ?? null, feedbacks.length),
        published: !unchanged,
      };
    });

    return result;
  }

  /** 删除订阅及其版本历史与设备反馈，不删除托管用户与 Jellyfin 账号。 */
  async deleteSubscription(id: string): Promise<void> {
    assertSubscriptionId(id);
    await this.database.transaction(async manager => {
      const subRepo = manager.getRepository(JellyfinSubscription);
      const existing = await subRepo.findOneBy({ id });
      if (!existing) throw new NotFoundException('订阅不存在');
      await manager.getRepository(JellyfinSubscriptionFeedback).delete({ subscriptionId: id });
      await manager.getRepository(JellyfinSubscriptionVersion).delete({ subscriptionId: id });
      await subRepo.delete({ id });
    });
  }

  /** 切换订阅启停状态，停用后客户端拉取立即返回业务码 2410。 */
  async setSubscriptionState(id: string, enabled: unknown): Promise<SubscriptionListItem> {
    assertSubscriptionId(id);
    if (typeof enabled !== 'boolean') throw new BadRequestException('请明确指定订阅启用状态');

    return this.database.transaction(async manager => {
      const subRepo = manager.getRepository(JellyfinSubscription);
      const sub = await subRepo.findOneBy({ id });
      if (!sub) throw new NotFoundException('订阅不存在');
      sub.enabled = enabled;
      const saved = await subRepo.save(sub);
      const [user, feedbacks] = await Promise.all([
        manager.getRepository(JellyfinUser).findOneBy({ id: saved.userId }),
        manager.getRepository(JellyfinSubscriptionFeedback).find({
          where: { subscriptionId: saved.id },
          order: { seenAt: 'DESC' },
        }),
      ]);
      return toSubscriptionItem(saved, user, feedbacks[0] ?? null, feedbacks.length);
    });
  }

  /** 按需返回订阅的相对链接，供管理员在详情页复制到剪贴板。 */
  async getSubscriptionLink(id: string): Promise<{ link: string }> {
    assertSubscriptionId(id);
    const subRepo = await this.database.getRepository(JellyfinSubscription);
    const sub = await subRepo.findOneBy({ id });
    if (!sub) throw new NotFoundException('订阅不存在');
    return { link: buildSubscriptionLink(sub.token) };
  }

  /** 随机轮换或手动指定自定义订阅令牌；变更独立于版本号，旧链接立即失效。 */
  async rotateSubscriptionToken(id: string, rawToken: unknown): Promise<{ id: string; link: string }> {
    assertSubscriptionId(id);
    const nextToken = parseOrGenerateToken(rawToken);

    await this.database.transaction(async manager => {
      const subRepo = manager.getRepository(JellyfinSubscription);
      const sub = await subRepo.findOneBy({ id });
      if (!sub) throw new NotFoundException('订阅不存在');

      const conflict = await subRepo.findOneBy({ token: nextToken });
      if (conflict && conflict.id !== sub.id && conflict.token === nextToken) {
        throw new ConflictException('该订阅令牌已被其他订阅使用');
      }
      sub.token = nextToken;
      await subRepo.save(sub);
    });

    return { id, link: buildSubscriptionLink(nextToken) };
  }

  /** 按版本号倒序查询订阅的历史版本脱敏摘要（绝不返回含密码的完整快照）。 */
  async listVersions(id: string): Promise<SubscriptionVersionItem[]> {
    assertSubscriptionId(id);
    const [subRepo, verRepo] = await Promise.all([
      this.database.getRepository(JellyfinSubscription),
      this.database.getRepository(JellyfinSubscriptionVersion),
    ]);
    const sub = await subRepo.findOneBy({ id });
    if (!sub) throw new NotFoundException('订阅不存在');

    const rows = await verRepo.find({
      where: { subscriptionId: id },
      order: { revision: 'DESC' },
    });
    return rows.map(row => ({
      id: row.id,
      revision: row.revision,
      summary: row.summaryJson,
      note: row.note,
      createdAt: row.createdAt.toISOString(),
    }));
  }

  /** 将指定历史版本回滚并发布为 current_revision + 1，保持客户端版本号严格单调递增。 */
  async rollbackVersion(
    id: string,
    input: { targetRevision?: unknown; expectedRevision?: unknown },
  ): Promise<{ subscription: SubscriptionListItem; revision: number }> {
    assertSubscriptionId(id);
    const targetRevision = typeof input.targetRevision === 'number' && Number.isInteger(input.targetRevision) && input.targetRevision >= 1
      ? input.targetRevision : 0;
    const expectedRevision = typeof input.expectedRevision === 'number' && Number.isInteger(input.expectedRevision) && input.expectedRevision >= 1
      ? input.expectedRevision : 0;
    if (!targetRevision || !expectedRevision) {
      throw new BadRequestException('请提供有效的目标版本号与当前预期版本号');
    }

    const settings = await this.admin.ensureSettings();

    return this.database.transaction(async manager => {
      const subRepo = manager.getRepository(JellyfinSubscription);
      const verRepo = manager.getRepository(JellyfinSubscriptionVersion);
      const sub = await subRepo.findOneBy({ id });
      if (!sub) throw new NotFoundException('订阅不存在');
      if (sub.currentRevision !== expectedRevision) {
        throw new ConflictException('订阅版本已发生变化，请刷新后重试');
      }

      const target = await verRepo.findOneBy({ subscriptionId: id, revision: targetRevision });
      if (!target) throw new NotFoundException('目标历史版本不存在');

      let parsedSnapshot: JellyfinSubscriptionSnapshot;
      try {
        parsedSnapshot = JSON.parse(target.snapshotJson) as JellyfinSubscriptionSnapshot;
      } catch {
        throw new BadRequestException('目标历史版本快照已损坏，无法回滚');
      }

      const nextRevision = sub.currentRevision + 1;
      const rolledSnapshot: JellyfinSubscriptionSnapshot = {
        ...parsedSnapshot,
        serverInstanceId: settings.serverInstanceId,
        subscriptionId: sub.id,
        revision: nextRevision,
      };

      sub.currentRevision = nextRevision;
      sub.useProxy = Boolean(rolledSnapshot.connection.proxy);
      sub.resolution = rolledSnapshot.playback.resolution;
      sub.totalBitrateBps = rolledSnapshot.playback.totalBitrateBps;
      sub.refreshIntervalSeconds = rolledSnapshot.refreshIntervalSeconds;
      sub.minClientVersionCode = rolledSnapshot.minClientVersionCode;
      await subRepo.save(sub);

      await verRepo.save(verRepo.create({
        subscriptionId: sub.id,
        revision: nextRevision,
        snapshotJson: JSON.stringify(rolledSnapshot),
        summaryJson: target.summaryJson,
        note: `回滚至 v${targetRevision}`,
      }));

      const [user, feedbacks] = await Promise.all([
        manager.getRepository(JellyfinUser).findOneBy({ id: sub.userId }),
        manager.getRepository(JellyfinSubscriptionFeedback).find({
          where: { subscriptionId: sub.id },
          order: { seenAt: 'DESC' },
        }),
      ]);
      return {
        subscription: toSubscriptionItem(sub, user, feedbacks[0] ?? null, feedbacks.length),
        revision: nextRevision,
      };
    });
  }

  /** 查询订阅最近 50 条设备应用反馈（按上报时间倒序）。 */
  async listFeedbacks(id: string): Promise<SubscriptionFeedbackItem[]> {
    assertSubscriptionId(id);
    const [subRepo, fbRepo] = await Promise.all([
      this.database.getRepository(JellyfinSubscription),
      this.database.getRepository(JellyfinSubscriptionFeedback),
    ]);
    const sub = await subRepo.findOneBy({ id });
    if (!sub) throw new NotFoundException('订阅不存在');

    const rows = await fbRepo.find({
      where: { subscriptionId: id },
      order: { seenAt: 'DESC' },
      take: maxSubscriptionFeedbacks,
    });
    return rows.map(toFeedbackItem);
  }

  /** 客户端拉取订阅配置：固定按 IP 限流 → 令牌校验 → 启停态 → 客户端版本 → ETag 未变更顺序校验。 */
  async fetchClientConfig(params: {
    clientIp: string;
    authorization: string | undefined;
    clientVersionHeader: string | undefined;
    ifNoneMatch: string | undefined;
  }): Promise<ClientConfigResult> {
    await this.enforceClientRateLimit('config', params.clientIp);

    const token = parseBearerToken(params.authorization);
    if (!token) throw new UnauthorizedException('订阅令牌无效');

    const [subRepo, verRepo] = await Promise.all([
      this.database.getRepository(JellyfinSubscription),
      this.database.getRepository(JellyfinSubscriptionVersion),
    ]);
    const sub = await subRepo.findOneBy({ token });
    if (!sub || sub.token !== token) throw new UnauthorizedException('订阅令牌无效');

    // 停用态判断早于 If-None-Match，防止客户端利用旧 ETag 绕过停用。
    if (!sub.enabled) {
      throw new HttpException({ code: ApiCode.SubscriptionDisabled, message: '订阅已停用' }, HttpStatus.GONE);
    }

    const versionRaw = typeof params.clientVersionHeader === 'string' ? params.clientVersionHeader.trim() : '';
    if (!positiveIntHeaderPattern.test(versionRaw)) {
      throw new BadRequestException('缺少或无效的 X-Client-Version-Code 请求头');
    }
    const clientVersionCode = Number(versionRaw);

    const version = await verRepo.findOneBy({
      subscriptionId: sub.id,
      revision: sub.currentRevision,
    });
    if (!version) throw new NotFoundException('订阅尚未发布有效配置');

    const snapshot = JSON.parse(version.snapshotJson) as JellyfinSubscriptionSnapshot;
    if (clientVersionCode < snapshot.minClientVersionCode) {
      throw new HttpException(
        {
          code: ApiCode.ClientVersionTooOld,
          message: `客户端版本过低，请升级至构建号 ${snapshot.minClientVersionCode} 及以上`,
        },
        HttpStatus.BAD_REQUEST,
      );
    }

    const etag = buildSubscriptionEtag(snapshot.serverInstanceId, snapshot.subscriptionId, snapshot.revision);
    if (matchesIfNoneMatch(params.ifNoneMatch, etag)) {
      return {
        unchanged: true,
        etag,
        revision: snapshot.revision,
      };
    }

    return {
      unchanged: false,
      etag,
      feedbackUrl: 'feedback',
      config: snapshot,
    };
  }

  /** 客户端上报订阅应用反馈：按 (subscription_id, device_id) 明文去重并裁剪保留最近 50 条。 */
  async submitClientFeedback(params: {
    clientIp: string;
    authorization: string | undefined;
    body: ClientFeedbackInput;
  }): Promise<void> {
    await this.enforceClientRateLimit('feedback', params.clientIp);

    const token = parseBearerToken(params.authorization);
    if (!token) throw new UnauthorizedException('订阅令牌无效');

    const subRepo = await this.database.getRepository(JellyfinSubscription);
    const sub = await subRepo.findOneBy({ token });
    if (!sub || sub.token !== token) throw new UnauthorizedException('订阅令牌无效');

    const { body } = params;
    const deviceId = typeof body.deviceId === 'string' ? body.deviceId.trim() : '';
    if (deviceId.length < 16 || deviceId.length > 128 || controlCharPattern.test(deviceId)) {
      throw new BadRequestException('deviceId 须为 16 到 128 个可见字符');
    }
    if (typeof body.platform !== 'string'
      || !jellyfinSubscriptionFeedbackPlatforms.includes(body.platform as JellyfinSubscriptionFeedbackPlatform)) {
      throw new BadRequestException('platform 仅支持 android 或 ios');
    }
    const versionCode = typeof body.versionCode === 'number' ? body.versionCode : Number.NaN;
    if (!Number.isInteger(versionCode) || versionCode < 1 || versionCode > 999_999) {
      throw new BadRequestException('versionCode 须为正整数');
    }
    const revision = typeof body.revision === 'number' ? body.revision : Number.NaN;
    if (!Number.isInteger(revision) || revision < 0 || revision > 999_999) {
      throw new BadRequestException('revision 须为非负整数');
    }
    if (typeof body.status !== 'string'
      || !jellyfinSubscriptionFeedbackStatuses.includes(body.status as JellyfinSubscriptionFeedbackStatus)) {
      throw new BadRequestException('status 状态值无效');
    }
    const rawErrorCode = body.errorCode === undefined || body.errorCode === null ? '' : body.errorCode;
    if (typeof rawErrorCode !== 'string'
      || !jellyfinSubscriptionFeedbackErrors.includes(rawErrorCode as JellyfinSubscriptionFeedbackError)) {
      throw new BadRequestException('errorCode 错误码无效');
    }

    await this.database.transaction(async manager => {
      const fbRepo = manager.getRepository(JellyfinSubscriptionFeedback);
      const existing = await fbRepo.findOneBy({ subscriptionId: sub.id, deviceId });
      const now = new Date();
      if (existing) {
        existing.platform = body.platform as JellyfinSubscriptionFeedbackPlatform;
        existing.versionCode = versionCode;
        existing.revision = revision;
        existing.status = body.status as JellyfinSubscriptionFeedbackStatus;
        existing.errorCode = rawErrorCode as JellyfinSubscriptionFeedbackError;
        existing.seenAt = now;
        await fbRepo.save(existing);
      } else {
        await fbRepo.save(fbRepo.create({
          subscriptionId: sub.id,
          deviceId,
          platform: body.platform as JellyfinSubscriptionFeedbackPlatform,
          versionCode,
          revision,
          status: body.status as JellyfinSubscriptionFeedbackStatus,
          errorCode: rawErrorCode as JellyfinSubscriptionFeedbackError,
          seenAt: now,
        }));
      }

      // 每条订阅按最近上报时间裁剪仅保留最新 50 条反馈，防止设备轮换导致数据无限增长。
      const all = await fbRepo.find({
        where: { subscriptionId: sub.id },
        order: { seenAt: 'DESC', id: 'DESC' },
      });
      if (all.length > maxSubscriptionFeedbacks) {
        const overflowIds = all.slice(maxSubscriptionFeedbacks).map(item => item.id);
        await fbRepo.delete({ id: In(overflowIds) });
      }
    });
  }

  /** 按来源 IP 与接口维度执行 Redis 滑动窗口限流，超限返回 1429。 */
  private async enforceClientRateLimit(scope: 'config' | 'feedback', clientIp: string): Promise<void> {
    const normalizedIp = (clientIp || 'unknown').trim().slice(0, 128) || 'unknown';
    const key = `jfsub:rl:${scope}:${normalizedIp}`;
    const count = await this.redis.incrementWithExpiry(key, clientRateWindowSeconds);
    if (count > clientRateLimitPerWindow) {
      throw new HttpException('请求过于频繁，请稍后再试', HttpStatus.TOO_MANY_REQUESTS);
    }
  }
}
