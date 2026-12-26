import { Column, Entity, Index, PrimaryColumn } from 'typeorm';
import type { ScheduledTaskRunStatus, ScheduledTaskTrigger } from './scheduled-task.model';

/** 持久化业务定时任务的每次执行历史、耗时、结果摘要及脱敏错误说明。 */
@Entity('scheduled_task_runs')
@Index('IX_scheduled_task_runs_task_started', ['taskKey', 'startedAt'])
@Index('IX_scheduled_task_runs_started', ['startedAt'])
export class ScheduledTaskRun {
  /** 单次执行记录主键 UUID。 */
  @PrimaryColumn({ type: 'char', length: 36 })
  id!: string;

  /** 关联的定时任务唯一标识（如 rss.scan、media.recognition）。 */
  @Column({ name: 'task_key', type: 'varchar', length: 64 })
  taskKey!: string;

  /** 触发来源：scheduled 表示 Cron 定时触发，manual 表示管理员手动立即执行。 */
  @Column({ name: 'trigger_source', type: 'varchar', length: 16 })
  triggerSource!: ScheduledTaskTrigger;

  /** 本次运行状态：running、succeeded、skipped 或 failed。 */
  @Column({ type: 'varchar', length: 16 })
  status!: ScheduledTaskRunStatus;

  /** 本次任务实际开始执行的时间。 */
  @Column({ name: 'started_at', type: 'datetime', precision: 3 })
  startedAt!: Date;

  /** 本次任务执行结束的时间，运行中时为空。 */
  @Column({ name: 'finished_at', type: 'datetime', precision: 3, nullable: true })
  finishedAt!: Date | null;

  /** 本次执行耗时（毫秒），运行中时为空。 */
  @Column({ name: 'duration_ms', type: 'int', unsigned: true, nullable: true })
  durationMs!: number | null;

  /** 执行完成后的简明业务统计或跳过说明。 */
  @Column({ type: 'varchar', length: 255, nullable: true })
  summary!: string | null;

  /** 执行失败时的脱敏错误原因，不包含地址凭据或密钥。 */
  @Column({ name: 'error_message', type: 'varchar', length: 500, nullable: true })
  errorMessage!: string | null;
}
