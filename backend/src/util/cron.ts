import { Cron } from 'croner';

/** 校验并规范化后的标准 5 位 Cron 实例封装（本地时区，分钟级，遵循标准日/周 OR 语义）。 */
export interface ParsedCron {
  expression: string;
  job: Cron;
}

/** 校验并解析标准 5 位 Cron 表达式（分 时 日 月 周），同时验证存在有效未来触发时刻。 */
export function parseCronExpression(raw: string): ParsedCron {
  if (typeof raw !== 'string') {
    throw new Error('Cron 表达式必须为字符串');
  }
  const tokens = raw.trim().split(/\s+/u).filter(Boolean);
  if (tokens.length !== 5) {
    throw new Error('请使用标准 5 位 Cron 表达式（分 时 日 月 周）');
  }
  const expression = tokens.join(' ');
  let job: Cron;
  try {
    // 仅使用 croner 的解析与计算能力（paused: true 不挂载后台定时器、不写入全局任务列表）。
    job = new Cron(expression, { paused: true, legacyMode: true });
  } catch (error) {
    const detail = error instanceof Error ? error.message : '语法格式不正确';
    throw new Error(`Cron 表达式无效：${detail}`);
  }
  if (!job.nextRun(new Date())) {
    throw new Error('Cron 表达式没有可触发的未来时间');
  }
  return { expression, job };
}

/** 规范化并校验标准 5 位 Cron 表达式，返回单空格分隔的干净表达式。 */
export function normalizeCronExpression(raw: string): string {
  return parseCronExpression(raw).expression;
}

/** 按服务器本地时区计算严格晚于 from 的下一次 Cron 触发时间。 */
export function nextCronDate(input: ParsedCron | string, from: Date = new Date()): Date {
  const parsed = typeof input === 'string' ? parseCronExpression(input) : input;
  const next = parsed.job.nextRun(from);
  if (!next) {
    throw new Error('Cron 表达式没有可触发的未来时间');
  }
  return next;
}

/** 连续计算未来 count 次（默认 5 次，上限 10 次）Cron 触发时间，用于配置弹窗实时预览。 */
export function previewCronDates(raw: string, count = 5, from: Date = new Date()): Date[] {
  const safeCount = Number.isInteger(count) && count >= 1 && count <= 10 ? count : 5;
  const parsed = parseCronExpression(raw);
  const dates = parsed.job.nextRuns(safeCount, from);
  if (!dates.length) {
    throw new Error('Cron 表达式没有可触发的未来时间');
  }
  return dates;
}

/** 将历史整数分钟间隔平滑转换为等价标准 5 位 Cron（无法整除时回退默认表达式）。 */
export function intervalMinutesToCron(minutes: unknown, fallback: string): string {
  if (typeof minutes !== 'number' || !Number.isSafeInteger(minutes) || minutes < 1) return fallback;
  if (minutes === 1) return '* * * * *';
  if (minutes < 60 && 60 % minutes === 0) return `*/${minutes} * * * *`;
  if (minutes === 60) return '0 * * * *';
  if (minutes < 1440 && minutes % 60 === 0) {
    const hours = minutes / 60;
    if (24 % hours === 0) return `0 */${hours} * * *`;
  }
  if (minutes === 1440) return '0 0 * * *';
  return fallback;
}

/** 将历史每日 HH:mm 时刻平滑转换为标准 5 位 Cron（格式无效时回退默认表达式）。 */
export function dailyTimeToCron(time: unknown, fallback: string): string {
  if (typeof time !== 'string') return fallback;
  const match = /^([01]\d|2[0-3]):([0-5]\d)$/u.exec(time.trim());
  if (!match) return fallback;
  const hour = Number.parseInt(match[1], 10);
  const minute = Number.parseInt(match[2], 10);
  return `${minute} ${hour} * * *`;
}
