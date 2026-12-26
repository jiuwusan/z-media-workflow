/** 解析后的标准 5 位 Cron 表达式结构（本地时区，分钟级）。 */
export interface ParsedCron {
  expression: string;
  minutes: number[];
  hours: number[];
  daysOfMonth: number[];
  months: number[];
  daysOfWeek: number[];
  dayOfMonthSet: Set<number>;
  dayOfWeekSet: Set<number>;
  dayOfMonthRestricted: boolean;
  dayOfWeekRestricted: boolean;
}

type FieldSpec = {
  label: string;
  min: number;
  max: number;
  allowSevenAsSunday?: boolean;
};

const fieldSpecs: readonly FieldSpec[] = [
  { label: '分钟', min: 0, max: 59 },
  { label: '小时', min: 0, max: 23 },
  { label: '日期', min: 1, max: 31 },
  { label: '月份', min: 1, max: 12 },
  { label: '星期', min: 0, max: 7, allowSevenAsSunday: true },
];

/** 解析单个整数，拒绝正负号、小数或非纯数字文本。 */
function parseStrictInt(raw: string, label: string): number {
  if (!/^\d+$/u.test(raw)) {
    throw new Error(`Cron ${label}字段包含无效数值「${raw}」`);
  }
  return Number.parseInt(raw, 10);
}

/** 解析单个 Cron 字段，支持通配符、单值、范围、步进及逗号列表。 */
function parseCronField(raw: string, spec: FieldSpec): { values: number[]; restricted: boolean } {
  if (!raw) throw new Error(`Cron ${spec.label}字段不能为空`);
  const parts = raw.split(',');
  const result = new Set<number>();

  for (const part of parts) {
    if (!part) throw new Error(`Cron ${spec.label}字段包含空的列表项`);
    const stepSegments = part.split('/');
    if (stepSegments.length > 2) {
      throw new Error(`Cron ${spec.label}字段步进格式无效「${part}」`);
    }
    const [rangePart, stepPart] = stepSegments;
    const step = stepPart === undefined ? 1 : parseStrictInt(stepPart, spec.label);
    if (step < 1) {
      throw new Error(`Cron ${spec.label}字段步进值必须大于 0`);
    }

    let start: number;
    let end: number;
    if (rangePart === '*') {
      start = spec.min;
      end = spec.allowSevenAsSunday ? 6 : spec.max;
    } else if (rangePart.includes('-')) {
      const bounds = rangePart.split('-');
      if (bounds.length !== 2 || !bounds[0] || !bounds[1]) {
        throw new Error(`Cron ${spec.label}字段范围格式无效「${rangePart}」`);
      }
      start = parseStrictInt(bounds[0], spec.label);
      end = parseStrictInt(bounds[1], spec.label);
      if (start < spec.min || start > spec.max || end < spec.min || end > spec.max) {
        throw new Error(`Cron ${spec.label}字段取值应在 ${spec.min} 至 ${spec.max} 之间`);
      }
      if (start > end) {
        throw new Error(`Cron ${spec.label}字段范围起始值不能大于结束值「${rangePart}」`);
      }
    } else {
      const single = parseStrictInt(rangePart, spec.label);
      if (single < spec.min || single > spec.max) {
        throw new Error(`Cron ${spec.label}字段取值应在 ${spec.min} 至 ${spec.max} 之间`);
      }
      start = single;
      end = stepPart === undefined ? single : (spec.allowSevenAsSunday ? 6 : spec.max);
    }

    for (let current = start; current <= end; current += step) {
      const normalized = spec.allowSevenAsSunday && current === 7 ? 0 : current;
      result.add(normalized);
    }
  }

  const values = [...result].sort((a, b) => a - b);
  if (!values.length) {
    throw new Error(`Cron ${spec.label}字段未匹配任何有效值`);
  }
  return { values, restricted: raw !== '*' };
}

/** 在有序数组中查找第一个大于等于目标值的元素。 */
function findFirstAtOrAfter(sorted: number[], target: number): number | undefined {
  for (const value of sorted) {
    if (value >= target) return value;
  }
  return undefined;
}

/** 计算指定公历年月的总天数（month 为 1~12）。 */
function daysInMonth(year: number, month: number): number {
  return new Date(year, month, 0).getDate();
}

/** 校验并解析标准 5 位 Cron 表达式，同时验证其在未来 4 年内存在有效触发时刻。 */
export function parseCronExpression(raw: string): ParsedCron {
  if (typeof raw !== 'string') {
    throw new Error('Cron 表达式必须为字符串');
  }
  const tokens = raw.trim().split(/\s+/u).filter(Boolean);
  if (tokens.length !== 5) {
    throw new Error('请使用标准 5 位 Cron 表达式（分 时 日 月 周）');
  }
  const [minute, hour, dayOfMonth, month, dayOfWeek] = tokens.map((token, index) => parseCronField(token, fieldSpecs[index]));
  const parsed: ParsedCron = {
    expression: tokens.join(' '),
    minutes: minute.values,
    hours: hour.values,
    daysOfMonth: dayOfMonth.values,
    months: month.values,
    daysOfWeek: dayOfWeek.values,
    dayOfMonthSet: new Set(dayOfMonth.values),
    dayOfWeekSet: new Set(dayOfWeek.values),
    dayOfMonthRestricted: dayOfMonth.restricted,
    dayOfWeekRestricted: dayOfWeek.restricted,
  };
  // 校验不会出现永不触发的日期组合（例如 2 月 31 日）。
  nextCronDate(parsed, new Date());
  return parsed;
}

/** 规范化并校验标准 5 位 Cron 表达式，返回单空格分隔的干净表达式。 */
export function normalizeCronExpression(raw: string): string {
  return parseCronExpression(raw).expression;
}

/** 判断某公历日期是否满足 Cron 的日/周约束（日与周均受限时按标准 OR 语义）。 */
function matchesDay(parsed: ParsedCron, year: number, month: number, day: number): boolean {
  const domMatch = parsed.dayOfMonthSet.has(day);
  const dow = new Date(year, month - 1, day).getDay();
  const dowMatch = parsed.dayOfWeekSet.has(dow);
  if (parsed.dayOfMonthRestricted && parsed.dayOfWeekRestricted) {
    return domMatch || dowMatch;
  }
  if (parsed.dayOfMonthRestricted) return domMatch;
  if (parsed.dayOfWeekRestricted) return dowMatch;
  return true;
}

/** 按服务器本地时区计算严格晚于 from 的下一次 Cron 触发时间。 */
export function nextCronDate(input: ParsedCron | string, from: Date = new Date()): Date {
  const parsed = typeof input === 'string' ? parseCronExpression(input) : input;
  const start = new Date(from.getTime());
  start.setSeconds(0, 0);
  start.setMinutes(start.getMinutes() + 1);

  let year = start.getFullYear();
  let month = start.getMonth() + 1;
  let day = start.getDate();
  let hour = start.getHours();
  let minute = start.getMinutes();

  const maxYear = year + 5;
  while (year <= maxYear) {
    const nextMonth = findFirstAtOrAfter(parsed.months, month);
    if (nextMonth === undefined) {
      year++;
      month = parsed.months[0];
      day = 1;
      hour = parsed.hours[0];
      minute = parsed.minutes[0];
      continue;
    }
    if (nextMonth !== month) {
      month = nextMonth;
      day = 1;
      hour = parsed.hours[0];
      minute = parsed.minutes[0];
    }

    const totalDays = daysInMonth(year, month);
    let matchedDay = false;
    while (day <= totalDays) {
      if (matchesDay(parsed, year, month, day)) {
        matchedDay = true;
        break;
      }
      day++;
      hour = parsed.hours[0];
      minute = parsed.minutes[0];
    }
    if (!matchedDay) {
      month++;
      if (month > 12) {
        year++;
        month = 1;
      }
      day = 1;
      hour = parsed.hours[0];
      minute = parsed.minutes[0];
      continue;
    }

    const nextHour = findFirstAtOrAfter(parsed.hours, hour);
    if (nextHour === undefined) {
      day++;
      hour = parsed.hours[0];
      minute = parsed.minutes[0];
      if (day > totalDays) {
        month++;
        if (month > 12) {
          year++;
          month = 1;
        }
        day = 1;
      }
      continue;
    }
    if (nextHour !== hour) {
      hour = nextHour;
      minute = parsed.minutes[0];
    }

    const nextMinute = findFirstAtOrAfter(parsed.minutes, minute);
    if (nextMinute === undefined) {
      hour++;
      minute = parsed.minutes[0];
      if (hour > 23) {
        day++;
        hour = parsed.hours[0];
        if (day > totalDays) {
          month++;
          if (month > 12) {
            year++;
            month = 1;
          }
          day = 1;
        }
      }
      continue;
    }

    const candidate = new Date(year, month - 1, day, hour, nextMinute, 0, 0);
    // 规避极少数 DST 跳时导致本地时间偏移，确保严格晚于 from。
    if (candidate.getTime() > from.getTime()) {
      return candidate;
    }
    minute = nextMinute + 1;
  }

  throw new Error('Cron 表达式在未来 4 年内没有可触发的时间');
}

/** 连续计算未来 count 次（默认 5 次）Cron 触发时间，用于配置弹窗实时预览。 */
export function previewCronDates(raw: string, count = 5, from: Date = new Date()): Date[] {
  const safeCount = Number.isInteger(count) && count >= 1 && count <= 10 ? count : 5;
  const parsed = parseCronExpression(raw);
  const dates: Date[] = [];
  let cursor = from;
  for (let index = 0; index < safeCount; index++) {
    const next = nextCronDate(parsed, cursor);
    dates.push(next);
    cursor = next;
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
