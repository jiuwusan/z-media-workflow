import { SystemConfigServiceName } from '../model/system-config.entity';
import type { ProbeableServiceName } from '../model/system-config.entity';
import { jellyfinAuthHeader } from './jellyfin-auth';

const probeTimeoutMs = 5000;
const maxResponseBytes = 1024 * 1024;
const probePaths = {
  [SystemConfigServiceName.Jellyfin]: '/System/Info',
  [SystemConfigServiceName.QBittorrent]: '/api/v2/app/version',
  [SystemConfigServiceName.DeepSeek]: '/models',
} as const;

export type ServiceProbeResult =
  | { state: 'available'; version: string }
  | { state: 'available'; models: string[] }
  | { state: 'unavailable'; reason: string };

/** 对保存的服务地址发起固定的只读请求，不携带密钥跟随重定向。 */
export async function probeConfiguredService(
  service: ProbeableServiceName,
  baseUrl: string,
  apiKey: string,
): Promise<ServiceProbeResult> {
  const signal = AbortSignal.timeout(probeTimeoutMs);
  try {
    const authorization = service === SystemConfigServiceName.Jellyfin
      ? jellyfinAuthHeader(apiKey)
      : `Bearer ${apiKey}`;
    const response = await fetch(baseUrl + probePaths[service], {
      method: 'GET',
      headers: { Authorization: authorization },
      redirect: 'manual',
      signal,
    });
    if (!response.ok) {
      await response.body?.cancel();
      if (response.status === 401 || response.status === 403) {
        return { state: 'unavailable', reason: '鉴权失败，请检查 API Key' };
      }
      if (response.status >= 300 && response.status < 400) {
        return { state: 'unavailable', reason: '服务返回重定向，请检查服务地址及路径前缀' };
      }
      return { state: 'unavailable', reason: `服务返回 HTTP ${response.status}` };
    }

    const body = await readProbeBody(response);
    const info = body === null ? null : parseProbeBody(service, body);
    return info ?? { state: 'unavailable', reason: '服务响应不符合预期' };
  } catch {
    return { state: 'unavailable', reason: signal.aborted ? '连接超时' : '无法连接服务，请检查地址和网络' };
  }
}

/** 限制探测响应大小，避免异常服务返回过大的响应。 */
async function readProbeBody(response: Response): Promise<string | null> {
  const reader = response.body?.getReader();
  if (!reader) return null;
  const chunks: Buffer[] = [];
  let length = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return Buffer.concat(chunks, length).toString('utf8');
      length += value.byteLength;
      if (length > maxResponseBytes) {
        await reader.cancel();
        return null;
      }
      chunks.push(Buffer.from(value));
    }
  } finally {
    reader.releaseLock();
  }
}

/** 校验返回内容，仅提取版本或模型 ID。 */
function parseProbeBody(service: ProbeableServiceName, body: string): ServiceProbeResult | null {
  if (service === SystemConfigServiceName.QBittorrent) {
    const version = body.trim();
    return /^v?\d+\.\d+\.\d+[a-z\d.+-]{0,32}$/i.test(version) ? { state: 'available', version } : null;
  }

  let payload: unknown;
  try {
    payload = JSON.parse(body);
  } catch {
    return null;
  }
  if (!payload || typeof payload !== 'object') return null;
  if (service === SystemConfigServiceName.Jellyfin) {
    const version = 'Version' in payload ? payload.Version : undefined;
    return typeof version === 'string' && /^\d+\.\d+\.\d+[a-z\d.+-]{0,32}$/i.test(version)
      ? { state: 'available', version } : null;
  }
  if (!('data' in payload) || !Array.isArray(payload.data)) return null;
  const models: string[] = [];
  for (const item of payload.data) {
    if (!item || typeof item.id !== 'string' || !item.id.trim() || item.id.length > 255) return null;
    models.push(item.id);
  }
  return { state: 'available', models: [...new Set(models)] };
}
