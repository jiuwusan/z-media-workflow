import { Column, CreateDateColumn, Entity, Index, JoinColumn, ManyToOne, PrimaryGeneratedColumn } from 'typeorm';
import type { JellyfinSubscriptionVersionSummary } from './jellyfin-subscription.model';
import { JellyfinSubscription } from './jellyfin-subscription.entity';

/** 保存每条订阅历次自动发布或回滚生成的不可变版本快照与脱敏摘要。 */
@Entity('jellyfin_subscription_versions')
@Index('UX_jellyfin_sub_ver', ['subscriptionId', 'revision'], { unique: true })
export class JellyfinSubscriptionVersion {
  /** 版本记录 UUID 主键。 */
  @PrimaryGeneratedColumn('uuid')
  id!: string;

  /** 所属订阅的 32 位标识，删除订阅时级联清理。 */
  @Column({ name: 'subscription_id', type: 'char', length: 32 })
  subscriptionId!: string;

  /** 所属订阅实体。 */
  @ManyToOne(() => JellyfinSubscription, { nullable: false, onDelete: 'CASCADE' })
  @JoinColumn({ name: 'subscription_id', foreignKeyConstraintName: 'FK_jellyfin_sub_ver_sub' })
  subscription?: JellyfinSubscription;

  /** 在所属订阅内从 1 单调递增的版本号。 */
  @Column({ type: 'int', unsigned: true })
  revision!: number;

  /** 完整下发配置快照 JSON 字符串（含连接凭据），仅客户端鉴权通过后下发或回滚复用。 */
  @Column({ name: 'snapshot_json', type: 'longtext' })
  snapshotJson!: string;

  /** 脱敏摘要对象（不含密码），供管理后台直接渲染版本列表与差异。 */
  @Column({ name: 'summary_json', type: 'simple-json' })
  summaryJson!: JellyfinSubscriptionVersionSummary;

  /** 本次发布、同步或回滚的简短说明。 */
  @Column({ type: 'varchar', length: 255, default: '' })
  note!: string;

  /** 版本发布时间。 */
  @CreateDateColumn({ name: 'created_at', type: 'datetime', precision: 3 })
  createdAt!: Date;
}
