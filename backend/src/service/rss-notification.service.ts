import { createHash, createHmac, randomBytes } from 'node:crypto';
import { BadRequestException, ConflictException, Injectable, ServiceUnavailableException } from '@nestjs/common';
import { buildRssHook, describeRssHook, rssCallbackOrigin, rssCallbackPath, rssCallbackProbePath, rssCallbackProofHeader, rssNotificationKeys, rssNotificationConfigName as settingName } from '../util/rss-notification';
import type { NotificationEvent, RssNotificationPreferences } from '../util/rss-notification';
import { isJsonObject } from '../util/rss-items';
import { DatabaseService } from './database.service';
import { QBittorrentDownloadService } from './qbittorrent-download.service';
import type { QBittorrentDownloadClient } from './qbittorrent-download.service';
import { RedisService } from './redis.service';
import { SystemConfigService } from './system-config.service';

const receiptPrefix = 'rss-download:notifications:last:';
const events = ['added', 'completed'] as const;

type NotificationSettings = { autoConfigure?: boolean; manualOrigin?: string | null; callbackToken?: string };
type SaveNotifications = {
  autoConfigure: boolean;
  manualOrigin?: string;
  addedEnabled?: boolean;
  completedEnabled?: boolean;
  replaceExternal?: boolean;
  expectedRevision?: string;
};

/** 只接收通知开关和地址，命令模板由服务端控制。 */
function parseNotificationSave(value: unknown): SaveNotifications {
  if (!isJsonObject(value) || typeof value.autoConfigure !== 'boolean'
      || (value.manualOrigin !== undefined && typeof value.manualOrigin !== 'string')
      || (value.addedEnabled !== undefined && typeof value.addedEnabled !== 'boolean')
      || (value.completedEnabled !== undefined && typeof value.completedEnabled !== 'boolean')
      || (value.replaceExternal !== undefined && typeof value.replaceExternal !== 'boolean')
      || (value.expectedRevision !== undefined
        && (typeof value.expectedRevision !== 'string' || !/^[a-f0-9]{64}$/u.test(value.expectedRevision)))) {
    throw new BadRequestException('通知配置格式无效');
  }
  const input = value as SaveNotifications;
  if (!input.autoConfigure && [input.manualOrigin, input.addedEnabled, input.completedEnabled].some(value => value !== undefined)
      && (input.addedEnabled === undefined || input.completedEnabled === undefined)) {
    throw new BadRequestException('请指定新增和完成通知的开关');
  }
  return input;
}

/** 标识回读版本，保护管理员确认之后的外部配置变更。 */
function revisionOf(settings: RssNotificationPreferences): string {
  return createHash('sha256').update(JSON.stringify(settings)).digest('hex');
}

@Injectable()
export class RssNotificationService {
  private readonly probeKey = randomBytes(32);

  /** 复用 qBittorrent 连接、系统配置和 Redis。 */
  constructor(
    private readonly qbittorrent: QBittorrentDownloadService,
    private readonly configs: SystemConfigService,
    private readonly database: DatabaseService,
    private readonly redis: RedisService,
  ) {}

  /** 通知设置回读和地址识别独立返回，一项失败仍可查看另一项。 */
  async read() {
    const client = await this.qbittorrent.connect();
    const settings = await this.configs.get<NotificationSettings>(settingName);
    const token = settings?.callbackToken;
    const [host, result, receipts] = await Promise.all([
      client.detectNotificationHost(),
      client.notificationPreferences().then(
        raw => ({
          qbittorrent: {
            added: {
              ...describeRssHook(raw.autorun_on_torrent_added_enabled, raw.autorun_on_torrent_added_program, 'added', token),
              command: raw.autorun_on_torrent_added_program,
            },
            completed: {
              ...describeRssHook(raw.autorun_enabled, raw.autorun_program, 'completed', token),
              command: raw.autorun_program,
            },
          },
          revision: revisionOf(raw), readError: null,
        }),
        () => ({ qbittorrent: null, revision: null, readError: '无法读取 qBittorrent 通知配置，请检查连接或刷新重试' }),
      ),
      this.redis.getMany(events.map(event => receiptPrefix + event)).catch(() => [null, null]),
    ]);
    const deployedOrigin = rssCallbackOrigin(process.env.RSS_QBIT_CALLBACK_ORIGIN ?? '');
    const address = deployedOrigin ? { ...host, callbackUrl: deployedOrigin + rssCallbackPath,
      reason: host.ip ? null : '使用部署配置中的候选回调地址' } : host;
    return { ...result, host: address, autoConfigure: settings?.autoConfigure ?? false, manualOrigin: settings?.manualOrigin ?? null,
      tokenConfigured: Boolean(token), lastReceivedAt: { added: receipts[0], completed: receipts[1] } };
  }

  /** 读取通知配置中保存的独立回调令牌。 */
  async callbackToken(): Promise<string | undefined> {
    return (await this.configs.get<NotificationSettings>(settingName))?.callbackToken;
  }

  /** 已验证且成功接收的通知更新独立的最近接收时间。 */
  async recordReceipt(event: NotificationEvent): Promise<void> {
    await this.redis.evaluate(`
      local previous = redis.call('GET', KEYS[1])
      if not previous or previous < ARGV[1] then redis.call('SET', KEYS[1], ARGV[1]) end
    `, [receiptPrefix + event], [new Date().toISOString()]);
  }

  /** 用进程私有密钥对地址校验挑战签名，回调令牌无需参与探测。 */
  probeProof(challenge: string): string {
    return createHmac('sha256', this.probeKey).update(challenge).digest('hex');
  }

  /** 串行写入并回读通知设置，再返回独立的地址探测结果。 */
  async save(value: unknown) {
    const input = parseNotificationSave(value);
    const saved = await this.database.withAdvisoryLock(':rss-download-notifications', async () => {
      if (!input.autoConfigure && input.addedEnabled === undefined && input.completedEnabled === undefined) {
        await this.configs.update<NotificationSettings>(settingName, current => ({ ...current, autoConfigure: false }));
        return { callbackOrigin: undefined };
      }
      return { callbackOrigin: await this.apply(input) };
    });
    if (!saved) throw new ConflictException('通知配置正在保存，请刷新后重试');
    const [result, addressVerified] = await Promise.all([
      this.read(),
      saved.callbackOrigin ? this.verifyOrigin(saved.callbackOrigin) : true,
    ]);
    return { ...result, addressWarning: addressVerified ? null : '工具箱未能验证回调地址，请确认 qBittorrent 能访问该地址' };
  }

  /** 生成最小设置差异，明确确认后才覆盖已有外部程序。 */
  private async apply(input: SaveNotifications): Promise<string | undefined> {
    const client = await this.qbittorrent.connect();
    const raw = await client.notificationPreferences();
    const revision = revisionOf(raw);
    if (input.expectedRevision && input.expectedRevision !== revision) {
      throw new ConflictException({ message: 'qBittorrent 通知配置已变更，请刷新状态后重试', data: { revision } });
    }
    const current = await this.configs.get<NotificationSettings>(settingName);
    const enabled = { added: input.autoConfigure || Boolean(input.addedEnabled), completed: input.autoConfigure || Boolean(input.completedEnabled) };
    const token = current?.callbackToken;
    const conflicts = events.filter(event => {
      const keys = rssNotificationKeys[event];
      const existing = describeRssHook(raw[keys.enabled], raw[keys.command], event, token);
      return existing.owner === 'external' && (enabled[event] || raw[keys.enabled] !== enabled[event]);
    });
    if (conflicts.length && (!input.replaceExternal || input.expectedRevision !== revision)) {
      throw new ConflictException({ message: 'qBittorrent 已有外部程序，请确认要替换的通知',
        data: { revision, events: conflicts } });
    }
    const needsCallback = enabled.added || enabled.completed;
    const origin = await this.resolveOrigin(input, client, needsCallback);
    let effectiveToken = token;
    if (enabled.added || enabled.completed) {
      if (token && !/^[a-z0-9._~-]{1,256}$/iu.test(token)) {
        throw new BadRequestException('现有回调令牌无法用于通知命令，请改用 URL 安全字符');
      }
      if (!effectiveToken) {
        const generated = randomBytes(32).toString('base64url');
        const saved = await this.configs.update<NotificationSettings>(settingName,
          previous => ({ ...previous, callbackToken: previous?.callbackToken || generated }));
        effectiveToken = saved.callbackToken!;
      }
    }
    const patch: Partial<RssNotificationPreferences> = {};
    for (const event of events) {
      const keys = rssNotificationKeys[event];
      if (enabled[event] !== raw[keys.enabled]) patch[keys.enabled] = enabled[event];
      if (enabled[event]) {
        const command = buildRssHook(event, origin!, effectiveToken!);
        if (command !== raw[keys.command]) patch[keys.command] = command;
      }
    }
    const entries = Object.entries(patch) as Array<[keyof RssNotificationPreferences, string | boolean]>;
    if (entries.length) {
      const currentUpstream = revisionOf(await client.notificationPreferences());
      if (currentUpstream !== revision) {
        throw new ConflictException({ message: 'qBittorrent 通知配置已变更，请刷新状态后重试', data: { revision: currentUpstream } });
      }
      await client.saveNotificationPreferences(patch);
    }
    const actual = entries.length ? await client.notificationPreferences() : raw;
    if (entries.some(([key, expected]) => actual[key] !== expected)) {
      throw new ServiceUnavailableException('通知配置写入结果待确认，请刷新 qBittorrent 状态');
    }
    await this.configs.update<NotificationSettings>(settingName, previous => ({
      ...previous, autoConfigure: input.autoConfigure,
      ...(!input.autoConfigure && input.manualOrigin !== undefined ? { manualOrigin: origin ?? null } : {}),
    }));
    return needsCallback ? origin : undefined;
  }

  /** 解析自动或手动地址，校验通知命令支持的 HTTP(S) 格式。 */
  private async resolveOrigin(input: SaveNotifications, client: QBittorrentDownloadClient, required: boolean) {
    let candidate = input.manualOrigin?.trim();
    if (input.autoConfigure) {
      candidate = process.env.RSS_QBIT_CALLBACK_ORIGIN || undefined;
      if (!candidate) {
        const host = await client.detectNotificationHost();
        if (!host.callbackUrl) throw new BadRequestException(host.reason ?? '未识别到工具箱地址');
        candidate = host.callbackUrl.slice(0, -rssCallbackPath.length);
      }
    }
    if (!candidate && !required) return undefined;
    const origin = candidate && rssCallbackOrigin(candidate);
    if (!origin) throw new BadRequestException('请填写有效的工具箱 HTTP 或 HTTPS 访问地址');
    return origin;
  }

  /** 仅探测工具箱到回调地址的通路，使用签名且不传递回调令牌。 */
  private async verifyOrigin(origin: string): Promise<boolean> {
    const challenge = randomBytes(16).toString('hex');
    let verified = false;
    try {
      const response = await fetch(origin + rssCallbackProbePath + '?challenge=' + challenge,
        { redirect: 'error', signal: AbortSignal.timeout(3000) });
      verified = response.ok && response.headers.get(rssCallbackProofHeader) === this.probeProof(challenge);
      await response.body?.cancel().catch(() => undefined);
    } catch {
      // 探测异常时给出统一说明，避免透出网络诊断及原始响应。
    }
    return verified;
  }

}
