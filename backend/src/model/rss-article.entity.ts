import { Column, CreateDateColumn, Entity, Index, JoinColumn, ManyToOne, PrimaryGeneratedColumn } from 'typeorm';
import { RssFeed } from './rss-feed.entity';

/** 系统本地持久化的 RSS 订阅文章缓存，支持同 GUID 原地刷新动态签名种子链接并保留已读状态。 */
@Entity('rss_articles')
@Index('UQ_rss_articles_feed_guid', ['feedId', 'articleGuid'], { unique: true })
@Index('IX_rss_articles_feed_published', ['feedId', 'publishedAt', 'createdAt'])
@Index('IX_rss_articles_feed_canonical', ['feedId', 'canonicalTorrentUrl'])
export class RssArticleEntity {
  /** 文章缓存记录的 UUID 主键。 */
  @PrimaryGeneratedColumn('uuid')
  id!: string;

  /** 所属订阅源的 UUID，删除订阅源时级联删除缓存文章。 */
  @Column({ name: 'feed_id', type: 'uuid' })
  feedId!: string;

  /** 关联所属订阅源实体。 */
  @ManyToOne(() => RssFeed, { nullable: false, onDelete: 'CASCADE' })
  @JoinColumn({ name: 'feed_id', foreignKeyConstraintName: 'FK_rss_articles_feed' })
  feed?: RssFeed;

  /** 订阅源内的文章唯一业务标识（优先取 <guid>，对外映射为 RssArticle.id）。 */
  @Column({ name: 'article_guid', type: 'varchar', length: 512 })
  articleGuid!: string;

  /** 解码后的原始文章/种子标题。 */
  @Column({ type: 'text' })
  title!: string;

  /** 文章详情页链接。 */
  @Column({ type: 'text', nullable: true })
  link!: string | null;

  /** 最新拉取到的种子 HTTP(S) 下载地址或 magnet 链接；同 GUID 重拉时原地覆盖更新。 */
  @Column({ name: 'torrent_url', type: 'text', nullable: true })
  torrentUrl!: string | null;

  /** 剥离动态时间戳 t 与签名 sign 后的稳定规范键，供出队/追更/重试快速反查最新种子链接。 */
  @Column({ name: 'canonical_torrent_url', type: 'varchar', length: 512, nullable: true })
  canonicalTorrentUrl!: string | null;

  /** 上游 XML 的分类文本，供成人(AV)等资源类型前置识别。 */
  @Column({ type: 'varchar', length: 255, nullable: true })
  category!: string | null;

  /** 上游 XML 的作者字段。 */
  @Column({ type: 'varchar', length: 255, nullable: true })
  author!: string | null;

  /** 上游 XML 的评论链接或文本。 */
  @Column({ type: 'text', nullable: true })
  comments!: string | null;

  /** 文章原始 HTML 描述内容，供正文抽屉消毒预览及媒体识别简介/海报兜底提取。 */
  @Column({ type: 'mediumtext', nullable: true })
  description!: string | null;

  /** 解析后的标准发布时间；无法解析或缺失时为空。 */
  @Column({ name: 'published_at', type: 'datetime', precision: 3, nullable: true })
  publishedAt!: Date | null;

  /** 上游原始发布时间字符串。 */
  @Column({ name: 'raw_date', type: 'varchar', length: 128, nullable: true })
  rawDate!: string | null;

  /** 管理员标记的已读状态，重拉覆盖元数据时保留原值。 */
  @Column({ name: 'is_read', type: 'boolean', default: false })
  isRead!: boolean;

  /** 最近一次在上游 XML 中命中的拉取时间。 */
  @Column({ name: 'fetched_at', type: 'datetime', precision: 3 })
  fetchedAt!: Date;

  /** 文章首次写入本地缓存的时间。 */
  @CreateDateColumn({ name: 'created_at', type: 'datetime', precision: 3 })
  createdAt!: Date;
}
