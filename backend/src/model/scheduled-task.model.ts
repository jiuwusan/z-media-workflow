export const scheduledTasksConfigName = 'scheduled.tasks';
export const scheduledTaskRunRetentionDays = 7;
export const scheduledTaskRunMaxPerTask = 200;

export const scheduledTaskTriggers = ['scheduled', 'manual'] as const;
export type ScheduledTaskTrigger = typeof scheduledTaskTriggers[number];

export const scheduledTaskRunStatuses = ['running', 'succeeded', 'skipped', 'failed'] as const;
export type ScheduledTaskRunStatus = typeof scheduledTaskRunStatuses[number];

/** 单项定时任务持久化在 system_configs.scheduled.tasks 中的配置。 */
export interface ScheduledTaskConfigEntry {
  enabled: boolean;
  cron: string;
}

/** 全部定时任务的持久化配置映射。 */
export type ScheduledTasksConfigMap = Record<string, ScheduledTaskConfigEntry>;

/** 定时任务单次执行完成后返回给调度中心的结果摘要。 */
export interface ScheduledTaskRunOutcome {
  status: 'succeeded' | 'skipped';
  summary: string | null;
}

/** 业务模块向统一调度中心注册的任务定义。 */
export interface ScheduledTaskDefinition {
  /** 唯一任务标识，如 rss.scan、rss.retention、media.recognition、rss.sync_fallback。 */
  taskKey: string;
  /** 展示名称。 */
  name: string;
  /** 所属业务模块名称。 */
  moduleName: string;
  /** 关联业务页面路由。 */
  modulePath: string;
  /** 任务用途说明。 */
  description: string;
  /** 默认是否启用（当无持久化配置且无旧配置可推导时使用）。 */
  defaultEnabled: boolean;
  /** 默认标准 5 位 Cron 表达式。 */
  defaultCron: string;
  /** 可选：当 scheduled.tasks 中尚无该任务记录时，从旧业务配置平滑推导初始开关与 Cron。 */
  resolveLegacyConfig?: () => Promise<Partial<ScheduledTaskConfigEntry> | null>;
  /** 可选：配置在定时任务中心保存后同步回写关联业务状态（如 rss.scan 与 rss.download.enabled 联动）。 */
  onConfigSaved?: (entry: ScheduledTaskConfigEntry) => Promise<void>;
  /** 执行一次任务主体逻辑，返回结构化结果或抛出异常。 */
  handler: (context: { trigger: ScheduledTaskTrigger; runId: string; isStopped: () => boolean }) => Promise<ScheduledTaskRunOutcome>;
}

/** 定时任务列表及抽屉返回的单条历史记录。 */
export interface ScheduledTaskRunItem {
  id: string;
  taskKey: string;
  trigger: ScheduledTaskTrigger;
  status: ScheduledTaskRunStatus;
  startedAt: string;
  finishedAt: string | null;
  durationMs: number | null;
  summary: string | null;
  errorMessage: string | null;
}

/** 定时任务列表接口返回的单项任务视图。 */
export interface ScheduledTaskItem {
  taskKey: string;
  name: string;
  moduleName: string;
  modulePath: string;
  description: string;
  enabled: boolean;
  cron: string;
  defaultCron: string;
  running: boolean;
  nextRunAt: string | null;
  lastRun: ScheduledTaskRunItem | null;
}

/** 定时任务总览接口返回结构。 */
export interface ScheduledTaskOverview {
  summary: {
    total: number;
    enabled: number;
    running: number;
    failedLast24h: number;
  };
  tasks: ScheduledTaskItem[];
}
