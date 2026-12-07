import { BadRequestException, Injectable, ServiceUnavailableException } from '@nestjs/common';
import { SettingsRepository } from '../persistence/settings.repository';

const integrations = ['qbittorrent', 'jellyfin', 'deepseek'] as const;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function readField(value: unknown, limit: number, name: string): string {
  if (typeof value !== 'string' || value.length > limit) {
    throw new BadRequestException(`${name} 必须是长度不超过 ${limit} 的文本`);
  }

  return value.trim();
}

function readUrl(value: unknown): string {
  const address = readField(value, 2048, '服务地址');
  if (!address) {
    return '';
  }
  const url = URL.parse(address);
  if (!/^https?:\/\//i.test(address) || !url || url.username || url.password || url.search || url.hash ||
      /[\s\\?#]/u.test(address)) {
    throw new BadRequestException('服务地址必须是有效的 HTTP 或 HTTPS 地址');
  }
  return address;
}

@Injectable()
export class ConfigurationService {
  constructor(private readonly settings: SettingsRepository) {}

  async read() {
    try {
      const rows = new Map((await this.settings.read(integrations)).map(({ name, value }) => [name, value]));
      function publicFields(key: string) {
        const value = rows.get(key);
        return {
          url: typeof value?.url === 'string' ? value.url : '',
          apiKeyConfigured: typeof value?.apiKey === 'string' && value.apiKey.length > 0,
        };
      }

      const model = rows.get('deepseek')?.model;
      return {
        qbittorrent: publicFields('qbittorrent'),
        jellyfin: publicFields('jellyfin'),
        deepseek: { ...publicFields('deepseek'), model: typeof model === 'string' ? model : '' },
      };
    } catch {
      throw new ServiceUnavailableException('暂时无法读取配置，请检查数据库及迁移');
    }
  }

  async update(body: unknown) {
    if (!isRecord(body) || Object.keys(body).some((key) => !integrations.some((name) => name === key))) {
      throw new BadRequestException('仅支持 qBittorrent、Jellyfin 和 DeepSeek 配置');
    }

    const updates = new Map<string, Record<string, string>>();
    for (const key of integrations) {
      if (!Object.hasOwn(body, key)) {
        continue;
      }

      const fields = body[key];
      const allowed = key === 'deepseek' ? ['url', 'apiKey', 'model'] : ['url', 'apiKey'];
      if (!isRecord(fields) || Object.keys(fields).some((field) => !allowed.includes(field))) {
        throw new BadRequestException(`${key} 配置包含无效字段`);
      }

      const update: Record<string, string> = {};
      if (Object.hasOwn(fields, 'url')) {
        update.url = readUrl(fields.url);
      }
      if (Object.hasOwn(fields, 'model')) {
        update.model = readField(fields.model, 128, '模型名称');
      }
      if (Object.hasOwn(fields, 'apiKey')) {
        const apiKey = readField(fields.apiKey, 4096, 'API Key');
        if (apiKey) {
          update.apiKey = apiKey;
        }
      }
      if (Object.keys(update).length) {
        updates.set(key, update);
      }
    }

    if (updates.size) {
      try {
        await this.settings.merge(updates);
      } catch {
        throw new ServiceUnavailableException('暂时无法保存配置，请检查数据库及迁移');
      }
    }
    return this.read();
  }
}
