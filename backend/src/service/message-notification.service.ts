import { Injectable, Logger } from '@nestjs/common';
import { notificationIntegrationName } from '../model/notification-integration.model';
import type { NotificationIntegration } from '../model/notification-integration.model';
import type { NotificationAggregateResult, NotificationMessage } from '../util/message-notification';
import { notifyViaZWebhook } from '../util/z-webhook-client';
import { SystemConfigService } from './system-config.service';

@Injectable()
export class MessageNotificationService {
  private readonly logger = new Logger(MessageNotificationService.name);

  constructor(private readonly configs: SystemConfigService) {}

  /** 按当前配置交由 z-webhook 投递，配置或上游异常时不阻断业务。 */
  async notify(message: NotificationMessage): Promise<NotificationAggregateResult> {
    const empty = { attempted: 0, succeeded: 0, results: [] };
    if (!message.content?.trim()) return empty;
    let integration: NotificationIntegration | null;
    try {
      integration = await this.configs.get<NotificationIntegration>(notificationIntegrationName);
    } catch {
      this.logger.warn('无法读取通知服务配置');
      return empty;
    }
    if (!integration?.baseUrl || !integration.apiKey) return empty;
    const result = await notifyViaZWebhook(integration.baseUrl, integration.apiKey, message);
    if (result.reason) this.logger.warn(result.reason);
    return {
      attempted: result.attempted,
      succeeded: result.succeeded,
      results: result.results.map(({ type, ok, reason }) => ({ channel: type, ok, ...(reason ? { reason } : {}) })),
    };
  }

  /** 使用已保存的连接发送测试，保留各渠道名称与结果。 */
  async sendServiceTest() {
    const integration = await this.configs.get<NotificationIntegration>(notificationIntegrationName);
    const sentAt = new Date().toISOString();
    if (!integration?.baseUrl || !integration.apiKey) {
      return { ok: false, sentAt, attempted: 0, succeeded: 0, results: [], reason: '请先保存通知服务地址和 API Key' };
    }
    const result = await notifyViaZWebhook(integration.baseUrl, integration.apiKey, {
      title: 'Z Media Workflow 通知测试', content: '这是一条来自 Z Media Workflow 的测试消息。', format: 'text',
    });
    const reason = result.reason ?? (result.attempted === 0 ? 'API Key 没有可用的通知渠道'
      : result.succeeded !== result.attempted ? '成功 ' + result.succeeded + ' / ' + result.attempted + ' 个渠道' : undefined);
    return { ...result, ok: reason === undefined, sentAt, reason };
  }
}
