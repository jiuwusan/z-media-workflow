import { createHmac } from 'node:crypto';
import type { NotificationChannel } from '../model/system-config.entity';
import { SystemConfigServiceName } from '../model/system-config.entity';
import { isJsonObject } from './rss-items';

export type NotificationFormat = 'text' | 'markdown';

/** 业务模块提交给聚合通知服务的统一消息结构。 */
export type NotificationMessage = {
  /** 可选标题，提供时在飞书和钉钉中作为醒目标题展示。 */
  title?: string;
  /** 必填通知正文，支持纯文本或轻量 Markdown。 */
  content: string;
  /** 消息格式，默认 text。 */
  format?: NotificationFormat;
};

/** 单个通知渠道的发送结果明细。 */
export type NotificationChannelResult = {
  channel: NotificationChannel;
  ok: boolean;
  reason?: string;
};

/** 聚合通知发送结果，不中断业务主流程。 */
export type NotificationAggregateResult = {
  attempted: number;
  succeeded: number;
  results: NotificationChannelResult[];
};

/** 生成飞书自定义机器人 v2 签名：以 "timestamp\nsecret" 为 HMAC-SHA256 密钥对空串签名。 */
export function signFeishuWebhook(secret: string, nowMs: number = Date.now()): { timestamp: string; sign: string } {
  const timestamp = String(Math.floor(nowMs / 1000));
  const sign = createHmac('sha256', `${timestamp}\n${secret}`).update('').digest('base64');
  return { timestamp, sign };
}

/** 生成钉钉自定义机器人加签参数：以 secret 为 HMAC-SHA256 密钥对 "timestamp\nsecret" 签名。 */
export function signDingTalkWebhook(secret: string, nowMs: number = Date.now()): { timestamp: string; sign: string } {
  const timestamp = String(nowMs);
  const sign = createHmac('sha256', secret).update(`${timestamp}\n${secret}`).digest('base64');
  return { timestamp, sign };
}

/** 构造飞书自定义机器人请求体，支持纯文本与 Markdown 卡片，并在提供密钥时附带签名字段。 */
export function buildFeishuPayload(message: NotificationMessage, secret: string | null, nowMs: number = Date.now()): Record<string, unknown> {
  const title = message.title?.trim();
  const content = message.content.trim();
  const format: NotificationFormat = message.format ?? 'text';
  const payload: Record<string, unknown> = format === 'markdown'
    ? {
        msg_type: 'interactive',
        card: {
          header: { title: { tag: 'plain_text', content: title || 'Z Media Workflow 通知' } },
          elements: [{ tag: 'markdown', content }],
        },
      }
    : {
        msg_type: 'text',
        content: { text: title ? `${title}\n${content}` : content },
      };
  if (secret) {
    const { timestamp, sign } = signFeishuWebhook(secret, nowMs);
    payload.timestamp = timestamp;
    payload.sign = sign;
  }
  return payload;
}

/** 构造钉钉自定义机器人请求 URL 与请求体，提供加签密钥时自动追加 timestamp 与 sign 查询参数。 */
export function buildDingTalkRequest(
  webhookUrl: string,
  message: NotificationMessage,
  secret: string | null,
  nowMs: number = Date.now(),
): { url: string; payload: Record<string, unknown> } {
  const target = new URL(webhookUrl);
  if (secret) {
    const { timestamp, sign } = signDingTalkWebhook(secret, nowMs);
    target.searchParams.set('timestamp', timestamp);
    target.searchParams.set('sign', sign);
  }
  const title = message.title?.trim();
  const content = message.content.trim();
  const format: NotificationFormat = message.format ?? 'text';
  const payload: Record<string, unknown> = format === 'markdown'
    ? {
        msgtype: 'markdown',
        markdown: {
          title: title || 'Z Media Workflow 通知',
          text: title ? `### ${title}\n\n${content}` : content,
        },
      }
    : {
        msgtype: 'text',
        text: { content: title ? `${title}\n${content}` : content },
      };
  return { url: target.href, payload };
}

/** 校验飞书或钉钉 Webhook 返回的 JSON 业务码，提取简短可读失败原因。 */
export function parseWebhookResponse(channel: NotificationChannel, rawBody: string): { ok: true } | { ok: false; reason: string } {
  let payload: unknown;
  try {
    payload = JSON.parse(rawBody);
  } catch {
    return { ok: false, reason: '上游响应不是有效的 JSON' };
  }
  if (!isJsonObject(payload)) return { ok: false, reason: '上游响应格式不符合预期' };

  if (channel === SystemConfigServiceName.Feishu) {
    if (payload.code === 0 || payload.StatusCode === 0) return { ok: true };
    const msg = typeof payload.msg === 'string' && payload.msg.trim()
      ? payload.msg.trim()
      : typeof payload.StatusMessage === 'string' && payload.StatusMessage.trim()
        ? payload.StatusMessage.trim()
        : '';
    const code = payload.code ?? payload.StatusCode;
    return { ok: false, reason: msg ? `飞书返回错误（${String(code ?? '未知')}）：${msg}` : '飞书返回发送失败' };
  }

  if (payload.errcode === 0) return { ok: true };
  const errMsg = typeof payload.errmsg === 'string' && payload.errmsg.trim() ? payload.errmsg.trim() : '';
  return { ok: false, reason: errMsg ? `钉钉返回错误（${String(payload.errcode ?? '未知')}）：${errMsg}` : '钉钉返回发送失败' };
}
