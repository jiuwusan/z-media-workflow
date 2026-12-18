import { Column, Entity, PrimaryColumn } from 'typeorm';

/** 系统配置模块支持的外部服务与消息通知渠道。 */
export enum SystemConfigServiceName {
  Jellyfin = 'jellyfin',
  QBittorrent = 'qbittorrent',
  DeepSeek = 'deepseek',
  Feishu = 'feishu',
  DingTalk = 'dingtalk',
}

/** 支持消息通知聚合发送的 Webhook 渠道。 */
export type NotificationChannel = SystemConfigServiceName.Feishu | SystemConfigServiceName.DingTalk;

/** 支持只读健康探测的基础外部服务。 */
export type ProbeableServiceName = Exclude<SystemConfigServiceName, NotificationChannel>;

/** 判断目标服务是否为消息通知 Webhook 渠道。 */
export function isNotificationChannel(service: SystemConfigServiceName): service is NotificationChannel {
  return service === SystemConfigServiceName.Feishu || service === SystemConfigServiceName.DingTalk;
}

/** 按名称保存系统级配置，各模块负责校验各自的 JSON 数据。 */
@Entity('system_configs')
export class SystemConfig {
  /** 带模块前缀的配置名称，也是配置主键。 */
  @PrimaryColumn({ type: 'varchar', length: 120 })
  name!: string;

  /** 模块配置的 JSON 值，可能包含仅供后端使用的 API Key。 */
  @Column({ type: 'simple-json' })
  value!: unknown;
}
