import { Column, Entity, Index, PrimaryGeneratedColumn } from 'typeorm';

/** 媒体剧季的生命周期状态：正常、永久保留、已到期删除、已屏蔽。 */
export type RssMediaStatus = 'active' | 'keep_forever' | 'cleaned' | 'blocked';

/** 保存 RSS 下载所识别的作品和剧季，供多条种子记录关联。 */
@Entity('rss_media')
@Index('IX_rss_media_season_year', ['seasonNumber', 'releaseYear'])
@Index('IX_rss_media_name_season_year', ['name', 'seasonNumber', 'releaseYear'])
@Index('IX_rss_media_name_zh_season_year', ['nameZh', 'seasonNumber', 'releaseYear'])
@Index('IX_rss_media_status_ended', ['status', 'isEnded', 'endedAt'])
export class RssMedia {
  /** 媒体的 UUID 标识，每个作品的每一季独立关联下载记录。 */
  @PrimaryGeneratedColumn('uuid')
  id!: string;

  /** 英文作品名，未明确时留空。 */
  @Column({ type: 'varchar', length: 255, nullable: true })
  name!: string | null;

  /** 中文作品名，未明确时留空，页面优先展示。 */
  @Column({ name: 'name_zh', type: 'varchar', length: 255, nullable: true })
  nameZh!: string | null;

  /** 发行年份，帮助区分同名作品。 */
  @Column({ name: 'release_year', type: 'smallint', unsigned: true, nullable: true })
  releaseYear!: number | null;

  /** 规范两位季号，多季合集以半角逗号升序分隔（如 01、01,02）。 */
  @Column({ name: 'season_number', type: 'varchar', length: 128 })
  seasonNumber!: string;

  /** 是否仍有关联的全集下载记录，包含待添加或失败的记录。 */
  @Column({ name: 'is_ended', type: 'boolean', default: false })
  isEnded!: boolean;

  /** 媒体创建时间，历史记录由关联下载记录补全。 */
  @Column({ name: 'created_at', type: 'datetime', precision: 3, nullable: true })
  createdAt!: Date | null;

  /** 当前最早全集下载记录的创建时间，没有全集时为空。 */
  @Column({ name: 'ended_at', type: 'datetime', precision: 3, nullable: true })
  endedAt!: Date | null;

  /** 剧季生命周期状态，四态互斥以避免非法组合。 */
  @Column({ type: 'varchar', length: 16, default: 'active' })
  status!: RssMediaStatus;

  /** 最近一次进入永久保留、已删除或已屏蔽状态的时间，恢复正常时清空。 */
  @Column({ name: 'status_updated_at', type: 'datetime', precision: 3, nullable: true })
  statusUpdatedAt!: Date | null;

  /** 到期清理或屏蔽清理的跳过、失败原因或 Jellyfin 刷新提示。 */
  @Column({ name: 'cleanup_note', type: 'varchar', length: 255, nullable: true })
  cleanupNote!: string | null;

  /** 分集统一保存的混合目录名，首次处理分集时基于媒体信息生成并固化，后续分集复用。 */
  @Column({ name: 'mixed_dir', type: 'varchar', length: 255, nullable: true })
  mixedDir!: string | null;
}
