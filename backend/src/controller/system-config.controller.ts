import { BadRequestException, Body, Controller, Get, Header, Headers, NotFoundException, Param, Post, Put } from '@nestjs/common';
import { SystemConfigServiceName } from '../model/system-config.entity';
import type { SaveNotificationIntegration } from '../model/notification-integration.model';
import { MessageNotificationService } from '../service/message-notification.service';
import { SystemConfigService } from '../service/system-config.service';
import type { SaveSystemConfig } from '../service/system-config.service';
import { requireJson } from '../util/http';

type ConfigBody = {
  baseUrl?: unknown;
  apiKey?: unknown;
  defaultModel?: unknown;
};

/** 校验路由只指向系统配置支持的服务。 */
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

/** 校验基础外部服务和 z-webhook 配置表单。 */
function readConfig(service: SystemConfigServiceName, body?: ConfigBody): SaveSystemConfig | SaveNotificationIntegration {
  if (service === SystemConfigServiceName.Webhook) {
    const { baseUrl, apiKey } = body ?? {};
    if (typeof baseUrl !== 'string'
      || (apiKey !== undefined && (typeof apiKey !== 'string' || (apiKey.trim() && !/^zwh_[A-Za-z0-9_-]{43}$/.test(apiKey.trim()))))) {
      throw new BadRequestException('通知服务配置格式无效');
    }
    return { baseUrl: baseUrl.trim() ? readBaseUrl(baseUrl) : null, apiKey: apiKey?.trim() || undefined };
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

  /** 校验并保存指定服务配置。 */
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

  /** 手动向已保存的通知服务发送测试消息。 */
  @Post('webhook/test')
  @Header('Cache-Control', 'no-store')
  testWebhook(@Headers('content-type') contentType: string | undefined) {
    requireJson(contentType);
    return this.notifications.sendServiceTest();
  }
}
