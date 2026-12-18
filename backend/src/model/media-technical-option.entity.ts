import { Column, Entity, PrimaryColumn } from 'typeorm';
import type { MediaOptionCategory, TechnicalOption } from './rss-media.model';

/** 保存全局媒体技术参数及屏蔽词选项。 */
@Entity('media_technical_options')
export class MediaTechnicalOption implements TechnicalOption {
  /** 区分技术参数和屏蔽词类别。 */
  @PrimaryColumn({ type: 'varchar', length: 24 })
  category!: MediaOptionCategory;

  /** 同类别唯一的标准值。屏蔽词保留原始大小写。 */
  @PrimaryColumn({ type: 'varchar', length: 128, collation: 'utf8mb4_bin' })
  value!: string;

  /** 页面显示的名称。 */
  @Column({ name: 'display_name', type: 'varchar', length: 128 })
  displayName!: string;

  /** 用于识别同一技术参数的其他标题写法。 */
  @Column({ type: 'simple-json' })
  aliases!: string[];

  /** 下载筛选阶段用于同集候选排序，数字越小越优先。 */
  @Column({ type: 'int', unsigned: true, default: 100 })
  priority!: number;

  /** 管理员是否已在全局偏好启用该选项。 */
  @Column({ type: 'boolean', default: false })
  enabled!: boolean;
}
