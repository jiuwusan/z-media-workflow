import { Column, CreateDateColumn, Entity, Index, PrimaryGeneratedColumn, UpdateDateColumn } from 'typeorm';
import type { RssVarietyMode } from './rss-download-preferences.model';
import type { RssRuleFeedRef, RssRuleLibraryType, RssRuleResourceType, RssRuleSelectedOptions } from './rss-download-rule.model';

/** 保存按优先级排序的多条 RSS 下载分流规则，每条规则绑定唯一 Jellyfin 媒体库、单一 qBittorrent 分类与显式订阅源。 */
@Entity('rss_download_rules')
@Index('UQ_rss_download_rules_name', ['name'], { unique: true })
@Index('IX_rss_download_rules_sort', ['sortOrder', 'createdAt'])
@Index('IX_rss_download_rules_qb_category', ['qbCategory'])
export class RssDownloadRule {
  /** 下载规则的 UUID 主键。 */
  @PrimaryGeneratedColumn('uuid')
  id!: string;

  /** 管理员可读的唯一规则名称。 */
  @Column({ type: 'varchar', length: 128 })
  name!: string;

  /** 单条规则启停开关。 */
  @Column({ type: 'boolean', default: true })
  enabled!: boolean;

  /** 规则匹配优先级序号，数值越小优先级越高。 */
  @Column({ name: 'sort_order', type: 'int', unsigned: true, default: 100 })
  sortOrder!: number;

  /** 绑定的 Jellyfin 紧凑 32 位小写十六进制媒体库 ID。 */
  @Column({ name: 'jellyfin_library_id', type: 'varchar', length: 64 })
  jellyfinLibraryId!: string;

  /** 保存时缓存的 Jellyfin 媒体库名称，避免扫描与列表强依赖 Jellyfin 实时在线。 */
  @Column({ name: 'jellyfin_library_name', type: 'varchar', length: 255 })
  jellyfinLibraryName!: string;

  /** 媒体库类型：series（剧集库 tvshows）或 movie（电影库 movies）。 */
  @Column({ name: 'jellyfin_library_type', type: 'varchar', length: 16 })
  jellyfinLibraryType!: RssRuleLibraryType;

  /** 允许命中的 RSS 资源类型集合（剧集库允许 series/variety 多选，电影库仅允许 movie 或 av 二选一单选）。 */
  @Column({ name: 'resource_types', type: 'json' })
  resourceTypes!: RssRuleResourceType[];

  /** 显式勾选的 RSS 根目录订阅源列表（至少 1 项）。 */
  @Column({ type: 'json' })
  feeds!: RssRuleFeedRef[];

  /** 规则唯一绑定的 qBittorrent 保存分类名称（剧集库分集与全集共用，依托 mixed_dir 与 root_dir 隔离）。 */
  @Column({ name: 'qb_category', type: 'varchar', length: 255 })
  qbCategory!: string;

  /** 按五类技术参数选择的有序选项数组字典（保存数组先后顺序决定该规则内同作品多版本择优优先级）；av 规则允许为空对象。 */
  @Column({ name: 'selected_options', type: 'json' })
  selectedOptions!: RssRuleSelectedOptions;

  /** 非必填的必含关键词列表（区分大小写，非空时至少命中一项）。 */
  @Column({ name: 'required_keywords', type: 'json' })
  requiredKeywords!: string[];

  /** 非必填的规则级附加屏蔽词列表（区分大小写，命中仅跳过当前规则）。 */
  @Column({ name: 'blocked_words', type: 'json' })
  blockedWords!: string[];

  /** 最低发行年份（1900-2100），为空表示不限制年份（对 av 不生效）。 */
  @Column({ name: 'min_release_year', type: 'smallint', unsigned: true, nullable: true })
  minReleaseYear!: number | null;

  /** 新综艺处理策略（candidate / auto / ignore），仅在包含 variety 时生效。 */
  @Column({ name: 'variety_mode', type: 'varchar', length: 16, default: 'candidate' })
  varietyMode!: RssVarietyMode;

  /** 本规则入库作品完结后的保留天数（1-3650）。 */
  @Column({ name: 'retention_days', type: 'int', unsigned: true, default: 60 })
  retentionDays!: number;

  /** 规则首次创建时间。 */
  @CreateDateColumn({ name: 'created_at', type: 'datetime', precision: 3 })
  createdAt!: Date;

  /** 规则最后修改时间。 */
  @UpdateDateColumn({ name: 'updated_at', type: 'datetime', precision: 3 })
  updatedAt!: Date;
}
