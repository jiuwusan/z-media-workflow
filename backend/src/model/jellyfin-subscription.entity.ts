import { Column, CreateDateColumn, Entity, Index, JoinColumn, ManyToOne, PrimaryColumn, UpdateDateColumn } from 'typeorm';
import type { JellyfinSubscriptionResolution } from './jellyfin-subscription.model';
import { JellyfinUser } from './jellyfin-user.entity';

/** 保存面向 z-jellyfin-player 客户端的个人订阅配置、当前版本号与访问令牌。 */
@Entity('jellyfin_subscriptions')
@Index('UX_jellyfin_sub_token', ['token'], { unique: true })
@Index('IX_jellyfin_sub_user', ['userId'])
export class JellyfinSubscription {
  /** 32 位小写十六进制内部订阅标识，用于版本序列与客户端识别来源。 */
  @PrimaryColumn({ type: 'char', length: 32 })
  id!: string;

  /** 订阅显示名称（如使用者或设备名称）。 */
  @Column({ type: 'varchar', length: 120 })
  label!: string;

  /** 关联的本地托管用户 UUID，删除用户时若仍有引用则由外键拒绝。 */
  @Column({ name: 'user_id', type: 'uuid' })
  userId!: string;

  /** 关联的托管用户实体。 */
  @ManyToOne(() => JellyfinUser, { nullable: false, onDelete: 'RESTRICT' })
  @JoinColumn({ name: 'user_id', foreignKeyConstraintName: 'FK_jellyfin_sub_user' })
  user?: JellyfinUser;

  /** 是否启用全局唯一 HTTP 代理；false 表示直连模式。 */
  @Column({ name: 'use_proxy', type: 'boolean', default: false })
  useProxy!: boolean;

  /** 下发的分辨率上限策略。 */
  @Column({ type: 'varchar', length: 16, default: '1080p' })
  resolution!: JellyfinSubscriptionResolution;

  /** 下发的总码率上限（单位 bps，0 表示自动）。 */
  @Column({ name: 'total_bitrate_bps', type: 'int', unsigned: true, default: 4_000_000 })
  totalBitrateBps!: number;

  /** 客户端轮询检查间隔（秒，300–86400）。 */
  @Column({ name: 'refresh_interval_seconds', type: 'int', unsigned: true, default: 900 })
  refreshIntervalSeconds!: number;

  /** 最低兼容客户端构建号，直连模式自动不低于 72。 */
  @Column({ name: 'min_client_version_code', type: 'int', unsigned: true, default: 72 })
  minClientVersionCode!: number;

  /** 订阅启停状态；停用后客户端拉取返回业务码 2410。 */
  @Column({ type: 'boolean', default: true })
  enabled!: boolean;

  /** 当前已发布版本号，单调递增。 */
  @Column({ name: 'current_revision', type: 'int', unsigned: true, default: 1 })
  currentRevision!: number;

  /** 订阅访问令牌（明文存储，ascii_bin 大小写敏感唯一索引），仅按需复制链接时返回，列表接口不暴露。 */
  @Column({ type: 'varchar', length: 128 })
  token!: string;

  /** 订阅创建时间。 */
  @CreateDateColumn({ name: 'created_at', type: 'datetime', precision: 3 })
  createdAt!: Date;

  /** 订阅最近更新时间。 */
  @UpdateDateColumn({ name: 'updated_at', type: 'datetime', precision: 3 })
  updatedAt!: Date;
}
