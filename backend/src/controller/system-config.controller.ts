import { BadRequestException, Body, Controller, Get, Header, Headers, NotFoundException, Param, Post, Put, UseGuards } from '@nestjs/common';
import { AdminGuard } from '../middleware/admin.guard';
import { SystemConfigServiceName, isNotificationChannel } from '../model/system-config.entity';
import { MessageNotificationService } from '../service/message-notification.service';
import { SystemConfigService } from '../service/system-config.service';
import type { SaveSystemConfig, SaveWebhookConfig } from '../service/system-config.service';
import { requireJson } from '../util/http';

type ConfigBody = {
  baseUrl?: unknown;
  apiKey?: unknown;
  defaultModel?: unknown;
  webhookUrl?: unknown;
  secret?: unknown;
  clearSecret?: unknown;
};

/** 校验路由只指向系统配置支持的服务或通知渠道。 */
function readServiceName(service: SystemConfigServiceName): SystemConfigServiceName {
  if (!Object.values(SystemConfigServiceName).includes(service)) {
    throw new NotFoundException('服务配置不存在');
  }
  return service;
}

/** 校验服务基础地址并清理尾部斜杠，保留反向代理路径。 */
function readBaseUrl(value: unknown): string {
  if (typeof value !== 'string' || !/^https?:\/\//i.test(value.trim()) || /[?#\u0000-\u0020\u007f\\]/.test(value.trim())) {
    throw new BadRequestException('请填写有效的 HTTP 或 HTTPS 服务地址');
  }
  const url = URL.parse(value.trim());
  if (!url || url.username || url.password || url.href.length > 2048) {
    throw new BadRequestException('服务地址无效或包含凭据');
  }
  return url.href.replace(/\/+$/, '');
}

/** 校验 Webhook 地址：允许留空以停用渠道，保留查询参数（如钉钉 access_token），禁止片段与内嵌凭据。 */
function readWebhookUrl(value: unknown): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string') throw new BadRequestException('请填写有效的 HTTP 或 HTTPS Webhook 地址');
  const trimmed = value.trim();
  if (!trimmed) return null;
  if (!/^https?:\/\//i.test(trimmed) || /[#\u0000-\u0020\u007f\\]/.test(trimmed)) {
    throw new BadRequestException('请填写有效的 HTTP 或 HTTPS Webhook 地址');
  }
  const url = URL.parse(trimmed);
  if (!url || url.username || url.password || url.href.length > 2048) {
    throw new BadRequestException('Webhook 地址无效或包含凭据');
  }
  return url.href;
}

/** 校验配置表单，区分基础外部服务与飞书/钉钉 Webhook 渠道。 */
function readConfig(service: SystemConfigServiceName, body?: ConfigBody): SaveSystemConfig | SaveWebhookConfig {
  if (isNotificationChannel(service)) {
    const webhookUrl = readWebhookUrl(body?.webhookUrl);
    const { secret, clearSecret } = body ?? {};
    if (clearSecret !== undefined && typeof clearSecret !== 'boolean') {
      throw new BadRequestException('清空密钥参数无效');
    }
    if (secret !== undefined && secret !== null && (typeof secret !== 'string' || secret.length > 1024 || /[^ -~]/.test(secret))) {
      throw new BadRequestException('签名密钥格式无效');
    }
    return {
      webhookUrl,
      secret: typeof secret === 'string' ? secret.trim() || undefined : secret,
      clearSecret,
    };
  }
  const baseUrl = readBaseUrl(body?.baseUrl);
  const { apiKey, defaultModel } = body ?? {};
  if (apiKey !== undefined && (typeof apiKey !== 'string' || apiKey.length > 1024 || /[^ -~]/.test(apiKey))) {
    throw new BadRequestException('API Key 格式无效');
  }
  if (defaultModel !== undefined && (service !== SystemConfigServiceName.DeepSeek
    || (defaultModel !== null && (typeof defaultModel !== 'string' || defaultModel.length > 255)))) {
    throw new BadRequestException('默认模型无效');
  }
  return { baseUrl, apiKey: apiKey?.trim(), defaultModel: typeof defaultModel === 'string' ? defaultModel.trim() || null : defaultModel };
}

@Controller('system-config')
@UseGuards(AdminGuard)
export class SystemConfigController {
  /** 注入系统配置读写服务与消息通知聚合服务。 */
  constructor(
    private readonly configs: SystemConfigService,
    private readonly notifications: MessageNotificationService,
  ) {}

  /** 返回全部外部服务与通知渠道的配置摘要。 */
  @Get()
  @Header('Cache-Control', 'no-store')
  list() {
    return this.configs.list();
  }

  /** 通过只读请求检测保存的基础服务配置；Webhook 渠道仅返回配置状态不发消息。 */
  @Get(':service/status')
  @Header('Cache-Control', 'no-store')
  status(@Param('service') service: SystemConfigServiceName) {
    return this.configs.check(readServiceName(service));
  }

  /** 校验并保存指定服务或通知渠道配置。 */
  @Put(':service')
  @Header('Cache-Control', 'no-store')
  save(
    @Param('service') service: SystemConfigServiceName,
    @Headers('content-type') contentType: string | undefined,
    @Body() body: ConfigBody | undefined,
  ) {
    requireJson(contentType);
    const target = readServiceName(service);
    return this.configs.save(target, readConfig(target, body));
  }

  /** 手动向已配置的飞书或钉钉 Webhook 发送测试消息。 */
  @Post(':service/test')
  @Header('Cache-Control', 'no-store')
  testWebhook(
    @Param('service') service: SystemConfigServiceName,
    @Headers('content-type') contentType: string | undefined,
  ) {
    requireJson(contentType);
    const target = readServiceName(service);
    if (!isNotificationChannel(target)) {
      throw new BadRequestException('仅飞书和钉钉支持发送测试消息');
    }
    return this.notifications.sendTest(target);
  }
}
