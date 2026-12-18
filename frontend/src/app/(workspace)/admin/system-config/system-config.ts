export const serviceNames = {
  jellyfin: 'Jellyfin',
  qbittorrent: 'qBittorrent',
  deepseek: 'DeepSeek',
  feishu: '飞书',
  dingtalk: '钉钉',
} as const;

export type ServiceName = keyof typeof serviceNames;
export type WebhookServiceName = 'feishu' | 'dingtalk';
export type StandardServiceName = Exclude<ServiceName, WebhookServiceName>;

/** 判断指定配置项是否为消息通知 Webhook 渠道。 */
export function isWebhookService(service: ServiceName): service is WebhookServiceName {
  return service === 'feishu' || service === 'dingtalk';
}

/** 将联合配置对象收窄为 Webhook 渠道配置。 */
export function isWebhookConfig(config: ServiceConfig): config is WebhookServiceConfig {
  return isWebhookService(config.service);
}

export type StandardServiceConfig = {
  service: StandardServiceName;
  baseUrl: string | null;
  hasApiKey: boolean;
  apiKey: string | null;
  defaultModel?: string | null;
};

export type WebhookServiceConfig = {
  service: WebhookServiceName;
  webhookUrl: string | null;
  hasSecret: boolean;
  secret: string | null;
};

export type ServiceConfig = StandardServiceConfig | WebhookServiceConfig;

export type CheckResult = {
  state: 'unconfigured' | 'available' | 'unavailable';
  checkedAt: string | null;
  reason?: string;
  models?: string[];
};

export type WebhookTestResult = {
  channel: WebhookServiceName;
  ok: boolean;
  sentAt: string;
  reason?: string;
};
