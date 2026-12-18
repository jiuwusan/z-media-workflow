export const serviceNames = {
  jellyfin: 'Jellyfin',
  qbittorrent: 'qBittorrent',
  deepseek: 'DeepSeek',
  webhook: '通知服务',
} as const;

export type ServiceName = keyof typeof serviceNames;
export type StandardServiceName = Exclude<ServiceName, 'webhook'>;

export type StandardServiceConfig = {
  service: StandardServiceName;
  baseUrl: string | null;
  hasApiKey: boolean;
  apiKey: string | null;
  defaultModel?: string | null;
};

export type NotificationServiceConfig = {
  service: 'webhook';
  baseUrl: string | null;
  hasApiKey: boolean;
};

export type ServiceConfig = StandardServiceConfig | NotificationServiceConfig;

export type CheckResult = {
  state: 'unconfigured' | 'available' | 'unavailable';
  checkedAt: string | null;
  reason?: string;
  models?: string[];
};
