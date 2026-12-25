import { Column, CreateDateColumn, Entity, Index, PrimaryColumn } from 'typeorm';
import type { MediaKind, MediaRecognitionExtra, RecognitionMatchMethod, RecognitionStatus } from './media-recognition.model';

/** 保留每个 Jellyfin 作品条目的识别状态和已选择结果。 */
@Entity('media_recognition_records')
@Index('IX_media_recognition_library_status_item', ['jellyfinLibraryId', 'status', 'jellyfinItemId'])
export class MediaRecognitionRecord {
  /** Jellyfin 作品 ID，同一作品重复登记时复用原记录。 */
  @PrimaryColumn({ name: 'jellyfin_item_id', type: 'varchar', length: 32 })
  jellyfinItemId!: string;

  /** 所属媒体库 ID，用于按库查询和核对待重试条目。 */
  @Column({ name: 'jellyfin_library_id', type: 'varchar', length: 32 })
  jellyfinLibraryId!: string;

  /** 电影或剧集，供后续使用对应的远程识别接口。 */
  @Column({ name: 'media_type', type: 'varchar', length: 8 })
  mediaType!: MediaKind;

  /** 传给 AI 的剧集文件夹名或去掉扩展名的电影文件名。 */
  @Column({ name: 'source_name', type: 'text', nullable: true })
  sourceName!: string | null;

  /** 本轮最终使用的查询片名，优先查询中文。 */
  @Column({ name: 'parsed_name', type: 'varchar', length: 255, nullable: true })
  parsedName!: string | null;

  /** 从原始名称解析的发行年份，无法确定时为空。 */
  @Column({ name: 'parsed_year', type: 'smallint', unsigned: true, nullable: true })
  parsedYear!: number | null;

  /** 最终选中的 Jellyfin 候选及其外部标识。 */
  @Column({ name: 'selected_candidate', type: 'simple-json', nullable: true })
  selectedCandidate!: { name: string; year: number | null; providerIds: Record<string, string> } | null;

  /** 通用扩展 JSON 信息，按功能子键保存非表结构附加字段（如 metadata）。 */
  @Column({ type: 'json', nullable: true })
  extra!: MediaRecognitionExtra | null;

  /** 区分常规匹配、单候选片名或年份兜底、手动确认及 RSS 简介兜底。 */
  @Column({ name: 'match_method', type: 'varchar', length: 16, nullable: true })
  matchMethod!: RecognitionMatchMethod | null;

  /** 区分待处理、识别中、待确认、待重试、已识别和已移除。 */
  @Column({ type: 'varchar', length: 16, default: 'pending' })
  status!: RecognitionStatus;

  /** 最近一次识别决定或异常的说明。 */
  @Column({ type: 'varchar', length: 255, nullable: true })
  message!: string | null;

  /** 最近一次识别尝试的时间，发出 Jellyfin 请求时更新为实际提交时间。 */
  @Column({ name: 'last_attempt_at', type: 'datetime', precision: 3, nullable: true })
  lastAttemptAt!: Date | null;

  /** 最近一次处理此条目的库级检查任务 ID。 */
  @Column({ name: 'last_task_id', type: 'uuid', nullable: true })
  lastTaskId!: string | null;

  /** 核对 Jellyfin 已应用候选的时间，已有记录保留原识别时间。 */
  @Column({ name: 'recognized_at', type: 'datetime', precision: 3, nullable: true })
  recognizedAt!: Date | null;

  /** 工具箱首次登记该条目的时间。 */
  @CreateDateColumn({ name: 'created_at', type: 'datetime', precision: 3 })
  createdAt!: Date;
}
