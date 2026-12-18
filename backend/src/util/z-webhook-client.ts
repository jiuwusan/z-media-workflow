import { isJsonObject } from './rss-items';
import type { NotificationChannel, NotificationMessage } from './message-notification';

type Delivery = { channel: string; type: NotificationChannel; ok: boolean; reason?: string };
type NotifyResult = { attempted: number; succeeded: number; results: Delivery[]; reason?: string };

/** 限制响应大小，避免异常上游返回无界数据。 */
async function responseJson(response: Response): Promise<unknown> {
  if (!response.body) return null;
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let bytes = 0;
  let text = '';
  for (;;) {
    const { value, done } = await reader.read();
    if (done) return JSON.parse(text + decoder.decode()) as unknown;
    bytes += value.byteLength;
    if (bytes > 128 * 1024) {
      void reader.cancel().catch(() => undefined);
      return null;
    }
    text += decoder.decode(value, { stream: true });
  }
}

/** 调用已配置的 z-webhook 通用接口，路由完全由 Key 决定。 */
export async function notifyViaZWebhook(baseUrl: string, apiKey: string, message: NotificationMessage): Promise<NotifyResult> {
  const failure = (reason: string): NotifyResult => ({ attempted: 0, succeeded: 0, results: [], reason });
  const signal = AbortSignal.timeout(60_000);
  try {
    const response = await fetch(baseUrl + '/api/v1/notify', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + apiKey, 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: message.title, content: message.content, format: message.format }),
      redirect: 'error',
      signal,
    });
    if (!response.ok) {
      void response.body?.cancel().catch(() => undefined);
      return failure(`通知服务返回 HTTP ${response.status}`);
    }
    const payload = await responseJson(response);
    if (!isJsonObject(payload)) return failure('通知服务响应无效');
    if (payload.code === 1401) return failure('通知服务 API Key 无效或接入项目已停用');
    if (payload.code === 1429) return failure('通知服务已达到发送限流');
    if (payload.code !== 200 || !isJsonObject(payload.data) || !Array.isArray(payload.data.results)) {
      return failure('通知服务拒绝请求或返回无效结果');
    }
    const results: Delivery[] = [];
    for (const row of payload.data.results) {
      if (!isJsonObject(row) || typeof row.channel !== 'string' || typeof row.ok !== 'boolean'
        || (row.type !== 'feishu' && row.type !== 'dingtalk')) {
        return failure('通知服务返回无效的投递结果');
      }
      // 只展示上游数字业务码，避免原始错误附带凭据或地址。
      const code = typeof row.reason === 'string' ? /业务码 (-?\d{1,10})/.exec(row.reason)?.[1] : undefined;
      results.push({
        channel: row.channel.replaceAll(apiKey, '••••').slice(0, 100), type: row.type, ok: row.ok,
        ...(!row.ok ? { reason: code ? `投递失败（业务码 ${code}）` : '投递失败，请在 z-webhook 查看详情' } : {}),
      });
    }
    const succeeded = results.filter(result => result.ok).length;
    if (payload.data.attempted !== results.length || payload.data.succeeded !== succeeded) return failure('通知服务返回不一致的投递结果');
    return { attempted: results.length, succeeded, results };
  } catch {
    return failure(signal.aborted ? '等待通知服务结果超时' : '无法访问通知服务或读取响应');
  }
}
