import { randomUUID } from 'node:crypto';
import { BadRequestException, ConflictException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import type { OnApplicationBootstrap, OnApplicationShutdown } from '@nestjs/common';
import { In, LessThan, MoreThanOrEqual } from 'typeorm';
import { ScheduledTaskRun } from '../model/scheduled-task-run.entity';
import {
  scheduledTaskRunMaxPerTask,
  scheduledTaskRunRetentionDays,
  scheduledTaskRunStatuses,
  scheduledTasksConfigName,
} from '../model/scheduled-task.model';
import type {
  ScheduledTaskConfigEntry,
  ScheduledTaskDefinition,
  ScheduledTaskItem,
  ScheduledTaskOverview,
  ScheduledTaskRunItem,
  ScheduledTaskRunStatus,
  ScheduledTasksConfigMap,
  ScheduledTaskTrigger,
} from '../model/scheduled-task.model';
import { nextCronDate, normalizeCronExpression, previewCronDates } from '../util/cron';
import { DatabaseService } from './database.service';
import { SystemConfigService } from './system-config.service';

const configRetryDelayMs = 60_000;
// Node.js setTimeout 内部使用 32 位有符号毫秒数，超过该值会立即溢出为 1ms，需分段休眠。
const maxTimeoutMs = 2_147_483_647;
const maxSummaryLength = 255;
const maxErrorLength = 500;

/** 脱敏并截断执行摘要与错误说明，过滤 URL、凭据、密钥与控制字符。 */
function sanitizeLogText(raw: string | null | undefined, limit: number): string | null {
  if (!raw) return null;
  const cleaned = raw
    .replace(/(?:https?:\/\/|magnet:\?)\S+|Bearer\s+\S+|zwh_[a-z0-9_-]{20,}/giu, '…')
    .replace(/[\u0000-\u001f\u007f]+/gu, ' ')
    .trim();
  if (!cleaned) return null;
  return cleaned.length > limit ? cleaned.slice(0, limit) : cleaned;
}

/** 将数据库实体转为接口返回格式。 */
function toRunItem(row: ScheduledTaskRun): ScheduledTaskRunItem {
  return {
    id: row.id,
    taskKey: row.taskKey,
    trigger: row.triggerSource,
    status: row.status,
    startedAt: row.startedAt.toISOString(),
    finishedAt: row.finishedAt ? row.finishedAt.toISOString() : null,
    durationMs: row.durationMs,
    summary: row.summary,
    errorMessage: row.errorMessage,
  };
}

/** 统一管理全站周期性业务定时任务的注册、标准 Cron 排程、手动触发与执行历史审计。 */
@Injectable()
export class ScheduledTaskService implements OnApplicationBootstrap, OnApplicationShutdown {
  private readonly logger = new Logger(ScheduledTaskService.name);
  private readonly registry = new Map<string, ScheduledTaskDefinition>();
  private readonly timers = new Map<string, NodeJS.Timeout>();
  private readonly runningTasks = new Set<string>();
  private readonly nextRunAtMap = new Map<string, Date>();
  private started = false;
  private stopped = false;

  /** 注入共享数据库与系统配置服务。 */
  constructor(
    private readonly database: DatabaseService,
    private readonly configs: SystemConfigService,
  ) {}

  /** 注册一项业务定时任务；若调度器已启动则立即纳入排程。 */
  register(definition: ScheduledTaskDefinition): void {
    const normalizedDefault = normalizeCronExpression(definition.defaultCron);
    this.registry.set(definition.taskKey, { ...definition, defaultCron: normalizedDefault });
    if (this.started && !this.stopped) {
      void this.scheduleNext(definition.taskKey);
    }
  }

  /** 应用启动后收敛历史残留运行态，并为所有已启用任务按 Cron 排定下次执行。 */
  onApplicationBootstrap(): void {
    this.started = true;
    void this.bootstrap();
  }

  /** 应用关闭时取消全部未触发定时器，运行中的任务自然收尾。 */
  onApplicationShutdown(): void {
    this.stopped = true;
    for (const timer of this.timers.values()) clearTimeout(timer);
    this.timers.clear();
    this.nextRunAtMap.clear();
  }

  /** 返回某项任务的实时配置（含首次从历史配置平滑接管）。 */
  async getTaskConfig(taskKey: string): Promise<ScheduledTaskConfigEntry> {
    const definition = this.requireDefinition(taskKey);
    return this.resolveConfig(definition);
  }

  /** 校验 Cron 表达式并返回未来 count 次（默认 5 次）预计触发时间。 */
  previewCron(raw: unknown, count?: unknown): { valid: true; cron: string; nextRuns: string[] } {
    if (typeof raw !== 'string') {
      throw new BadRequestException('请输入标准 5 位 Cron 表达式（分 时 日 月 周）');
    }
    const safeCount = count === undefined ? 5 : count;
    if (typeof safeCount !== 'number' || !Number.isInteger(safeCount) || safeCount < 1 || safeCount > 10) {
      throw new BadRequestException('预览次数应为 1 至 10 的整数');
    }
    try {
      const normalized = normalizeCronExpression(raw);
      const dates = previewCronDates(normalized, safeCount);
      return { valid: true, cron: normalized, nextRuns: dates.map(date => date.toISOString()) };
    } catch (error) {
      throw new BadRequestException(error instanceof Error ? error.message : 'Cron 表达式无效');
    }
  }

  /** 返回全部已注册业务定时任务的概览、当前配置、运行态、下次计划时间与最近执行记录。 */
  async listTasks(): Promise<ScheduledTaskOverview> {
    const definitions = [...this.registry.values()];
    const storedMap = await this.readStoredMap();
    const repository = await this.database.getRepository(ScheduledTaskRun);
    const since24h = new Date(Date.now() - 24 * 60 * 60 * 1_000);
    const failedLast24h = await repository.count({
      where: { status: 'failed', startedAt: MoreThanOrEqual(since24h) },
    });

    const tasks: ScheduledTaskItem[] = [];
    for (const definition of definitions) {
      const config = await this.resolveConfig(definition, storedMap);
      const lastRow = await repository.findOne({
        where: { taskKey: definition.taskKey },
        order: { startedAt: 'DESC', id: 'DESC' },
      });
      tasks.push(this.buildTaskItem(definition, config, lastRow));
    }

    return {
      summary: {
        total: tasks.length,
        enabled: tasks.filter(item => item.enabled).length,
        running: tasks.filter(item => item.running).length,
        failedLast24h,
      },
      tasks,
    };
  }

  /** 校验并更新指定定时任务的开关与标准 5 位 Cron，落库后立即重新排程。 */
  async updateTask(
    taskKey: string,
    input: { enabled?: unknown; cron?: unknown } | undefined,
  ): Promise<ScheduledTaskItem> {
    const definition = this.requireDefinition(taskKey);
    if (typeof input?.enabled !== 'boolean') {
      throw new BadRequestException('任务启用开关应为布尔值');
    }
    if (typeof input?.cron !== 'string') {
      throw new BadRequestException('请输入标准 5 位 Cron 表达式（分 时 日 月 周）');
    }
    let normalizedCron: string;
    try {
      normalizedCron = normalizeCronExpression(input.cron);
    } catch (error) {
      throw new BadRequestException(error instanceof Error ? error.message : 'Cron 表达式无效');
    }

    const nextEntry: ScheduledTaskConfigEntry = { enabled: input.enabled, cron: normalizedCron };
    await this.configs.update<ScheduledTasksConfigMap>(scheduledTasksConfigName, current => ({
      ...(current && typeof current === 'object' ? current : {}),
      [taskKey]: nextEntry,
    }), {});
    if (definition.onConfigSaved) {
      await definition.onConfigSaved(nextEntry);
    }
    await this.reschedule(taskKey);

    const repository = await this.database.getRepository(ScheduledTaskRun);
    const lastRow = await repository.findOne({
      where: { taskKey },
      order: { startedAt: 'DESC', id: 'DESC' },
    });
    return this.buildTaskItem(definition, nextEntry, lastRow);
  }

  /** 供关联业务模块反向同步某任务的启用开关（如 RSS 总开关变更联动 rss.scan）并即时重排。 */
  async syncTaskEnabled(taskKey: string, enabled: boolean): Promise<void> {
    const definition = this.registry.get(taskKey);
    if (!definition) return;
    const current = await this.resolveConfig(definition);
    const nextEntry: ScheduledTaskConfigEntry = { enabled, cron: current.cron };
    await this.configs.update<ScheduledTasksConfigMap>(scheduledTasksConfigName, stored => ({
      ...(stored && typeof stored === 'object' ? stored : {}),
      [taskKey]: nextEntry,
    }), {});
    await this.reschedule(taskKey);
  }

  /** 按最新配置重新排程指定任务；关闭时取消定时器，运行中时待本轮结束自动续排。 */
  async reschedule(taskKey: string): Promise<void> {
    if (this.stopped || !this.registry.has(taskKey)) return;
    this.clearTimer(taskKey);
    await this.scheduleNext(taskKey);
  }

  /** 手动立即触发一次指定任务（异步执行，任务关闭状态下亦允许手动触发；运行中返回 1409）。 */
  async triggerNow(taskKey: string): Promise<{ runId: string; taskKey: string; status: 'running'; startedAt: string }> {
    const definition = this.requireDefinition(taskKey);
    if (this.runningTasks.has(taskKey)) {
      throw new ConflictException('该定时任务正在执行中，请稍后重试');
    }
    this.runningTasks.add(taskKey);
    const runId = randomUUID();
    const startedAt = new Date();
    await this.insertRunRow({
      id: runId,
      taskKey,
      triggerSource: 'manual',
      status: 'running',
      startedAt,
      finishedAt: null,
      durationMs: null,
      summary: null,
      errorMessage: null,
    });
    void this.finishExecution(definition, runId, 'manual', startedAt);
    return { runId, taskKey, status: 'running', startedAt: startedAt.toISOString() };
  }

  /** 分页查询指定定时任务的执行历史，支持按状态筛选。 */
  async listRuns(
    taskKey: string,
    offset: number,
    limit: number,
    status?: ScheduledTaskRunStatus,
  ): Promise<{ items: ScheduledTaskRunItem[]; total: number }> {
    this.requireDefinition(taskKey);
    if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(limit) || limit < 1 || limit > 100) {
      throw new BadRequestException('分页参数无效，单页最多 100 条');
    }
    if (status !== undefined && !scheduledTaskRunStatuses.includes(status)) {
      throw new BadRequestException('执行状态筛选参数无效');
    }
    const repository = await this.database.getRepository(ScheduledTaskRun);
    const where = status ? { taskKey, status } : { taskKey };
    const [rows, total] = await repository.findAndCount({
      where,
      order: { startedAt: 'DESC', id: 'DESC' },
      skip: offset,
      take: limit,
    });
    return { items: rows.map(toRunItem), total };
  }

  /** 裁剪超过 7 天或单任务超过 200 条的旧执行记录。 */
  async pruneRuns(taskKey: string, now: Date = new Date()): Promise<void> {
    try {
      const repository = await this.database.getRepository(ScheduledTaskRun);
      const cutoff = new Date(now.getTime() - scheduledTaskRunRetentionDays * 86_400_000);
      await repository.delete({ startedAt: LessThan(cutoff) });
      const overflow = await repository.find({
        select: { id: true },
        where: { taskKey },
        order: { startedAt: 'DESC', id: 'DESC' },
        skip: scheduledTaskRunMaxPerTask,
        take: 500,
      });
      if (overflow.length) {
        await repository.delete({ id: In(overflow.map(row => row.id)) });
      }
    } catch {
      this.logger.warn(`定时任务 ${taskKey} 历史记录清理暂不可用`);
    }
  }

  /** 将进程异常重启遗留的 running 记录收敛为失败状态。 */
  async recoverInterruptedRuns(now: Date = new Date()): Promise<number> {
    const repository = await this.database.getRepository(ScheduledTaskRun);
    const result = await repository.update(
      { status: 'running' },
      { status: 'failed', finishedAt: now, errorMessage: '服务重启导致任务中断' },
    );
    return result.affected ?? 0;
  }

  /** 内部启动序列：先收敛残留运行态，再为全部已注册任务排程。 */
  private async bootstrap(): Promise<void> {
    await this.recoverInterruptedRuns().catch(() => {
      this.logger.warn('定时任务残留运行态收敛暂不可用');
    });
    for (const taskKey of this.registry.keys()) {
      if (this.stopped) return;
      await this.scheduleNext(taskKey);
    }
  }

  /** 按当前配置为单个任务安排下一次 Cron 定时器。 */
  private async scheduleNext(taskKey: string): Promise<void> {
    if (this.stopped) return;
    const definition = this.registry.get(taskKey);
    if (!definition) return;
    this.clearTimer(taskKey);
    try {
      const config = await this.resolveConfig(definition);
      if (this.stopped || !config.enabled) {
        this.nextRunAtMap.delete(taskKey);
        return;
      }
      const next = nextCronDate(config.cron, new Date());
      this.nextRunAtMap.set(taskKey, next);
      this.armTimer(taskKey, next);
    } catch {
      if (this.stopped) return;
      this.nextRunAtMap.delete(taskKey);
      this.logger.warn(`无法读取定时任务 ${taskKey} 配置，将稍后重试排程`);
      const retry = setTimeout(() => { void this.scheduleNext(taskKey); }, configRetryDelayMs).unref();
      this.timers.set(taskKey, retry);
    }
  }

  /** 支持超长 Cron 间隔的分段休眠定时器，避免超过 32 位毫秒上限提前触发。 */
  private armTimer(taskKey: string, target: Date): void {
    if (this.stopped) return;
    const remaining = target.getTime() - Date.now();
    if (remaining > maxTimeoutMs) {
      const segment = setTimeout(() => { this.armTimer(taskKey, target); }, maxTimeoutMs).unref();
      this.timers.set(taskKey, segment);
      return;
    }
    const delayMs = Math.max(50, remaining);
    const handle = setTimeout(() => { void this.onTimerFired(taskKey); }, delayMs).unref();
    this.timers.set(taskKey, handle);
  }

  /** Cron 到点触发逻辑：复查开关、防重入、记录历史并排定下一次触发。 */
  private async onTimerFired(taskKey: string): Promise<void> {
    this.timers.delete(taskKey);
    this.nextRunAtMap.delete(taskKey);
    if (this.stopped) return;
    const definition = this.registry.get(taskKey);
    if (!definition) return;

    try {
      const config = await this.resolveConfig(definition);
      if (!config.enabled) return;
    } catch {
      await this.scheduleNext(taskKey);
      return;
    }

    if (this.runningTasks.has(taskKey)) {
      const now = new Date();
      await this.insertRunRow({
        id: randomUUID(),
        taskKey,
        triggerSource: 'scheduled',
        status: 'skipped',
        startedAt: now,
        finishedAt: now,
        durationMs: 0,
        summary: '任务正在执行中，本次定时触发已跳过',
        errorMessage: null,
      });
      await this.pruneRuns(taskKey, now);
      await this.scheduleNext(taskKey);
      return;
    }

    this.runningTasks.add(taskKey);
    const runId = randomUUID();
    const startedAt = new Date();
    await this.insertRunRow({
      id: runId,
      taskKey,
      triggerSource: 'scheduled',
      status: 'running',
      startedAt,
      finishedAt: null,
      durationMs: null,
      summary: null,
      errorMessage: null,
    });
    await this.finishExecution(definition, runId, 'scheduled', startedAt);
    await this.scheduleNext(taskKey);
  }

  /** 执行任务主体并落库最终状态、释放运行锁、触发历史裁剪。 */
  private async finishExecution(
    definition: ScheduledTaskDefinition,
    runId: string,
    trigger: ScheduledTaskTrigger,
    startedAt: Date,
  ): Promise<void> {
    let status: ScheduledTaskRunStatus = 'succeeded';
    let summary: string | null = null;
    let errorMessage: string | null = null;

    try {
      const outcome = await definition.handler({ trigger, runId, isStopped: () => this.stopped });
      status = outcome.status;
      summary = sanitizeLogText(outcome.summary, maxSummaryLength);
    } catch (error) {
      status = 'failed';
      const rawMessage = error instanceof Error ? error.message : '定时任务执行失败';
      errorMessage = sanitizeLogText(rawMessage, maxErrorLength) ?? '定时任务执行失败';
      this.logger.warn(`定时任务 ${definition.taskKey} 执行失败`);
    } finally {
      this.runningTasks.delete(definition.taskKey);
    }

    const finishedAt = new Date();
    const durationMs = Math.max(0, finishedAt.getTime() - startedAt.getTime());
    await this.updateRunRow(runId, { status, finishedAt, durationMs, summary, errorMessage });
    await this.pruneRuns(definition.taskKey, finishedAt);
  }

  /** 读取 system_configs.scheduled.tasks，读取异常时向上抛出。 */
  private async readStoredMap(): Promise<ScheduledTasksConfigMap> {
    const raw = await this.configs.get<ScheduledTasksConfigMap>(scheduledTasksConfigName);
    return raw && typeof raw === 'object' ? raw : {};
  }

  /** 解析单个任务的生效配置：优先读取 scheduled.tasks，缺失时回退历史业务配置或默认值。 */
  private async resolveConfig(
    definition: ScheduledTaskDefinition,
    preloaded?: ScheduledTasksConfigMap,
  ): Promise<ScheduledTaskConfigEntry> {
    const map = preloaded ?? await this.readStoredMap();
    const saved = map[definition.taskKey];
    if (saved && typeof saved.enabled === 'boolean' && typeof saved.cron === 'string') {
      try {
        return { enabled: saved.enabled, cron: normalizeCronExpression(saved.cron) };
      } catch {
        // 存储中的 Cron 若意外损坏，降级使用默认 Cron 避免调度卡死。
        return { enabled: saved.enabled, cron: definition.defaultCron };
      }
    }
    if (definition.resolveLegacyConfig) {
      try {
        const legacy = await definition.resolveLegacyConfig();
        if (legacy) {
          const enabled = typeof legacy.enabled === 'boolean' ? legacy.enabled : definition.defaultEnabled;
          let cron = definition.defaultCron;
          if (typeof legacy.cron === 'string') {
            try { cron = normalizeCronExpression(legacy.cron); }
            catch { cron = definition.defaultCron; }
          }
          return { enabled, cron };
        }
      } catch {
        this.logger.warn(`读取定时任务 ${definition.taskKey} 历史配置失败，将使用默认调度配置`);
      }
    }
    return { enabled: definition.defaultEnabled, cron: definition.defaultCron };
  }

  /** 构造前端展示所需的任务视图对象。 */
  private buildTaskItem(
    definition: ScheduledTaskDefinition,
    config: ScheduledTaskConfigEntry,
    lastRow: ScheduledTaskRun | null,
  ): ScheduledTaskItem {
    const running = this.runningTasks.has(definition.taskKey);
    let nextRunAt: string | null = null;
    if (config.enabled) {
      const scheduled = this.nextRunAtMap.get(definition.taskKey);
      if (scheduled) {
        nextRunAt = scheduled.toISOString();
      } else {
        try {
          nextRunAt = nextCronDate(config.cron, new Date()).toISOString();
        } catch {
          nextRunAt = null;
        }
      }
    }
    return {
      taskKey: definition.taskKey,
      name: definition.name,
      moduleName: definition.moduleName,
      modulePath: definition.modulePath,
      description: definition.description,
      enabled: config.enabled,
      cron: config.cron,
      defaultCron: definition.defaultCron,
      running,
      nextRunAt,
      lastRun: lastRow ? toRunItem(lastRow) : null,
    };
  }

  /** 获取已注册的任务定义，不存在时抛出 404。 */
  private requireDefinition(taskKey: string): ScheduledTaskDefinition {
    const definition = this.registry.get(taskKey);
    if (!definition) throw new NotFoundException('未找到指定的定时任务');
    return definition;
  }

  /** 清理单个任务的活动定时器与下次触发缓存。 */
  private clearTimer(taskKey: string): void {
    const timer = this.timers.get(taskKey);
    if (timer) clearTimeout(timer);
    this.timers.delete(taskKey);
    this.nextRunAtMap.delete(taskKey);
  }

  /** 写入一条新的执行记录，数据库短暂不可用时仅告警不阻断业务。 */
  private async insertRunRow(row: ScheduledTaskRun): Promise<void> {
    try {
      const repository = await this.database.getRepository(ScheduledTaskRun);
      await repository.insert(row);
    } catch {
      this.logger.warn(`定时任务 ${row.taskKey} 执行记录写入暂不可用`);
    }
  }

  /** 更新执行记录终态，数据库短暂不可用时仅告警。 */
  private async updateRunRow(
    id: string,
    patch: Pick<ScheduledTaskRun, 'status' | 'finishedAt' | 'durationMs' | 'summary' | 'errorMessage'>,
  ): Promise<void> {
    try {
      const repository = await this.database.getRepository(ScheduledTaskRun);
      await repository.update({ id }, patch);
    } catch {
      this.logger.warn(`定时任务执行记录 ${id} 更新暂不可用`);
    }
  }
}
