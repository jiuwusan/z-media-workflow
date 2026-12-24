import { ApiCode, requestApi } from '../../../api-response';
import { withBasePath } from '../../../base-path';

export const resolutionOptions = [
  { value: 'auto', label: '自动' },
  { value: 'screen', label: '屏幕分辨率' },
  { value: '360p', label: '360p' },
  { value: '480p', label: '480p' },
  { value: '720p', label: '720p' },
  { value: '1080p', label: '1080p' },
  { value: '4k', label: '4K' },
  { value: '8k', label: '8K' },
] as const;

export type JellyfinSubscriptionResolution = (typeof resolutionOptions)[number]['value'];

export const bitrateOptions = [
  { value: 0, label: '自动' },
  { value: 120_000_000, label: '120 Mbps' },
  { value: 80_000_000, label: '80 Mbps' },
  { value: 60_000_000, label: '60 Mbps' },
  { value: 40_000_000, label: '40 Mbps' },
  { value: 20_000_000, label: '20 Mbps' },
  { value: 15_000_000, label: '15 Mbps' },
  { value: 10_000_000, label: '10 Mbps' },
  { value: 8_000_000, label: '8 Mbps' },
  { value: 6_000_000, label: '6 Mbps' },
  { value: 4_000_000, label: '4 Mbps' },
  { value: 3_000_000, label: '3 Mbps' },
  { value: 1_500_000, label: '1.5 Mbps' },
  { value: 720_000, label: '720 kbps' },
  { value: 420_000, label: '420 kbps' },
] as const;

export type JellyfinSubscriptionSettingsSummary = {
  jellyfinConfigured: boolean;
  globalJellyfinBaseUrl: string | null;
  clientBaseUrl: string | null;
  effectiveBaseUrl: string | null;
  proxy: { host: string; port: number; username: string; password: string; hasPassword: boolean } | null;
  proxyLinkedEnabledCount: number;
  enabledSubscriptionCount: number;
};

export type JellyfinLibrarySummary = {
  id: string;
  name: string;
  collectionType: string | null;
};

export type ManagedJellyfinUserItem = {
  id: string;
  jellyfinUserId: string;
  username: string;
  note: string | null;
  existsInJellyfin: boolean | null;
  isDisabled: boolean | null;
  enableAllFolders: boolean | null;
  enabledFolders: string[];
  linkedSubscriptionCount: number;
  createdAt: string;
  updatedAt: string;
};

export type ManagedUsersResponse = {
  jellyfinAvailable: boolean;
  libraries: JellyfinLibrarySummary[];
  items: ManagedJellyfinUserItem[];
};

export type UnmanagedJellyfinUserItem = {
  jellyfinUserId: string;
  username: string;
  isDisabled: boolean;
  enableAllFolders: boolean;
  enabledFolders: string[];
};

export type SubscriptionFeedbackItem = {
  id: string;
  deviceId: string;
  platform: 'android' | 'ios';
  versionCode: number;
  revision: number;
  status: 'synced' | 'applied' | 'pending' | 'error';
  errorCode: string;
  seenAt: string;
};

export type SubscriptionListItem = {
  id: string;
  label: string;
  userId: string;
  jellyfinUserId: string | null;
  jellyfinUsername: string | null;
  userNote: string | null;
  useProxy: boolean;
  resolution: JellyfinSubscriptionResolution;
  totalBitrateBps: number;
  refreshIntervalSeconds: number;
  minClientVersionCode: number;
  enabled: boolean;
  currentRevision: number;
  latestFeedback: SubscriptionFeedbackItem | null;
  feedbackCount: number;
  createdAt: string;
  updatedAt: string;
};

export type SubscriptionVersionSummary = {
  useProxy: boolean;
  proxyHost: string | null;
  proxyPort: number | null;
  jellyfinBaseUrl: string;
  jellyfinUsername: string;
  resolution: JellyfinSubscriptionResolution;
  totalBitrateBps: number;
  refreshIntervalSeconds: number;
  minClientVersionCode: number;
};

export type SubscriptionVersionItem = {
  id: string;
  revision: number;
  summary: SubscriptionVersionSummary;
  note: string;
  createdAt: string;
};

/** 走全站统一会话请求层，写请求自动携带防跨站头与 JSON 类型头。 */
export async function subscriptionRequest<T>(
  path: string,
  options?: { method?: 'POST' | 'PUT' | 'PATCH' | 'DELETE'; body?: unknown; signal?: AbortSignal },
): Promise<T | undefined> {
  const sendBody = Boolean(options?.method && (options.method !== 'DELETE' && options.body !== undefined));
  const result = await requestApi<T>('/api/jellyfin-subscription/' + path, {
    signal: options?.signal,
    cache: 'no-store',
    ...(options?.method
      ? {
          method: options.method,
          headers: {
            'X-Media-Workflow-Request': '1',
            ...(sendBody ? { 'Content-Type': 'application/json' } : {}),
          },
          ...(sendBody ? { body: JSON.stringify(options.body) } : {}),
        }
      : {}),
  });
  if (!result) return undefined;
  if (result.code !== ApiCode.Success) throw new Error(result.message);
  return result.data;
}

/** 格式化分辨率显示文案。 */
export function formatResolution(value: string): string {
  return resolutionOptions.find(item => item.value === value)?.label ?? value;
}

/** 格式化总码率显示文案。 */
export function formatBitrate(bps: number): string {
  const found = bitrateOptions.find(item => item.value === bps);
  if (found) return found.label;
  if (bps <= 0) return '自动';
  return bps >= 1_000_000 ? `${(bps / 1_000_000).toFixed(1)} Mbps` : `${Math.round(bps / 1000)} kbps`;
}

/** 格式化时间戳为本地 24 小时制字符串。 */
export function formatSubscriptionTime(value?: string | null): string {
  return value ? new Date(value).toLocaleString('zh-CN', { hour12: false }) : '-';
}

/** 根据当前浏览器访问源拼出完整的客户端订阅链接。 */
export function resolveFullSubscriptionLink(relativeLink: string): string {
  const prefixed = withBasePath(relativeLink);
  if (typeof window === 'undefined') return prefixed;
  return new URL(prefixed, window.location.origin).href;
}

/** 判断当前后台是否通过非 HTTPS 协议访问，用于复制链接时提醒公网风险。 */
export function isHttpAccess(): boolean {
  return typeof window !== 'undefined' && window.location.protocol === 'http:';
}

/** 复制文本到剪贴板，在局域网 HTTP 环境下自动回退至临时文本域复制。 */
export async function copyTextToClipboard(text: string): Promise<boolean> {
  if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      // 非安全上下文可能拒绝 Clipboard API，继续尝试兼容复制方式。
    }
  }
  if (typeof document === 'undefined') return false;
  const textarea = document.createElement('textarea');
  textarea.value = text;
  textarea.setAttribute('readonly', 'true');
  textarea.style.position = 'fixed';
  textarea.style.opacity = '0';
  document.body.appendChild(textarea);
  textarea.select();
  try {
    return document.execCommand('copy');
  } catch {
    return false;
  } finally {
    document.body.removeChild(textarea);
  }
}

/** 保留后端业务提示，将网络异常转换为用户可读消息。 */
export function failureText(error: unknown): string {
  return error instanceof Error && !(error instanceof TypeError)
    && error.message !== 'API transport failed' && error.message !== 'Invalid API response'
    ? error.message
    : '暂时无法访问 Jellyfin 订阅服务，请稍后重试';
}
