import { Column, Entity, Index, JoinColumn, ManyToOne, PrimaryGeneratedColumn } from 'typeorm';
import type {
  JellyfinSubscriptionFeedbackError,
  JellyfinSubscriptionFeedbackPlatform,
  JellyfinSubscriptionFeedbackStatus,
} from './jellyfin-subscription.model';
import { JellyfinSubscription } from './jellyfin-subscription.entity';

/** 保存客户端上报的订阅应用反馈，每条订阅按时间裁剪仅保留最近 50 条。 */
@Entity('jellyfin_subscription_feedbacks')
@Index('UX_jellyfin_sub_fb_dev', ['subscriptionId', 'deviceId'], { unique: true })
@Index('IX_jellyfin_sub_fb_seen', ['subscriptionId', 'seenAt'])
export class JellyfinSubscriptionFeedback {
  /** 反馈记录 UUID 主键。 */
  @PrimaryGeneratedColumn('uuid')
  id!: string;

  /** 所属订阅的 32 位标识，删除订阅时级联清理。 */
  @Column({ name: 'subscription_id', type: 'char', length: 32 })
  subscriptionId!: string;

  /** 所属订阅实体。 */
  @ManyToOne(() => JellyfinSubscription, { nullable: false, onDelete: 'CASCADE' })
  @JoinColumn({ name: 'subscription_id', foreignKeyConstraintName: 'FK_jellyfin_sub_fb_sub' })
  subscription?: JellyfinSubscription;

  /** 客户端上报的设备唯一标识（明文存储，用于单订阅内按设备去重）。 */
  @Column({ name: 'device_id', type: 'varchar', length: 128 })
  deviceId!: string;

  /** 客户端平台标识（android / ios）。 */
  @Column({ type: 'varchar', length: 16 })
  platform!: JellyfinSubscriptionFeedbackPlatform;

  /** 上报时的客户端构建号。 */
  @Column({ name: 'version_code', type: 'int', unsigned: true })
  versionCode!: number;

  /** 客户端已同步或应用的配置版本号。 */
  @Column({ type: 'int', unsigned: true })
  revision!: number;

  /** 应用状态（synced / applied / pending / error）。 */
  @Column({ type: 'varchar', length: 16 })
  status!: JellyfinSubscriptionFeedbackStatus;

  /** 脱敏错误码，成功时为空字符串。 */
  @Column({ name: 'error_code', type: 'varchar', length: 32, default: '' })
  errorCode!: JellyfinSubscriptionFeedbackError;

  /** 最近一次收到该设备反馈的时间。 */
  @Column({ name: 'seen_at', type: 'datetime', precision: 3 })
  seenAt!: Date;
}
