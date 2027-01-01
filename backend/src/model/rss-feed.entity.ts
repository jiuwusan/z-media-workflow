import { Column, CreateDateColumn, Entity, Index, PrimaryGeneratedColumn, UpdateDateColumn } from 'typeorm';
import { defaultRssMaxArticles } from './rss.model';

/** 系统自建管理的 RSS 订阅源配置及最近同步状态。 */
@Entity('rss_feeds')
@Index('UQ_rss_feeds_name', ['name'], { unique: true })
export class RssFeed {
  /** 订阅源的稳定 UUID 主键，对外同时映射为 uid 供下载规则绑定。 */
  @PrimaryGeneratedColumn('uuid')
  id!: string;

  /** 管理员可读的唯一订阅名称（不含控制字符与英文逗号），同时用作 qBittorrent 种子归属标签。 */
  @Column({ type: 'varchar', length: 128 })
  name!: string;

  /** 上游 HTTP/HTTPS RSS 2.0 或 Atom 订阅源完整链接。 */
  @Column({ type: 'text' })
  url!: string;

  /** 最近一次从上游 XML 频道 <title> 提取的原始站点标题。 */
  @Column({ name: 'site_title', type: 'varchar', length: 255, nullable: true })
  siteTitle!: string | null;

  /** 是否参与定时自动同步与规则扫描；停用后保留历史缓存文章。 */
  @Column({ type: 'boolean', default: true })
  enabled!: boolean;

  /** 该订阅源本地滚动保留的最大缓存文章数量（10-1000，默认 100）。 */
  @Column({ name: 'max_articles', type: 'int', unsigned: true, default: defaultRssMaxArticles })
  maxArticles!: number;

  /** 上游 XML 中的 lastBuildDate 或频道级 pubDate 原始文本。 */
  @Column({ name: 'last_build_date', type: 'varchar', length: 128, nullable: true })
  lastBuildDate!: string | null;

  /** 最近一次成功拉取并落库的时间，供 60 秒冷却保护与前端状态展示。 */
  @Column({ name: 'last_synced_at', type: 'datetime', precision: 3, nullable: true })
  lastSyncedAt!: Date | null;

  /** 最近一次发起上游同步请求的时间。 */
  @Column({ name: 'last_attempt_at', type: 'datetime', precision: 3, nullable: true })
  lastAttemptAt!: Date | null;

  /** 最近一次同步失败的脱敏原因；下次同步成功后清空为 null。 */
  @Column({ name: 'last_error', type: 'varchar', length: 255, nullable: true })
  lastError!: string | null;

  /** 订阅源首次创建时间。 */
  @CreateDateColumn({ name: 'created_at', type: 'datetime', precision: 3 })
  createdAt!: Date;

  /** 订阅源最后修改时间。 */
  @UpdateDateColumn({ name: 'updated_at', type: 'datetime', precision: 3 })
  updatedAt!: Date;
}
