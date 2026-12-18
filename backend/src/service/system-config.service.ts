import { randomUUID } from 'node:crypto';
import { BadRequestException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import type { EntityManager } from 'typeorm';
import { SystemConfig, SystemConfigServiceName } from '../model/system-config.entity';
import { notificationIntegrationName } from '../model/notification-integration.model';
import type { NotificationIntegration, SaveNotificationIntegration } from '../model/notification-integration.model';
import { probeConfiguredService } from '../util/system-config-probe';
import { DatabaseService } from './database.service';
import { RedisService } from './redis.service';

const cacheSeconds = '300';
const pendingPrefix = 'pending:';
const valuePrefix = 'value:';
const emptyNotification: NotificationIntegration = { baseUrl: null, apiKey: null };

/** 只返回新通知服务的 Key 设置状态。 */
function notificationSummary(config: NotificationIntegration) {
  return { service: SystemConfigServiceName.Webhook, baseUrl: config.baseUrl, hasApiKey: Boolean(config.apiKey) } as const;
}

const readCache = `
local entry = redis.call('GET', KEYS[1])
if entry then return entry end
redis.call('SET', KEYS[1], ARGV[1], 'EX', ARGV[2])
return ARGV[1]
`;
const fillCache = `
if redis.call('GET', KEYS[1]) ~= ARGV[1] then return 0 end
redis.call('SET', KEYS[1], ARGV[2], 'EX', ARGV[3])
return 1
`;

export type SaveSystemConfig = {
  baseUrl: string;
  apiKey?: string;
  defaultModel?: string | null;
};

type ServiceConfigValue = {
  baseUrl: string | null;
  apiKey: string | null;
  defaultModel: string | null;
};

/** 生成外部服务配置的存储名称。 */
function configName(service: SystemConfigServiceName): string {
  return `integration.${service}`;
}

/** 返回仅管理员可读取的连接配置。 */
function administratorConfig(service: SystemConfigServiceName, integration: ServiceConfigValue) {
  return {
    service,
    baseUrl: integration.baseUrl,
    hasApiKey: Boolean(integration.apiKey),
    apiKey: integration.apiKey ?? null,
    ...(service === SystemConfigServiceName.DeepSeek ? { defaultModel: integration.defaultModel } : {}),
  };
}

@Injectable()
export class SystemConfigService {
  private readonly logger = new Logger(SystemConfigService.name);

  /** 注入共享数据库和 Redis 服务。 */
  constructor(private readonly database: DatabaseService, private readonly redis: RedisService) {}

  /** 优先读 Redis，缺失、过期或不可用时读取 MariaDB。 */
  async get<T>(name: string): Promise<T | null> {
    const key = this.cacheKey(name);
    let marker: string | undefined;
    try {
      const entry = await this.redis.evaluate(readCache, [key], [pendingPrefix + randomUUID(), cacheSeconds]);
      if (typeof entry === 'string' && entry.startsWith(valuePrefix)) {
        return JSON.parse(entry.slice(valuePrefix.length)) as T;
      }
      if (typeof entry === 'string' && entry.startsWith(pendingPrefix)) marker = entry;
    } catch {
      // Redis 异常或缓存内容损坏时，继续使用数据库中的配置。
    }

    const repository = await this.database.getRepository(SystemConfig);
    const config = await repository.findOneBy({ name });
    if (!config) return null;
    if (marker) {
      try {
        // 保存或过期会移除原标记，使较早的读取不能回填旧值。
        await this.redis.evaluate(fillCache, [key], [marker, valuePrefix + JSON.stringify(config.value), cacheSeconds]);
      } catch {
        // 缓存回填失败不影响已读取的配置。
      }
    }
    return config.value as T;
  }

  /** 读取管理员可见的全部服务配置，按服务定义顺序返回。 */
  async list() {
    const configs = await Promise.all(Object.values(SystemConfigServiceName).map(async service => {
      if (service === SystemConfigServiceName.Webhook) {
        return notificationSummary(await this.get<NotificationIntegration>(notificationIntegrationName) ?? emptyNotification);
      }
      const config = await this.get<ServiceConfigValue>(configName(service));
      return config ? administratorConfig(service, config) : null;
    }));
    return configs.filter(config => config !== null);
  }

  /** 检测已保存的基础服务配置；Webhook 渠道不主动外发消息，仅返回当前是否已配置。 */
  async check(service: SystemConfigServiceName) {
    if (service === SystemConfigServiceName.Webhook) {
      const config = await this.get<NotificationIntegration>(notificationIntegrationName);
      return { service, state: config?.baseUrl && config.apiKey ? ('configured' as const) : ('unconfigured' as const), checkedAt: null };
    }
    const config = await this.get<ServiceConfigValue>(configName(service));
    if (!config?.baseUrl || !config.apiKey) {
      return { service, state: 'unconfigured' as const, checkedAt: null };
    }

    const result = await probeConfiguredService(service, config.baseUrl, config.apiKey);
    return { service, ...result, checkedAt: new Date().toISOString() };
  }

  /** 锁定目标服务配置后保存，防止并发保存误覆盖凭据。 */
  async save(service: SystemConfigServiceName, input: SaveSystemConfig | SaveNotificationIntegration) {
    if (service === SystemConfigServiceName.Webhook) {
      return this.saveNotification(input as SaveNotificationIntegration);
    }
    const baseInput = input as SaveSystemConfig;
    const config = await this.update<ServiceConfigValue>(configName(service), current => {
      // 变更服务器来源时，需要管理员为新来源明确提供凭据。
      if (!baseInput.apiKey && current.apiKey && current.baseUrl
        && new URL(current.baseUrl).origin !== new URL(baseInput.baseUrl).origin) {
        throw new BadRequestException('服务地址的协议、主机或端口变更时，请重新填写 API Key');
      }
      return {
        baseUrl: baseInput.baseUrl,
        apiKey: baseInput.apiKey || current.apiKey || null,
        defaultModel: baseInput.defaultModel === undefined ? current.defaultModel : baseInput.defaultModel,
      };
    });
    return administratorConfig(service, config);
  }

  /** 保存通知服务地址和 API Key；清空地址时一并清空 Key。 */
  private async saveNotification(input: SaveNotificationIntegration) {
    const config = await this.update<NotificationIntegration>(notificationIntegrationName, current => {
      if (!input.baseUrl) {
        if (input.apiKey) throw new BadRequestException('请先填写通知服务地址');
        return { ...emptyNotification };
      }
      if (!input.apiKey && current.apiKey && current.baseUrl
        && new URL(current.baseUrl).origin !== new URL(input.baseUrl).origin) {
        throw new BadRequestException('服务地址的协议、主机或端口变更时，请重新填写 API Key');
      }
      const apiKey = input.apiKey || current.apiKey;
      if (!apiKey) throw new BadRequestException('请填写通知服务 API Key');
      return { baseUrl: input.baseUrl, apiKey };
    }, emptyNotification);
    return notificationSummary(config);
  }

  /** 锁定已有配置并更新，数据库提交后使对应缓存失效。 */
  async update<T>(name: string, change: (current: T, manager: EntityManager) => T | Promise<T>, initial?: T): Promise<T> {
    const value = await this.database.transaction(async manager => {
      const repository = manager.getRepository(SystemConfig);
      if (initial !== undefined) {
        // 初始化与读取同一行锁串行化，旧数据库无需预置配置行。
        await manager.query(
          'INSERT INTO system_configs (name, value) VALUES (?, ?) ON DUPLICATE KEY UPDATE name = name',
          [name, JSON.stringify(initial)],
        );
      }
      const config = await repository.findOne({ where: { name }, lock: { mode: 'pessimistic_write' } });
      if (!config) throw new NotFoundException('服务配置不存在');

      const updated = await change(config.value as T, manager);
      config.value = updated;
      await repository.save(config);
      return updated;
    });
    try {
      await this.redis.delete(this.cacheKey(name));
    } catch {
      this.logger.warn('系统配置缓存失效操作失败，缓存将按有效期过期');
    }
    return value;
  }

  /** 构造配置业务键，环境前缀由 RedisService 统一添加。 */
  private cacheKey(name: string): string {
    return `config:${name}`;
  }
}
