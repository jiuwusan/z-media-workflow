import { Column, Entity, Index, PrimaryGeneratedColumn } from 'typeorm';

/** 工具箱账号支持的角色及其数据库存储值。 */
export enum UserRole {
  /** 可访问用户管理后台的管理员。 */
  Admin = 'admin',
  /** 可登录并使用工具箱的普通用户。 */
  User = 'user',
}

/** 保存工具箱账号的登录凭据、角色和可用状态。 */
@Entity('users')
@Index('UQ_users_username', ['username'], { unique: true })
export class User {
  /** 自增主键，用于标识账号。 */
  @PrimaryGeneratedColumn({ type: 'int', unsigned: true })
  id!: number;

  /** 唯一登录名，软删除后仍保留占用。 */
  @Column({ type: 'varchar', length: 64 })
  username!: string;

  /** 由密码和随机盐派生的 scrypt 哈希，默认查询时省略。 */
  @Column({ name: 'password_hash', type: 'char', length: 64, select: false })
  passwordHash!: string;

  /** 每个账号独立生成的随机盐，验证密码时与哈希一起显式读取。 */
  @Column({ name: 'password_salt', type: 'char', length: 32, select: false })
  passwordSalt!: string;

  /** 账号的管理员或普通用户角色，用于权限判断。 */
  @Column({ type: 'enum', enum: UserRole })
  role!: UserRole;

  /** 禁用标记。新建默认为 false，设为 true 后暂停账号使用。 */
  @Column({ name: 'is_disabled', type: 'boolean', default: false })
  isDisabled!: boolean;

  /** 软删除标记。新建默认为 false，设为 true 后仍保留账号记录。 */
  @Column({ name: 'is_deleted', type: 'boolean', default: false })
  isDeleted!: boolean;

  /** 会话版本，每次禁用或删除时递增，用于撤销该账号此前的所有会话。 */
  @Column({ name: 'session_version', type: 'int', unsigned: true, default: 0, select: false })
  sessionVersion!: number;
}
