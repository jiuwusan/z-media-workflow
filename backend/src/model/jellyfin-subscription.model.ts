/** system_configs 表中保存 Jellyfin 订阅全局连接与代理配置的键名。 */
export const jellyfinSubscriptionConfigName = 'jellyfin.subscription';

/** 客户端协议版本号（遵循 Z Media Workflow 统一响应结构）。 */
export const jellyfinSubscriptionSchemaVersion = 3;

/** 允许下发的分辨率上限枚举，与 z-jellyfin-player 的 PlaybackPolicy 对齐。 */
export const jellyfinSubscriptionResolutions = ['auto', 'screen', '360p', '480p', '720p', '1080p', '4k', '8k'] as const;
export type JellyfinSubscriptionResolution = typeof jellyfinSubscriptionResolutions[number];

/** 允许下发的总码率上限枚举（单位 bps，0 表示自动），与 z-jellyfin-player 对齐。 */
export const jellyfinSubscriptionBitrates = [
  0, 120_000_000, 80_000_000, 60_000_000, 40_000_000, 20_000_000, 15_000_000,
  10_000_000, 8_000_000, 6_000_000, 4_000_000, 3_000_000, 1_500_000, 720_000, 420_000,
] as const;
export type JellyfinSubscriptionBitrate = typeof jellyfinSubscriptionBitrates[number];

/** 订阅检查间隔与最低客户端版本边界。 */
export const defaultRefreshIntervalSeconds = 900;
export const minRefreshIntervalSeconds = 300;
export const maxRefreshIntervalSeconds = 86_400;
export const defaultMinClientVersionCode = 72;
export const directMinClientVersionCode = 72;

/** 单条订阅最多保留的设备反馈条数。 */
export const maxSubscriptionFeedbacks = 50;

/** 客户端设备反馈状态与错误码枚举。 */
export const jellyfinSubscriptionFeedbackStatuses = ['synced', 'applied', 'pending', 'error'] as const;
export type JellyfinSubscriptionFeedbackStatus = typeof jellyfinSubscriptionFeedbackStatuses[number];

export const jellyfinSubscriptionFeedbackErrors = [
  '', 'NETWORK', 'PROXY_AUTH', 'JELLYFIN_AUTH', 'UNSUPPORTED_CONFIG', 'REVOKED',
] as const;
export type JellyfinSubscriptionFeedbackError = typeof jellyfinSubscriptionFeedbackErrors[number];

export const jellyfinSubscriptionFeedbackPlatforms = ['android', 'ios'] as const;
export type JellyfinSubscriptionFeedbackPlatform = typeof jellyfinSubscriptionFeedbackPlatforms[number];

/** 全局唯一 HTTP 代理配置。 */
export interface JellyfinSubscriptionProxy {
  type: 'http';
  host: string;
  port: number;
  username: string;
  password: string;
}

/** 保存在 system_configs.jellyfin.subscription 中的全局连接与代理配置。 */
export interface JellyfinSubscriptionSettings {
  serverInstanceId: string;
  clientBaseUrl: string | null;
  proxy: JellyfinSubscriptionProxy | null;
}

/** 下发给 z-jellyfin-player 客户端的完整配置快照。 */
export interface JellyfinSubscriptionSnapshot {
  schemaVersion: typeof jellyfinSubscriptionSchemaVersion;
  serverInstanceId: string;
  subscriptionId: string;
  revision: number;
  minClientVersionCode: number;
  refreshIntervalSeconds: number;
  connection: {
    proxy: JellyfinSubscriptionProxy | null;
    jellyfin: {
      baseUrl: string;
      username: string;
      password: string;
    };
  };
  playback: {
    resolution: JellyfinSubscriptionResolution;
    totalBitrateBps: number;
  };
}

/** 保存在版本历史表中的脱敏摘要（不含任何明文密码），供管理后台直接展示。 */
export interface JellyfinSubscriptionVersionSummary {
  useProxy: boolean;
  proxyHost: string | null;
  proxyPort: number | null;
  jellyfinBaseUrl: string;
  jellyfinUsername: string;
  resolution: JellyfinSubscriptionResolution;
  totalBitrateBps: number;
  refreshIntervalSeconds: number;
  minClientVersionCode: number;
}
