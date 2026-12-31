import { Column, Entity, PrimaryColumn } from 'typeorm';
import type { MediaOptionCategory, TechnicalOption } from './rss-media.model';

/** 保存全局媒体技术参数只读字典及公共屏蔽词选项。 */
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

  /** 标识全局公共屏蔽词是否生效（五类技术参数作为只读字典，准入与顺序由单条规则 selected_options 管理）。 */
  @Column({ type: 'boolean', default: false })
  enabled!: boolean;
}
