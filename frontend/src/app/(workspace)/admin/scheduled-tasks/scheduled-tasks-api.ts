import { ApiCode, requestApi } from '../../../api-response';

export type ScheduledTaskTrigger = 'scheduled' | 'manual';
export type ScheduledTaskRunStatus = 'running' | 'succeeded' | 'skipped' | 'failed';

export type ScheduledTaskRunItem = {
  id: string;
  taskKey: string;
  trigger: ScheduledTaskTrigger;
  status: ScheduledTaskRunStatus;
  startedAt: string;
  finishedAt: string | null;
  durationMs: number | null;
  summary: string | null;
  errorMessage: string | null;
};

export type ScheduledTaskItem = {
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
};

export type ScheduledTaskOverview = {
  summary: {
    total: number;
    enabled: number;
    running: number;
    failedLast24h: number;
  };
  tasks: ScheduledTaskItem[];
};

export type CronPreviewResult = {
  valid: true;
  cron: string;
  nextRuns: string[];
};

export type TriggerRunResult = {
  runId: string;
  taskKey: string;
  status: 'running';
  startedAt: string;
};

export const cronPresets: ReadonlyArray<{ label: string; cron: string }> = [
  { label: '每 5 分钟', cron: '*/5 * * * *' },
  { label: '每 15 分钟', cron: '*/15 * * * *' },
  { label: '每 30 分钟', cron: '*/30 * * * *' },
  { label: '每小时整点', cron: '0 * * * *' },
  { label: '每天 03:00', cron: '0 3 * * *' },
  { label: '每周日 03:00', cron: '0 3 * * 0' },
];

/** 走统一 API 会话处理，写请求附带 JSON 与防跨站标头。 */
export async function scheduledTasksRequest<T>(
  path: string,
  options?: { method?: 'POST' | 'PUT'; body?: unknown; signal?: AbortSignal },
): Promise<T | undefined> {
  const normalized = path ? (path.startsWith('/') ? path : '/' + path) : '';
  const result = await requestApi<T>('/api/scheduled-tasks' + normalized, {
    signal: options?.signal,
    cache: 'no-store',
    ...(options?.method ? {
      method: options.method,
      headers: {
        'X-Media-Workflow-Request': '1',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(options.body ?? {}),
    } : {}),
  });
  if (!result) return undefined;
  if (result.code !== ApiCode.Success) throw new Error(result.message);
  if (result.data === undefined) throw new Error('定时任务接口返回了空结果');
  return result.data;
}

/** 将常见标准 5 位 Cron 转为直观中文摘要，复杂表达式标注自定义计划。 */
export function describeCron(cron: string): string {
  const normalized = cron.trim().replace(/\s+/gu, ' ');
  if (normalized === '* * * * *') return '每分钟';
  const everyMin = /^\*\/(\d+) \* \* \* \*$/u.exec(normalized);
  if (everyMin) return `每 ${everyMin[1]} 分钟`;
  const hourly = /^(\d+) \* \* \* \*$/u.exec(normalized);
  if (hourly) return hourly[1] === '0' ? '每小时整点' : `每小时第 ${hourly[1].padStart(2, '0')} 分`;
  const everyHour = /^(\d+) \*\/(\d+) \* \* \*$/u.exec(normalized);
  if (everyHour) return `每 ${everyHour[2]} 小时（:${everyHour[1].padStart(2, '0')}）`;
  const daily = /^(\d+) (\d+) \* \* \*$/u.exec(normalized);
  if (daily) return `每天 ${daily[2].padStart(2, '0')}:${daily[1].padStart(2, '0')}`;
  const weekly = /^(\d+) (\d+) \* \* ([0-7])$/u.exec(normalized);
  if (weekly) {
    const names = ['日', '一', '二', '三', '四', '五', '六', '日'];
    return `每周${names[Number(weekly[3])]} ${weekly[2].padStart(2, '0')}:${weekly[1].padStart(2, '0')}`;
  }
  return '自定义 Cron 计划';
}

/** 格式化后端返回的 ISO 时间戳。 */
export function formatTaskTime(value?: string | null): string {
  return value ? new Date(value).toLocaleString('zh-CN', { hour12: false }) : '-';
}

/** 格式化执行耗时（毫秒 / 秒 / 分秒）。 */
export function formatDuration(ms?: number | null): string {
  if (ms === null || ms === undefined) return '-';
  if (ms < 1000) return `${ms} ms`;
  const seconds = ms / 1000;
  if (seconds < 60) return `${seconds.toFixed(seconds >= 10 ? 1 : 2)} s`;
  const minutes = Math.floor(seconds / 60);
  const rem = Math.round(seconds % 60);
  return `${minutes} 分 ${rem} 秒`;
}

/** 提取可展示的错误消息。 */
export function failureText(error: unknown): string {
  return error instanceof Error ? error.message : '操作暂不可用，请稍后重试';
}
