import { Column, CreateDateColumn, Entity, Index, PrimaryGeneratedColumn, UpdateDateColumn } from 'typeorm';

/** 保存纳入本系统托管的 Jellyfin 普通用户凭据，作为订阅下发的唯一用户候选源。 */
@Entity('jellyfin_users')
@Index('UX_jellyfin_users_jf_id', ['jellyfinUserId'], { unique: true })
export class JellyfinUser {
  /** 本系统内的托管用户 UUID 主键。 */
  @PrimaryGeneratedColumn('uuid')
  id!: string;

  /** 对应的 Jellyfin 用户标识（32 位紧凑或标准 ID）。 */
  @Column({ name: 'jellyfin_user_id', type: 'varchar', length: 64 })
  jellyfinUserId!: string;

  /** Jellyfin 登录用户名，用于订阅配置下发与后台展示。 */
  @Column({ name: 'jellyfin_username', type: 'varchar', length: 256 })
  jellyfinUsername!: string;

  /** Jellyfin 登录密码，供订阅快照组装下发，管理列表接口不返回。 */
  @Column({ name: 'jellyfin_password', type: 'varchar', length: 1024 })
  jellyfinPassword!: string;

  /** 管理员维护的可选备注信息（如家庭成员称呼）。 */
  @Column({ type: 'varchar', length: 255, nullable: true })
  note!: string | null;

  /** 托管记录创建时间。 */
  @CreateDateColumn({ name: 'created_at', type: 'datetime', precision: 3 })
  createdAt!: Date;

  /** 托管记录最近更新时间。 */
  @UpdateDateColumn({ name: 'updated_at', type: 'datetime', precision: 3 })
  updatedAt!: Date;
}
