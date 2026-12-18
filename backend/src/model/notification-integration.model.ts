export const notificationIntegrationName = 'integration.webhook';

/** 通知服务连接配置，API Key 仅供后端使用。 */
export type NotificationIntegration = {
  baseUrl: string | null;
  apiKey: string | null;
};

/** 编辑时省略 API Key 会保留已有凭据。 */
export type SaveNotificationIntegration = Omit<NotificationIntegration, 'apiKey'> & { apiKey?: string };
