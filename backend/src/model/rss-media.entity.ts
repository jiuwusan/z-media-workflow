import { Column, Entity, Index, PrimaryGeneratedColumn } from 'typeorm';

/** RSS 媒体作品类型：剧集、综艺、电影或成人(AV)。 */
export type RssMediaType = 'series' | 'movie' | 'variety' | 'av';

/** 媒体作品的生命周期状态：正常、永久保留、已到期删除、已屏蔽、待追更（综艺候选）。 */
export type RssMediaStatus = 'active' | 'keep_forever' | 'cleaned' | 'blocked' | 'candidate';

/** 保存 RSS 下载所识别的作品（剧集按季、电影按部），供多条种子记录关联。 */
@Entity('rss_media')
@Index('IX_rss_media_season_year', ['seasonNumber', 'releaseYear'])
@Index('IX_rss_media_name_season_year', ['name', 'seasonNumber', 'releaseYear'])
@Index('IX_rss_media_name_zh_season_year', ['nameZh', 'seasonNumber', 'releaseYear'])
@Index('IX_rss_media_type_name_year', ['type', 'name', 'releaseYear'])
@Index('IX_rss_media_type_name_zh_year', ['type', 'nameZh', 'releaseYear'])
@Index('IX_rss_media_type_root_dir', ['type', 'rootDir'])
@Index('IX_rss_media_type_mixed_dir', ['type', 'mixedDir'])
@Index('IX_rss_media_status_ended', ['status', 'isEnded', 'endedAt'])
@Index('IX_rss_media_rule_id', ['ruleId'])
export class RssMedia {
  /** 媒体的 UUID 标识，剧集按季独立、电影按部独立关联下载记录。 */
  @PrimaryGeneratedColumn('uuid')
  id!: string;

  /** 作品类型，默认 series 以向后兼容既有剧集数据。 */
  @Column({ type: 'varchar', length: 16, default: 'series' })
  type!: RssMediaType;

  /** 英文作品名，未明确时留空。 */
  @Column({ type: 'varchar', length: 255, nullable: true })
  name!: string | null;

  /** 中文作品名，未明确时留空，页面优先展示。 */
  @Column({ name: 'name_zh', type: 'varchar', length: 255, nullable: true })
  nameZh!: string | null;

  /** 发行年份：单部电影/剧集为四位年份串（如 2026），电影合集为严格递增起止年份串（如 2004,2017）。 */
  @Column({ name: 'release_year', type: 'varchar', length: 16, nullable: true })
  releaseYear!: string | null;

  /** 剧集规范两位季号，多季合集以半角逗号升序分隔（如 01、01,02）；电影固定为空字符串。 */
  @Column({ name: 'season_number', type: 'varchar', length: 128, default: '' })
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

  /** 作品生命周期状态，五态互斥以避免非法组合。 */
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

  /** 剧集全集或电影经重命名确认后的唯一顶层目录名（或单文件名），供媒体识别精确反查。 */
  @Column({ name: 'root_dir', type: 'varchar', length: 255, nullable: true })
  rootDir!: string | null;

  /** 裁剪清洗后的 RSS 文章简介 HTML，供远程刮削无候选或无法确认时兜底提取元数据与海报。 */
  @Column({ type: 'text', nullable: true })
  description!: string | null;

  /** 归属的下载规则 UUID，目标媒体库、qB 保存分类与保留天数统一由该规则实时派生。 */
  @Column({ name: 'rule_id', type: 'uuid', nullable: true })
  ruleId!: string | null;
}
