import { Column, Entity, Index, JoinColumn, ManyToOne, PrimaryGeneratedColumn } from 'typeorm';
import { RssMedia } from './rss-media.entity';

export type RssDownloadType = 'episode' | 'season' | 'movie' | 'av';
export type RssDownloadStatus = 'candidate' | 'pending' | 'submitting' | 'added' | 'downloading' | 'completed' | 'failed' | 'skipped' | 'needs_review';

/** 保存种子命中、选集和队列状态，关联媒体取得作品和剧季信息。 */
@Entity('rss_downloads')
@Index('IX_rss_downloads_media_id_type', ['mediaId', 'type'])
// 种子地址使用 MariaDB 前缀索引，由显式迁移管理。
@Index('IX_rss_downloads_torrent_url', { synchronize: false })
@Index('IX_rss_downloads_status_created_at', ['status', 'createdAt', 'id'])
@Index('IX_rss_downloads_torrent_hash', ['torrentHash'])
export class RssMediaRecord {
  /** 下载记录的 UUID 主键，也是临时标签的后缀。 */
  @PrimaryGeneratedColumn('uuid')
  id!: string;

  /** 所属媒体的 UUID。 */
  @Column({ name: 'media_id', type: 'uuid' })
  mediaId!: string;

  /** 按需读取关联作品和剧季。 */
  @ManyToOne(() => RssMedia, { nullable: false, onDelete: 'RESTRICT' })
  @JoinColumn({ name: 'media_id', foreignKeyConstraintName: 'FK_rss_downloads_media' })
  media?: RssMedia;

  /** 当前下载记录是剧集分集、剧集全集、电影或成人(AV)。 */
  @Column({ type: 'enum', enum: ['episode', 'season', 'movie', 'av'] })
  type!: RssDownloadType;

  /** 以半角逗号分隔的规范集号。 */
  @Column({ type: 'text' })
  episodes!: string;

  /** 原始 RSS 文章标题或手动导入的内容名称，历史记录可为空。 */
  @Column({ type: 'text', nullable: true })
  title!: string | null;

  /** 触发此记录的订阅名称。 */
  @Column({ name: 'rss_name', type: 'varchar', length: 255, nullable: true })
  rssName!: string | null;

  /** RSS 文章详情链接。 */
  @Column({ name: 'rss_link', type: 'text', nullable: true })
  rssLink!: string | null;

  /** 原始种子地址，仅供后续提交到 qBittorrent。 */
  @Column({ name: 'torrent_url', type: 'text', nullable: true })
  torrentURL!: string | null;

  /** 记录来自 RSS 规则匹配或手动导入。 */
  @Column({ type: 'enum', enum: ['rss', 'manual'], default: 'rss' })
  source!: 'rss' | 'manual';

  /** 保存已确认的添加和下载状态。 */
  @Column({ type: 'varchar', length: 16, default: 'pending' })
  status!: RssDownloadStatus;

  /** 保存异常或终态说明，等待提示由 Redis 处理。 */
  @Column({ type: 'varchar', length: 255, nullable: true })
  message!: string | null;

  /** qBittorrent 的任务标识。 */
  @Column({ name: 'torrent_hash', type: 'varchar', length: 64, nullable: true })
  torrentHash!: string | null;

  /** 已核对的文件索引。 */
  @Column({ name: 'torrent_files', type: 'json', nullable: true })
  torrentFiles!: number[] | null;

  /** 记录入库时间，历史值保留原入队相对顺序。 */
  @Column({ name: 'created_at', type: 'datetime', precision: 3, default: () => 'CURRENT_TIMESTAMP(3)' })
  createdAt!: Date;

  /** 入队当时的规则命中理由。 */
  @Column({ type: 'text' })
  reason!: string;

}
