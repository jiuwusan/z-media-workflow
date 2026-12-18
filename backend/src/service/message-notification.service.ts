import { Injectable, Logger } from '@nestjs/common';
import { SystemConfigServiceName } from '../model/system-config.entity';
import type { NotificationChannel } from '../model/system-config.entity';
import { buildDingTalkRequest, buildFeishuPayload, parseWebhookResponse } from '../util/message-notification';
import type { NotificationAggregateResult, NotificationChannelResult, NotificationMessage } from '../util/message-notification';
import { SystemConfigService } from './system-config.service';
import type { WebhookConfigValue } from './system-config.service';

const sendTimeoutMs = 10_000;
const notificationChannels: readonly NotificationChannel[] = [
  SystemConfigServiceName.Feishu,
  SystemConfigServiceName.DingTalk,
];
const channelLabels: Record<NotificationChannel, string> = {
  [SystemConfigServiceName.Feishu]: '飞书',
  [SystemConfigServiceName.DingTalk]: '钉钉',
};

/** 消息通知聚合服务：统一读取飞书与钉钉 Webhook 配置，按已配置渠道并发投递，未配置时静默跳过。 */
@Injectable()
export class MessageNotificationService {
  private readonly logger = new Logger(MessageNotificationService.name);

  /** 注入系统配置服务以复用 MariaDB 与 Redis 缓存读取。 */
  constructor(private readonly configs: SystemConfigService) {}

  /** 聚合发送消息通知：双渠道均配置则并发全发，仅配置其一则单发，均未配置则不发送且不报错。 */
  async notify(message: NotificationMessage): Promise<NotificationAggregateResult> {
    if (!message.content?.trim()) {
      return { attempted: 0, succeeded: 0, results: [] };
    }
    const configured = await this.loadConfiguredChannels();
    if (!configured.length) {
      return { attempted: 0, succeeded: 0, results: [] };
    }
    // 并发投递各已配置渠道并隔离单渠道异常，避免一个渠道不可用影响另一渠道或主业务流程。
    const settled = await Promise.all(configured.map(({ channel, webhookUrl, secret }) =>
      this.deliver(channel, webhookUrl, secret, message)));
    const succeeded = settled.filter(item => item.ok).length;
    return { attempted: settled.length, succeeded, results: settled };
  }

  /** 向指定通知渠道发送一条测试消息，供管理员在系统配置页面手动验证连通性与签名。 */
  async sendTest(channel: NotificationChannel): Promise<NotificationChannelResult & { sentAt: string }> {
    const sentAt = new Date().toISOString();
    const config = await this.readChannelConfig(channel);
    if (!config?.webhookUrl) {
      return { channel, ok: false, reason: `请先保存${channelLabels[channel]} Webhook 地址`, sentAt };
    }
    const result = await this.deliver(channel, config.webhookUrl, config.secret ?? null, {
      title: 'Z Media Workflow 通知测试',
      content: `${channelLabels[channel]} Webhook 通知配置测试成功。`,
      format: 'text',
    });
    return { ...result, sentAt };
  }

  /** 批量读取当前已配置有效 Webhook 地址的渠道列表。 */
  private async loadConfiguredChannels(): Promise<Array<{ channel: NotificationChannel; webhookUrl: string; secret: string | null }>> {
    const entries = await Promise.all(notificationChannels.map(async channel => {
      const config = await this.readChannelConfig(channel);
      return config?.webhookUrl ? { channel, webhookUrl: config.webhookUrl, secret: config.secret ?? null } : null;
    }));
    return entries.filter((entry): entry is { channel: NotificationChannel; webhookUrl: string; secret: string | null } => entry !== null);
  }

  /** 读取单个渠道配置，配置服务异常时降级视为未配置并记录告警，不中断调用方主流程。 */
  private async readChannelConfig(channel: NotificationChannel): Promise<WebhookConfigValue | null> {
    try {
      return await this.configs.get<WebhookConfigValue>(`integration.${channel}`);
    } catch {
      this.logger.warn(`读取${channelLabels[channel]} Webhook 配置失败`);
      return null;
    }
  }

  /** 按对应渠道协议发送单次 Webhook 请求，校验 HTTP 状态与上游业务码且不泄露敏感凭据。 */
  private async deliver(
    channel: NotificationChannel,
    webhookUrl: string,
    secret: string | null,
    message: NotificationMessage,
  ): Promise<NotificationChannelResult> {
    const signal = AbortSignal.timeout(sendTimeoutMs);
    let targetUrl: string;
    let payload: Record<string, unknown>;
    try {
      if (channel === SystemConfigServiceName.Feishu) {
        targetUrl = webhookUrl;
        payload = buildFeishuPayload(message, secret);
      } else {
        const built = buildDingTalkRequest(webhookUrl, message, secret);
        targetUrl = built.url;
        payload = built.payload;
      }
    } catch {
      return { channel, ok: false, reason: `${channelLabels[channel]} Webhook 地址无效` };
    }

    let response: Response;
    try {
      response = await fetch(targetUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json; charset=utf-8' },
        body: JSON.stringify(payload),
        redirect: 'error',
        signal,
      });
    } catch {
      const reason = signal.aborted ? `连接${channelLabels[channel]}超时` : `无法连接${channelLabels[channel]} Webhook，请检查地址和网络`;
      this.logger.warn(`${channelLabels[channel]}消息发送失败：${reason}`);
      return { channel, ok: false, reason };
    }

    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      const reason = `${channelLabels[channel]}返回 HTTP ${response.status}`;
      this.logger.warn(`${channelLabels[channel]}消息发送失败：${reason}`);
      return { channel, ok: false, reason };
    }

    let rawBody: string;
    try {
      rawBody = await response.text();
    } catch {
      const reason = signal.aborted ? `读取${channelLabels[channel]}响应超时` : `读取${channelLabels[channel]}响应失败`;
      this.logger.warn(`${channelLabels[channel]}消息发送失败：${reason}`);
      return { channel, ok: false, reason };
    }

    const parsed = parseWebhookResponse(channel, rawBody);
    if (!parsed.ok) {
      this.logger.warn(`${channelLabels[channel]}消息发送失败：${parsed.reason}`);
      return { channel, ok: false, reason: parsed.reason };
    }
    return { channel, ok: true };
  }
}
