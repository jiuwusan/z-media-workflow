import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { In } from 'typeorm';
import { JellyfinSubscription } from '../model/jellyfin-subscription.entity';
import { jellyfinSubscriptionConfigName } from '../model/jellyfin-subscription.model';
import type { JellyfinSubscriptionSettings } from '../model/jellyfin-subscription.model';
import { JellyfinUser } from '../model/jellyfin-user.entity';
import {
  defaultSubscriptionSettings,
  normalizeSubscriptionSettings,
  parseClientBaseUrl,
  parseGlobalProxy,
  proxiesEqual,
  republishSubscriptionsInTransaction,
  resolveEffectiveJellyfinBaseUrl,
} from '../util/jellyfin-subscription-snapshot';
import { DatabaseService } from './database.service';
import { JellyfinClient, JellyfinService, jellyfinId } from './jellyfin.service';
import type { JellyfinLibrarySummary, JellyfinRemoteUser } from './jellyfin.service';
import { SystemConfigService } from './system-config.service';

const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const controlCharPattern = /[\u0000-\u001f\u007f]/;

export type SaveJellyfinSubscriptionSettingsInput = {
  clientBaseUrl?: unknown;
  proxy?: unknown;
};

export type CreateManagedJellyfinUserInput = {
  username?: unknown;
  password?: unknown;
  note?: unknown;
  enableAllFolders?: unknown;
  enabledFolders?: unknown;
};

export type AdoptManagedJellyfinUserInput = {
  jellyfinUserId?: unknown;
  password?: unknown;
  resetPassword?: unknown;
  note?: unknown;
};

export type UpdateManagedUserLibrariesInput = {
  enableAllFolders?: unknown;
  enabledFolders?: unknown;
};

export type ResetManagedUserPasswordInput = {
  password?: unknown;
};

export type JellyfinSubscriptionSettingsSummary = {
  jellyfinConfigured: boolean;
  globalJellyfinBaseUrl: string | null;
  clientBaseUrl: string | null;
  effectiveBaseUrl: string | null;
  proxy: { host: string; port: number; username: string; password: string; hasPassword: boolean } | null;
  proxyLinkedEnabledCount: number;
  enabledSubscriptionCount: number;
};

export type ManagedJellyfinUserItem = {
  id: string;
  jellyfinUserId: string;
  username: string;
  note: string | null;
  existsInJellyfin: boolean | null;
  isDisabled: boolean | null;
  enableAllFolders: boolean | null;
  enabledFolders: string[];
  linkedSubscriptionCount: number;
  createdAt: string;
  updatedAt: string;
};

export type UnmanagedJellyfinUserItem = {
  jellyfinUserId: string;
  username: string;
  isDisabled: boolean;
  enableAllFolders: boolean;
  enabledFolders: string[];
};

/** 校验可选备注字段（裁剪空白，最长 255 字符）。 */
function parseOptionalNote(value: unknown): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string') throw new BadRequestException('备注格式无效');
  const trimmed = value.trim();
  if (!trimmed) return null;
  if (trimmed.length > 255 || controlCharPattern.test(trimmed)) {
    throw new BadRequestException('备注长度不能超过 255 个字符且不能包含控制字符');
  }
  return trimmed;
}

/** 校验新建用户的 Jellyfin 用户名。 */
function parseUsername(value: unknown): string {
  if (typeof value !== 'string') throw new BadRequestException('请填写用户名');
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 128 || controlCharPattern.test(trimmed)) {
    throw new BadRequestException('用户名长度须为 1 到 128 个字符且不能包含控制字符');
  }
  return trimmed;
}

/** 校验托管用户密码（1 至 1024 个字符，不含 NUL）。 */
function parsePassword(value: unknown): string {
  if (typeof value !== 'string' || !value.length || value.length > 1024 || value.includes('\u0000')) {
    throw new BadRequestException('密码长度须为 1 到 1024 个字符');
  }
  return value;
}

/** 校验并规范化媒体库权限参数。 */
function parseLibrarySelection(enableAllFoldersRaw: unknown, enabledFoldersRaw: unknown): {
  enableAllFolders: boolean;
  enabledFolders: string[];
} {
  if (typeof enableAllFoldersRaw !== 'boolean') {
    throw new BadRequestException('请明确指定是否允许访问全部媒体库');
  }
  if (enableAllFoldersRaw) return { enableAllFolders: true, enabledFolders: [] };
  if (!Array.isArray(enabledFoldersRaw)) {
    throw new BadRequestException('媒体库列表格式无效');
  }
  const normalized: string[] = [];
  const seen = new Set<string>();
  for (const item of enabledFoldersRaw) {
    const id = jellyfinId(item);
    if (!id) throw new BadRequestException('媒体库标识格式无效');
    if (!seen.has(id)) {
      seen.add(id);
      normalized.push(id);
    }
  }
  return { enableAllFolders: false, enabledFolders: normalized };
}

/** 组装管理端全局连接与代理配置视图（仅管理员会话可读，含代理密码用于表单回填）。 */
function buildSettingsSummary(params: {
  settings: JellyfinSubscriptionSettings;
  jellyfinConfigured: boolean;
  globalJellyfinBaseUrl: string | null;
  proxyLinkedEnabledCount: number;
  enabledSubscriptionCount: number;
}): JellyfinSubscriptionSettingsSummary {
  const { settings, jellyfinConfigured, globalJellyfinBaseUrl, proxyLinkedEnabledCount, enabledSubscriptionCount } = params;
  return {
    jellyfinConfigured,
    globalJellyfinBaseUrl,
    clientBaseUrl: settings.clientBaseUrl,
    effectiveBaseUrl: resolveEffectiveJellyfinBaseUrl(settings, globalJellyfinBaseUrl),
    proxy: settings.proxy
      ? {
          host: settings.proxy.host,
          port: settings.proxy.port,
          username: settings.proxy.username,
          password: settings.proxy.password,
          hasPassword: Boolean(settings.proxy.password),
        }
      : null,
    proxyLinkedEnabledCount,
    enabledSubscriptionCount,
  };
}

/** 组装脱敏后的托管用户列表项（绝不返回用户密码原文）。 */
function buildManagedUserItem(
  local: JellyfinUser,
  remote: JellyfinRemoteUser | null | undefined,
  jellyfinAvailable: boolean,
  linkedSubscriptionCount: number,
): ManagedJellyfinUserItem {
  return {
    id: local.id,
    jellyfinUserId: local.jellyfinUserId,
    username: local.jellyfinUsername,
    note: local.note,
    existsInJellyfin: jellyfinAvailable ? Boolean(remote) : null,
    isDisabled: remote ? remote.isDisabled : null,
    enableAllFolders: remote ? remote.enableAllFolders : null,
    enabledFolders: remote ? remote.enabledFolders : [],
    linkedSubscriptionCount,
    createdAt: local.createdAt.toISOString(),
    updatedAt: local.updatedAt.toISOString(),
  };
}

@Injectable()
export class JellyfinSubscriptionAdminService {
  /** 注入数据库、系统配置与 Jellyfin 服务。 */
  constructor(
    private readonly database: DatabaseService,
    private readonly configs: SystemConfigService,
    private readonly jellyfin: JellyfinService,
  ) {}

  /** 读取或初始化持久化的全局订阅配置，保证 serverInstanceId 稳定。 */
  async ensureSettings(): Promise<JellyfinSubscriptionSettings> {
    const existing = await this.configs.get<JellyfinSubscriptionSettings>(jellyfinSubscriptionConfigName);
    if (existing && typeof existing.serverInstanceId === 'string' && /^[0-9a-f]{32}$/.test(existing.serverInstanceId)) {
      return normalizeSubscriptionSettings(existing);
    }
    return this.configs.update<JellyfinSubscriptionSettings>(
      jellyfinSubscriptionConfigName,
      current => normalizeSubscriptionSettings(current),
      defaultSubscriptionSettings(),
    );
  }

  /** 读取全局连接与代理配置摘要及受影响订阅统计。 */
  async getSettings(): Promise<JellyfinSubscriptionSettingsSummary> {
    const [settings, globalConfig, subRepo] = await Promise.all([
      this.ensureSettings(),
      this.jellyfin.readConfig(),
      this.database.getRepository(JellyfinSubscription),
    ]);
    const [proxyLinkedEnabledCount, enabledSubscriptionCount] = await Promise.all([
      subRepo.countBy({ enabled: true, useProxy: true }),
      subRepo.countBy({ enabled: true }),
    ]);
    return buildSettingsSummary({
      settings,
      jellyfinConfigured: globalConfig.configured,
      globalJellyfinBaseUrl: globalConfig.baseUrl,
      proxyLinkedEnabledCount,
      enabledSubscriptionCount,
    });
  }

  /** 保存客户端覆盖地址与全局唯一 HTTP 代理，并在同一事务内为受影响的启用订阅自动发布新版本。 */
  async saveSettings(input: SaveJellyfinSubscriptionSettingsInput): Promise<
    JellyfinSubscriptionSettingsSummary & { syncedSubscriptions: number }
  > {
    const nextClientBaseUrl = parseClientBaseUrl(input.clientBaseUrl);
    const globalConfig = await this.jellyfin.readConfig();
    let syncedSubscriptions = 0;

    const updated = await this.configs.update<JellyfinSubscriptionSettings>(
      jellyfinSubscriptionConfigName,
      async (currentRaw, manager) => {
        const current = normalizeSubscriptionSettings(currentRaw);
        const nextProxy = input.proxy === undefined
          ? current.proxy
          : parseGlobalProxy(input.proxy);

        const subRepo = manager.getRepository(JellyfinSubscription);
        if (!nextProxy) {
          const proxyEnabledCount = await subRepo.countBy({ enabled: true, useProxy: true });
          if (proxyEnabledCount > 0) {
            throw new ConflictException('仍有启用中的订阅使用全局代理，请先将其切换为直连或停用后再清空代理');
          }
        }

        const nextSettings: JellyfinSubscriptionSettings = {
          serverInstanceId: current.serverInstanceId,
          clientBaseUrl: nextClientBaseUrl,
          proxy: nextProxy,
        };

        const prevEffectiveBaseUrl = resolveEffectiveJellyfinBaseUrl(current, globalConfig.baseUrl);
        const nextEffectiveBaseUrl = resolveEffectiveJellyfinBaseUrl(nextSettings, globalConfig.baseUrl);
        const baseUrlChanged = prevEffectiveBaseUrl !== nextEffectiveBaseUrl;
        const proxyChanged = !proxiesEqual(current.proxy, nextProxy);

        if (baseUrlChanged || proxyChanged) {
          const affected = await subRepo.find({
            where: baseUrlChanged ? { enabled: true } : { enabled: true, useProxy: true },
          });
          if (affected.length > 0) {
            if (!nextEffectiveBaseUrl) {
              throw new BadRequestException('仍有启用中的订阅，请先配置系统 Jellyfin 地址或填写客户端访问地址');
            }
            const userIds = Array.from(new Set(affected.map(item => item.userId)));
            const users = await manager.getRepository(JellyfinUser).findBy({ id: In(userIds) });
            const usersById = new Map(users.map(user => [user.id, user]));
            const note = baseUrlChanged && proxyChanged
              ? '全局连接与代理变更同步'
              : proxyChanged
                ? '全局代理变更同步'
                : '客户端访问地址变更同步';
            syncedSubscriptions = await republishSubscriptionsInTransaction({
              manager,
              subscriptions: affected,
              usersById,
              settings: nextSettings,
              jellyfinBaseUrl: nextEffectiveBaseUrl,
              note,
            });
          }
        }

        return nextSettings;
      },
      defaultSubscriptionSettings(),
    );

    const subRepo = await this.database.getRepository(JellyfinSubscription);
    const [proxyLinkedEnabledCount, enabledSubscriptionCount] = await Promise.all([
      subRepo.countBy({ enabled: true, useProxy: true }),
      subRepo.countBy({ enabled: true }),
    ]);

    return {
      ...buildSettingsSummary({
        settings: updated,
        jellyfinConfigured: globalConfig.configured,
        globalJellyfinBaseUrl: globalConfig.baseUrl,
        proxyLinkedEnabledCount,
        enabledSubscriptionCount,
      }),
      syncedSubscriptions,
    };
  }

  /** 读取全局 Jellyfin 中的全部媒体库列表。 */
  async listLibraries(): Promise<JellyfinLibrarySummary[]> {
    const client = await this.jellyfin.connect();
    return client.allLibraries();
  }

  /** 读取 Jellyfin 中尚未纳入本地托管表的普通用户列表（过滤管理员）。 */
  async listUnmanagedUsers(): Promise<UnmanagedJellyfinUserItem[]> {
    const client = await this.jellyfin.connect();
    const [remoteUsers, managedRepo] = await Promise.all([
      client.users(),
      this.database.getRepository(JellyfinUser),
    ]);
    const managedRows = await managedRepo.find({ select: { jellyfinUserId: true } });
    const managedIds = new Set(managedRows.map(row => row.jellyfinUserId));

    return remoteUsers
      .filter(user => !user.isAdministrator && !managedIds.has(user.id))
      .map(user => ({
        jellyfinUserId: user.id,
        username: user.name,
        isDisabled: user.isDisabled,
        enableAllFolders: user.enableAllFolders,
        enabledFolders: user.enabledFolders,
      }));
  }

  /** 读取本地托管用户列表，并与 Jellyfin 实时对齐媒体库权限及存活状态。 */
  async listManagedUsers(): Promise<{
    jellyfinAvailable: boolean;
    libraries: JellyfinLibrarySummary[];
    items: ManagedJellyfinUserItem[];
  }> {
    const [userRepo, subRepo] = await Promise.all([
      this.database.getRepository(JellyfinUser),
      this.database.getRepository(JellyfinSubscription),
    ]);
    const [managedUsers, rawCounts] = await Promise.all([
      userRepo.find({ order: { createdAt: 'ASC' } }),
      subRepo
        .createQueryBuilder('sub')
        .select('sub.user_id', 'userId')
        .addSelect('COUNT(*)', 'total')
        .groupBy('sub.user_id')
        .getRawMany<{ userId: string; total: string }>(),
    ]);
    const linkedCounts = new Map(rawCounts.map(row => [row.userId, Number(row.total) || 0]));

    let jellyfinAvailable = false;
    let libraries: JellyfinLibrarySummary[] = [];
    const remoteById = new Map<string, JellyfinRemoteUser>();
    try {
      const client = await this.jellyfin.connect();
      const [remoteUsers, remoteLibraries] = await Promise.all([client.users(), client.allLibraries()]);
      jellyfinAvailable = true;
      libraries = remoteLibraries;
      for (const remote of remoteUsers) remoteById.set(remote.id, remote);
    } catch {
      // Jellyfin 暂未配置或不可达时仍展示本地托管列表，避免管理页整体报错。
      jellyfinAvailable = false;
    }

    return {
      jellyfinAvailable,
      libraries,
      items: managedUsers.map(local => buildManagedUserItem(
        local,
        remoteById.get(local.jellyfinUserId),
        jellyfinAvailable,
        linkedCounts.get(local.id) ?? 0,
      )),
    };
  }

  /** 在 Jellyfin 新建普通用户、写入媒体库权限并将凭据纳入本地托管表。 */
  async createManagedUser(input: CreateManagedJellyfinUserInput): Promise<ManagedJellyfinUserItem> {
    const username = parseUsername(input.username);
    const password = parsePassword(input.password);
    const note = parseOptionalNote(input.note);
    const { enableAllFolders, enabledFolders } = parseLibrarySelection(input.enableAllFolders, input.enabledFolders);

    const client = await this.jellyfin.connect();
    await this.assertLibrariesExist(client, enableAllFolders, enabledFolders);

    const existingUsers = await client.users();
    if (existingUsers.some(user => user.name.toLowerCase() === username.toLowerCase())) {
      throw new ConflictException('Jellyfin 用户名已存在');
    }

    const created = await client.createUser(username, password);
    const updatedRemote = await client.updateUserLibraryPolicy(created.id, enableAllFolders, enabledFolders);

    const repo = await this.database.getRepository(JellyfinUser);
    const saved = await repo.save(repo.create({
      jellyfinUserId: updatedRemote.id,
      jellyfinUsername: updatedRemote.name,
      jellyfinPassword: password,
      note,
    }));

    return buildManagedUserItem(saved, updatedRemote, true, 0);
  }

  /** 纳管 Jellyfin 中已有的普通用户（校验当前密码或由管理员重置后写入本地托管表）。 */
  async adoptManagedUser(input: AdoptManagedJellyfinUserInput): Promise<ManagedJellyfinUserItem> {
    const jfUserId = jellyfinId(input.jellyfinUserId);
    if (!jfUserId) throw new BadRequestException('Jellyfin 用户标识无效');
    const password = parsePassword(input.password);
    const resetPassword = input.resetPassword === true;
    const note = parseOptionalNote(input.note);

    const repo = await this.database.getRepository(JellyfinUser);
    const duplicate = await repo.findOneBy({ jellyfinUserId: jfUserId });
    if (duplicate) throw new ConflictException('该 Jellyfin 用户已在托管列表中');

    const client = await this.jellyfin.connect();
    const remote = await client.user(jfUserId);
    if (!remote) throw new NotFoundException('Jellyfin 中不存在该用户');
    if (remote.isAdministrator) throw new BadRequestException('不允许纳管 Jellyfin 管理员账号');

    if (resetPassword) {
      await client.resetUserPassword(remote.id, password);
    } else {
      await client.authenticateUser(remote.name, password);
    }

    const saved = await repo.save(repo.create({
      jellyfinUserId: remote.id,
      jellyfinUsername: remote.name,
      jellyfinPassword: password,
      note,
    }));

    return buildManagedUserItem(saved, remote, true, 0);
  }

  /** 更新托管用户在 Jellyfin 中的可访问媒体库权限（先读全量 Policy 再合并写回）。 */
  async updateManagedUserLibraries(
    id: string,
    input: UpdateManagedUserLibrariesInput,
  ): Promise<{ id: string; jellyfinUserId: string; enableAllFolders: boolean; enabledFolders: string[] }> {
    const localUser = await this.findManagedUserOrFail(id);
    const { enableAllFolders, enabledFolders } = parseLibrarySelection(input.enableAllFolders, input.enabledFolders);

    const client = await this.jellyfin.connect();
    await this.assertLibrariesExist(client, enableAllFolders, enabledFolders);
    const updatedRemote = await client.updateUserLibraryPolicy(localUser.jellyfinUserId, enableAllFolders, enabledFolders);

    return {
      id: localUser.id,
      jellyfinUserId: localUser.jellyfinUserId,
      enableAllFolders: updatedRemote.enableAllFolders,
      enabledFolders: updatedRemote.enabledFolders,
    };
  }

  /** 重置托管用户在 Jellyfin 与本地托管表中的密码，并自动为关联启用订阅发布新版本。 */
  async resetManagedUserPassword(
    id: string,
    input: ResetManagedUserPasswordInput,
  ): Promise<{ id: string; syncedSubscriptions: number }> {
    const password = parsePassword(input.password);
    const localUser = await this.findManagedUserOrFail(id);

    const client = await this.jellyfin.connect();
    // 先调用 Jellyfin 改密，上游失败时不改动本地记录与订阅版本，保证两端凭据一致。
    await client.resetUserPassword(localUser.jellyfinUserId, password);

    const [settings, globalConfig] = await Promise.all([
      this.ensureSettings(),
      this.jellyfin.readConfig(),
    ]);
    const effectiveBaseUrl = resolveEffectiveJellyfinBaseUrl(settings, globalConfig.baseUrl);

    const syncedSubscriptions = await this.database.transaction(async manager => {
      const userRepo = manager.getRepository(JellyfinUser);
      const user = await userRepo.findOneBy({ id: localUser.id });
      if (!user) throw new NotFoundException('托管用户不存在');
      user.jellyfinPassword = password;
      await userRepo.save(user);

      const affected = await manager.getRepository(JellyfinSubscription).find({
        where: { userId: user.id, enabled: true },
      });
      if (!affected.length || !effectiveBaseUrl) return 0;

      return republishSubscriptionsInTransaction({
        manager,
        subscriptions: affected,
        usersById: new Map([[user.id, user]]),
        settings,
        jellyfinBaseUrl: effectiveBaseUrl,
        note: '托管用户密码已重置',
      });
    });

    return { id: localUser.id, syncedSubscriptions };
  }

  /** 从本地托管表移除用户（仍被订阅引用时拒绝；默认不删除 Jellyfin 侧账号）。 */
  async deleteManagedUser(id: string): Promise<void> {
    if (!uuidPattern.test(id)) throw new NotFoundException('托管用户不存在');
    await this.database.transaction(async manager => {
      const userRepo = manager.getRepository(JellyfinUser);
      const user = await userRepo.findOneBy({ id });
      if (!user) throw new NotFoundException('托管用户不存在');

      const linkedCount = await manager.getRepository(JellyfinSubscription).countBy({ userId: id });
      if (linkedCount > 0) {
        throw new ConflictException('该托管用户仍被订阅引用，请先删除或改绑关联订阅');
      }
      await userRepo.delete({ id });
    });
  }

  /** 校验选定的媒体库标识确实存在于当前 Jellyfin 实例中。 */
  private async assertLibrariesExist(
    client: JellyfinClient,
    enableAllFolders: boolean,
    enabledFolders: string[],
  ): Promise<void> {
    if (enableAllFolders || !enabledFolders.length) return;
    const libraries = await client.allLibraries();
    const validIds = new Set(libraries.map(item => item.id));
    if (enabledFolders.some(id => !validIds.has(id))) {
      throw new BadRequestException('所选媒体库不存在，请刷新后重试');
    }
  }

  /** 按 UUID 查询本地托管用户，非法格式或不存在均返回 404。 */
  private async findManagedUserOrFail(id: string): Promise<JellyfinUser> {
    if (!uuidPattern.test(id)) throw new NotFoundException('托管用户不存在');
    const repo = await this.database.getRepository(JellyfinUser);
    const user = await repo.findOneBy({ id });
    if (!user) throw new NotFoundException('托管用户不存在');
    return user;
  }
}
