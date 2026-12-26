const assert = require('node:assert/strict');
const { setTimeout: delay } = require('node:timers/promises');
const { test } = require('node:test');
const { Module } = require('@nestjs/common');
const { APP_FILTER, APP_GUARD, APP_INTERCEPTOR, NestFactory } = require('@nestjs/core');
const { ScheduledTasksController } = require('../src/controller/scheduled-tasks.controller');
const { ApiExceptionFilter } = require('../src/middleware/api-exception.filter');
const { ApiHttpAdapter } = require('../src/middleware/api-http.adapter');
const { ApiResponseInterceptor } = require('../src/middleware/api-response.interceptor');
const { AuthGuard } = require('../src/middleware/auth.guard');
const { MediaRecognitionScheduleService } = require('../src/service/media-recognition-schedule.service');
const { RssDownloadScanService } = require('../src/service/rss-download-scan.service');
const { RssDownloadSyncService } = require('../src/service/rss-download-sync.service');
const { RssMediaRetentionService } = require('../src/service/rss-media-retention.service');
const { ScheduledTaskService } = require('../src/service/scheduled-task.service');
const { SessionService } = require('../src/service/session.service');
const {
  dailyTimeToCron,
  intervalMinutesToCron,
  nextCronDate,
  normalizeCronExpression,
  parseCronExpression,
  previewCronDates,
} = require('../src/util/cron');

test('standard 5-field cron parser validates syntax, OR day semantics, leap years, MON-FRI/L extensions, and previews', () => {
  assert.equal(normalizeCronExpression('  */15   *  *   *  * '), '*/15 * * * *');
  assert.equal(normalizeCronExpression('0 3 * * 7'), '0 3 * * 7');
  assert.equal(normalizeCronExpression('0 3 * * 0-7'), '0 3 * * 0-7');

  // 常规每 15 分钟对齐到整分，严格晚于 from。
  const base = new Date(2026, 11, 26, 10, 15, 0, 0); // 2026-12-26 10:15:00
  const next15 = nextCronDate('*/15 * * * *', base);
  assert.equal(next15.getFullYear(), 2026);
  assert.equal(next15.getMonth(), 11);
  assert.equal(next15.getDate(), 26);
  assert.equal(next15.getHours(), 10);
  assert.equal(next15.getMinutes(), 30);

  // 每日 03:00 跨天。
  const nextDaily = nextCronDate('0 3 * * *', new Date(2026, 11, 26, 3, 0, 0, 0));
  assert.equal(nextDaily.getDate(), 27);
  assert.equal(nextDaily.getHours(), 3);
  assert.equal(nextDaily.getMinutes(), 0);

  // 日与周同时受限时采用标准 OR 语义：2026-12-26 是周六(6)，匹配 28 号(周一) 或 周日(0) -> 应先命中 27 号(周日)。
  const orMatch = nextCronDate('0 9 28 * 0', new Date(2026, 11, 26, 10, 0, 0, 0));
  assert.equal(orMatch.getDate(), 27);
  assert.equal(orMatch.getDay(), 0);

  // 闰年 2 月 29 日可正确跨年命中 2028-02-29。
  const leap = nextCronDate('30 8 29 2 *', new Date(2026, 11, 26, 0, 0, 0, 0));
  assert.equal(leap.getFullYear(), 2028);
  assert.equal(leap.getMonth(), 1);
  assert.equal(leap.getDate(), 29);
  assert.equal(leap.getHours(), 8);
  assert.equal(leap.getMinutes(), 30);

  // 支持 croner 提供的英文星期缩写（MON-FRI）与月末（L）。
  const weekday = nextCronDate('0 9 * * MON-FRI', new Date(2026, 11, 26, 0, 0, 0, 0));
  assert.equal(weekday.getDate(), 28);
  assert.equal(weekday.getDay(), 1);
  const lastDay = nextCronDate('0 3 L * *', new Date(2026, 11, 26, 0, 0, 0, 0));
  assert.equal(lastDay.getMonth(), 11);
  assert.equal(lastDay.getDate(), 31);

  // 连续预览 5 次整点。
  const preview = previewCronDates('0 * * * *', 5, new Date(2026, 11, 26, 10, 5, 0, 0));
  assert.deepEqual(preview.map(date => date.getHours()), [11, 12, 13, 14, 15]);

  // 校验各类非法表达式与永不触发日期。
  assert.throws(() => parseCronExpression('* * * *'), /标准 5 位/);
  assert.throws(() => parseCronExpression('0 * * * * *'), /标准 5 位/);
  assert.throws(() => parseCronExpression('60 * * * *'), /Cron 表达式无效/);
  assert.throws(() => parseCronExpression('0 24 * * *'), /Cron 表达式无效/);
  assert.throws(() => parseCronExpression('*/0 * * * *'), /Cron 表达式无效/);
  assert.throws(() => parseCronExpression('5-2 * * * *'), /Cron 表达式无效/);
  assert.throws(() => parseCronExpression('0 0 31 2 *'), /没有可触发的未来时间/);

  // 历史配置平滑转换。
  assert.equal(intervalMinutesToCron(1, '*/15 * * * *'), '* * * * *');
  assert.equal(intervalMinutesToCron(15, '*/15 * * * *'), '*/15 * * * *');
  assert.equal(intervalMinutesToCron(60, '0 * * * *'), '0 * * * *');
  assert.equal(intervalMinutesToCron(120, '0 * * * *'), '0 */2 * * *');
  assert.equal(intervalMinutesToCron(1440, '0 * * * *'), '0 0 * * *');
  assert.equal(intervalMinutesToCron(37, '*/15 * * * *'), '*/15 * * * *');
  assert.equal(dailyTimeToCron('03:30', '0 3 * * *'), '30 3 * * *');
  assert.equal(dailyTimeToCron('invalid', '0 3 * * *'), '0 3 * * *');
});

test('ScheduledTaskService manages registry, legacy fallback, manual trigger concurrency, error sanitization, and 7-day/200-row pruning', async () => {
  let storedConfig = {};
  const runs = [];
  const repository = {
    insert: async row => { runs.push({ ...row }); },
    update: async (criteria, patch) => {
      let affected = 0;
      for (const row of runs) {
        if ((criteria.id && row.id === criteria.id) || (criteria.status && row.status === criteria.status)) {
          Object.assign(row, patch);
          affected++;
        }
      }
      return { affected };
    },
    findOne: async ({ where }) => {
      const matched = runs
        .filter(row => !where.taskKey || row.taskKey === where.taskKey)
        .sort((a, b) => b.startedAt.getTime() - a.startedAt.getTime() || b.id.localeCompare(a.id));
      return matched[0] ?? null;
    },
    findAndCount: async ({ where, skip = 0, take = 20 }) => {
      const matched = runs
        .filter(row => (!where.taskKey || row.taskKey === where.taskKey) && (!where.status || row.status === where.status))
        .sort((a, b) => b.startedAt.getTime() - a.startedAt.getTime() || b.id.localeCompare(a.id));
      return [matched.slice(skip, skip + take), matched.length];
    },
    find: async ({ where, skip = 0, take = 500 }) => {
      const matched = runs
        .filter(row => !where.taskKey || row.taskKey === where.taskKey)
        .sort((a, b) => b.startedAt.getTime() - a.startedAt.getTime() || b.id.localeCompare(a.id));
      return matched.slice(skip, skip + take);
    },
    count: async ({ where }) => runs.filter(row =>
      (!where.status || row.status === where.status)
      && (!where.startedAt || row.startedAt.getTime() >= where.startedAt.value.getTime()),
    ).length,
    delete: async criteria => {
      if (criteria.startedAt) {
        const cutoff = criteria.startedAt.value.getTime();
        for (let i = runs.length - 1; i >= 0; i--) {
          if (runs[i].startedAt.getTime() < cutoff) runs.splice(i, 1);
        }
      } else if (criteria.id) {
        const idSet = new Set(criteria.id.value);
        for (let i = runs.length - 1; i >= 0; i--) {
          if (idSet.has(runs[i].id)) runs.splice(i, 1);
        }
      }
      return { affected: 0 };
    },
  };

  const service = new ScheduledTaskService(
    { getRepository: async () => repository },
    {
      get: async () => storedConfig,
      update: async (_name, updater) => {
        storedConfig = updater(storedConfig);
        return storedConfig;
      },
    },
  );

  let releaseRun;
  let mode = 'success';
  const savedHooks = [];
  service.register({
    taskKey: 'demo.job',
    name: '示例任务',
    moduleName: '测试模块',
    modulePath: '/admin/demo',
    description: '用于验证调度引擎',
    defaultEnabled: false,
    defaultCron: '0 * * * *',
    resolveLegacyConfig: async () => ({ enabled: true, cron: '*/30 * * * *' }),
    onConfigSaved: async entry => { savedHooks.push(entry); },
    handler: async () => {
      if (releaseRun) await releaseRun;
      if (mode === 'error') throw new Error('上游失败 https://secret.example.com/path?token=abc Bearer secret-token');
      return { status: 'succeeded', summary: '处理 3 条记录' };
    },
  });

  // 1. 尚无 scheduled.tasks 时平滑推导历史配置。
  assert.deepEqual(await service.getTaskConfig('demo.job'), { enabled: true, cron: '*/30 * * * *' });

  // 2. 更新任务配置：合法校验、持久化、触发 onConfigSaved 并排程。
  await assert.rejects(() => service.updateTask('demo.job', { enabled: 'true', cron: '0 * * * *' }), /布尔值/);
  await assert.rejects(() => service.updateTask('demo.job', { enabled: true, cron: 'bad cron' }), /标准 5 位/);
  const updated = await service.updateTask('demo.job', { enabled: false, cron: '0 4 * * *' });
  assert.equal(updated.enabled, false);
  assert.equal(updated.cron, '0 4 * * *');
  assert.equal(updated.nextRunAt, null);
  assert.deepEqual(savedHooks, [{ enabled: false, cron: '0 4 * * *' }]);

  // 3. 关闭状态下仍可手动触发，运行中重复触发抛 409 冲突。
  let finishBlock;
  releaseRun = new Promise(resolve => { finishBlock = resolve; });
  const started = await service.triggerNow('demo.job');
  assert.equal(started.status, 'running');
  await assert.rejects(() => service.triggerNow('demo.job'), /正在执行中/);
  finishBlock();
  releaseRun = undefined;
  await delay(20);

  const overview = await service.listTasks();
  assert.equal(overview.summary.total, 1);
  assert.equal(overview.tasks[0].running, false);
  assert.equal(overview.tasks[0].lastRun.status, 'succeeded');
  assert.equal(overview.tasks[0].lastRun.summary, '处理 3 条记录');

  // 4. 失败异常脱敏（不包含 URL 与 Bearer Token）。
  mode = 'error';
  await service.triggerNow('demo.job');
  await delay(20);
  const failedRuns = await service.listRuns('demo.job', 0, 10, 'failed');
  assert.equal(failedRuns.total, 1);
  assert.equal(failedRuns.items[0].errorMessage.includes('secret.example.com'), false);
  assert.equal(failedRuns.items[0].errorMessage.includes('secret-token'), false);

  // 5. 启动恢复残留 running 记录。
  runs.push({
    id: 'orphan-run',
    taskKey: 'demo.job',
    triggerSource: 'scheduled',
    status: 'running',
    startedAt: new Date(Date.now() - 10_000),
    finishedAt: null,
    durationMs: null,
    summary: null,
    errorMessage: null,
  });
  assert.equal(await service.recoverInterruptedRuns(), 1);
  assert.equal(runs.find(r => r.id === 'orphan-run').status, 'failed');

  // 6. 裁剪 7 天前记录及超过 200 条的旧记录。
  runs.length = 0;
  const now = new Date();
  runs.push({
    id: 'expired-8d',
    taskKey: 'demo.job',
    triggerSource: 'scheduled',
    status: 'succeeded',
    startedAt: new Date(now.getTime() - 8 * 86_400_000),
    finishedAt: new Date(now.getTime() - 8 * 86_400_000),
    durationMs: 10,
    summary: 'old',
    errorMessage: null,
  });
  for (let i = 0; i < 205; i++) {
    const t = new Date(now.getTime() - i * 1_000);
    runs.push({
      id: `recent-${String(i).padStart(3, '0')}`,
      taskKey: 'demo.job',
      triggerSource: 'scheduled',
      status: 'succeeded',
      startedAt: t,
      finishedAt: t,
      durationMs: 5,
      summary: 'ok',
      errorMessage: null,
    });
  }
  await service.pruneRuns('demo.job', now);
  assert.equal(runs.some(r => r.id === 'expired-8d'), false);
  assert.equal(runs.length, 200);
  assert.equal(runs.some(r => r.id === 'recent-000'), true);
  assert.equal(runs.some(r => r.id === 'recent-204'), false);

  // 7. 启用后挂载定时器，关闭服务时全部清理。
  await service.updateTask('demo.job', { enabled: true, cron: '*/10 * * * *' });
  assert.equal(service.timers.has('demo.job'), true);
  service.onApplicationShutdown();
  assert.equal(service.timers.size, 0);
});

test('all 4 business scheduled tasks register cleanly, migrate legacy settings, sync switches, and produce structured summaries', async () => {
  const configStore = new Map([
    ['rss.download', { enabled: true, scanIntervalMinutes: 30, retentionCleanupEnabled: true, retentionCheckTime: '04:15', syncFallbackEnabled: false }],
    ['media.recognition', { refreshWaitSeconds: 30, scheduledCheckEnabled: true, scheduledCheckIntervalMinutes: 60 }],
  ]);
  // 模拟真实 SystemConfigService.update 契约：表行不存在且未提供 initial 时抛「服务配置不存在」。
  const configs = {
    get: async name => configStore.get(name) ?? null,
    update: async (name, updater, initial) => {
      if (!configStore.has(name)) {
        if (initial === undefined) throw new Error('服务配置不存在');
        configStore.set(name, initial);
      }
      const next = updater(configStore.get(name));
      configStore.set(name, next);
      return next;
    },
  };
  const runs = [];
  const runRepo = {
    insert: async row => { runs.push({ ...row }); },
    update: async (criteria, patch) => {
      for (const row of runs) if (row.id === criteria.id) Object.assign(row, patch);
      return { affected: 1 };
    },
    findOne: async ({ where }) => runs.filter(r => r.taskKey === where.taskKey).sort((a, b) => b.startedAt - a.startedAt)[0] ?? null,
    find: async () => [],
    count: async () => 0,
    delete: async () => ({ affected: 0 }),
  };
  const database = {
    withAdvisoryLock: async (_key, work) => work(),
    getRepository: async entity => {
      if (entity?.name === 'ScheduledTaskRun') return runRepo;
      return {
        find: async () => [],
        createQueryBuilder: () => ({}),
      };
    },
  };
  const scheduler = new ScheduledTaskService(database, configs);

  const scanService = new RssDownloadScanService(
    configs,
    { scan: async () => ({ processed: 5, queued: 2, failed: 0 }) },
    scheduler,
  );
  const retentionService = new RssMediaRetentionService(
    database,
    configs,
    { snapshot: async () => ({ settings: configStore.get('rss.download') }) },
    {},
    {},
    {},
    {},
    undefined,
    scheduler,
  );
  const recognitionSchedule = new MediaRecognitionScheduleService(
    database,
    {
      connect: async () => ({
        libraries: async () => [{ id: 'a'.repeat(32), name: 'Movies', mediaType: 'movie', locations: ['/movies'] }],
      }),
    },
    {
      settings: async () => configStore.get('media.recognition'),
      checkScheduled: async () => ({
        id: 't1', libraryId: 'a'.repeat(32), trigger: 'scheduled', status: 'completed',
        registered: 2, recognized: 1, retry: 0, removed: 0,
      }),
    },
    scheduler,
    configs,
  );
  const syncService = new RssDownloadSyncService(
    database,
    { evaluate: async () => ['0', []] },
    { connect: async () => ({ torrents: async () => [] }) },
    configs,
    {},
    {},
    { runOnce: async () => {} },
    undefined,
    scheduler,
  );

  scanService.onModuleInit();
  retentionService.onModuleInit();
  recognitionSchedule.onModuleInit();
  syncService.onModuleInit();

  const overview = await scheduler.listTasks();
  assert.deepEqual(
    overview.tasks.map(t => [t.taskKey, t.enabled, t.cron]),
    [
      ['rss.scan', true, '*/30 * * * *'],
      ['rss.retention', true, '15 4 * * *'],
      ['media.recognition', true, '0 * * * *'],
      ['rss.sync_fallback', false, '*/5 * * * *'],
    ],
  );

  // 关闭 rss.scan 应联动关闭 rss.download.enabled，并使手动扫描返回 skipped。
  await scheduler.updateTask('rss.scan', { enabled: false, cron: '*/15 * * * *' });
  assert.equal(configStore.get('rss.download').enabled, false);
  await scheduler.triggerNow('rss.scan');
  await delay(20);
  assert.equal(runs.find(r => r.taskKey === 'rss.scan').status, 'skipped');

  // 开启 rss.scan 联动开启 rss.download.enabled 后手动触发返回处理摘要。
  await scheduler.updateTask('rss.scan', { enabled: true, cron: '*/15 * * * *' });
  assert.equal(configStore.get('rss.download').enabled, true);
  await scheduler.triggerNow('rss.scan');
  await delay(20);
  const lastScan = runs.filter(r => r.taskKey === 'rss.scan').at(-1);
  assert.equal(lastScan.status, 'succeeded');
  assert.match(lastScan.summary, /处理 5 篇，入队 2 条/);

  // 即使 rss.retention 和 rss.sync_fallback 开关关闭，手动立即执行仍可执行并返回摘要。
  await scheduler.updateTask('rss.retention', { enabled: false, cron: '0 3 * * *' });
  assert.equal(configStore.get('rss.download').retentionCleanupEnabled, false);
  await scheduler.triggerNow('rss.retention');
  await scheduler.triggerNow('rss.sync_fallback');
  await scheduler.triggerNow('media.recognition');
  await delay(30);

  assert.equal(runs.find(r => r.taskKey === 'rss.retention').status, 'succeeded');
  assert.equal(runs.find(r => r.taskKey === 'rss.sync_fallback').status, 'succeeded');
  const recRun = runs.find(r => r.taskKey === 'media.recognition');
  assert.equal(recRun.status, 'succeeded');
  assert.match(recRun.summary, /巡检 1\/1 个媒体库，新登记 2，已识别 1/);

  // 全新空库（rss.download 与 media.recognition 均不存在）时保存定时任务仍能自动初始化配置行。
  configStore.clear();
  await scheduler.updateTask('media.recognition', { enabled: true, cron: '*/5 * * * *' });
  await scheduler.updateTask('rss.scan', { enabled: true, cron: '*/15 * * * *' });
  await scheduler.syncTaskEnabled('rss.scan', false);
  assert.equal(configStore.get('scheduled.tasks')['media.recognition'].cron, '*/5 * * * *');
  assert.equal(configStore.get('media.recognition').scheduledCheckEnabled, true);
  assert.equal(configStore.get('rss.download').enabled, true);
  assert.equal(configStore.get('scheduled.tasks')['rss.scan'].enabled, false);

  scheduler.onApplicationShutdown();
});

test('ScheduledTasksController enforces admin auth, CSRF header, cron preview validation, and run history endpoints', async t => {
  const adminToken = 's'.repeat(43);
  let storedConfig = {};
  const runs = [];
  const runRepo = {
    insert: async row => { runs.push({ ...row }); },
    update: async (criteria, patch) => {
      for (const row of runs) if (row.id === criteria.id) Object.assign(row, patch);
      return { affected: 1 };
    },
    findOne: async ({ where }) => runs.filter(r => r.taskKey === where.taskKey).sort((a, b) => b.startedAt - a.startedAt)[0] ?? null,
    findAndCount: async ({ where, skip = 0, take = 20 }) => {
      const matched = runs
        .filter(r => (!where.taskKey || r.taskKey === where.taskKey) && (!where.status || r.status === where.status))
        .sort((a, b) => b.startedAt - a.startedAt);
      return [matched.slice(skip, skip + take), matched.length];
    },
    find: async () => [],
    count: async () => 0,
    delete: async () => ({ affected: 0 }),
  };
  const taskService = new ScheduledTaskService(
    { getRepository: async () => runRepo },
    {
      get: async () => storedConfig,
      update: async (_name, updater) => { storedConfig = updater(storedConfig); return storedConfig; },
    },
  );
  taskService.register({
    taskKey: 'rss.scan',
    name: 'RSS 订阅扫描与匹配',
    moduleName: 'RSS 下载',
    modulePath: '/admin/rss-download',
    description: '测试扫描',
    defaultEnabled: true,
    defaultCron: '*/15 * * * *',
    handler: async () => ({ status: 'succeeded', summary: '扫描完成' }),
  });

  class TestScheduledTasksModule {}
  Module({
    controllers: [ScheduledTasksController],
    providers: [
      { provide: ScheduledTaskService, useValue: taskService },
      {
        provide: SessionService,
        useValue: {
          authenticate: async token => (token === adminToken ? { username: 'admin', expiresAt: Date.now() + 60_000 } : null),
          cookieName: () => 'z_media_workflow_session',
        },
      },
      { provide: APP_GUARD, useClass: AuthGuard },
      { provide: APP_INTERCEPTOR, useClass: ApiResponseInterceptor },
      { provide: APP_FILTER, useClass: ApiExceptionFilter },
    ],
  })(TestScheduledTasksModule);

  const app = await NestFactory.create(TestScheduledTasksModule, new ApiHttpAdapter(), { logger: false });
  app.setGlobalPrefix('api');
  await app.listen(0, '127.0.0.1');
  t.after(async () => {
    taskService.onApplicationShutdown();
    await app.close();
  });

  const base = (await app.getUrl()) + '/api/scheduled-tasks';
  async function api(path, method = 'GET', { token = adminToken, csrf = true, body } = {}) {
    const response = await fetch(base + path, {
      method,
      headers: {
        ...(token ? { Cookie: 'z_media_workflow_session=' + token } : {}),
        ...(method === 'GET' ? {} : { 'Content-Type': 'application/json', ...(csrf ? { 'X-Media-Workflow-Request': '1' } : {}) }),
      },
      body: method === 'GET' ? undefined : JSON.stringify(body ?? {}),
    });
    assert.equal(response.status, 200);
    return response.json();
  }

  assert.equal((await api('', 'GET', { token: null })).code, 1401);
  assert.equal((await api('/rss.scan', 'PUT', { csrf: false, body: { enabled: false, cron: '0 * * * *' } })).code, 1403);

  const listed = await api('');
  assert.equal(listed.code, 200);
  assert.equal(listed.data.summary.total, 1);
  assert.equal(listed.data.tasks[0].taskKey, 'rss.scan');

  const previewOk = await api('/cron/preview', 'POST', { body: { cron: '0 3 * * *', count: 3 } });
  assert.equal(previewOk.code, 200);
  assert.equal(previewOk.data.nextRuns.length, 3);
  assert.equal((await api('/cron/preview', 'POST', { body: { cron: '99 * * * *' } })).code, 1400);

  assert.equal((await api('/unknown.task', 'PUT', { body: { enabled: true, cron: '0 * * * *' } })).code, 1404);
  const updated = await api('/rss.scan', 'PUT', { body: { enabled: false, cron: '*/10 * * * *' } });
  assert.equal(updated.code, 200);
  assert.equal(updated.data.enabled, false);
  assert.equal(updated.data.cron, '*/10 * * * *');

  const triggered = await api('/rss.scan/run', 'POST', { body: {} });
  assert.equal(triggered.code, 200);
  assert.equal(triggered.data.status, 'running');
  await delay(20);

  const history = await api('/rss.scan/runs?offset=0&limit=10&status=succeeded');
  assert.equal(history.code, 200);
  assert.equal(history.data.total, 1);
  assert.equal(history.data.items[0].summary, '扫描完成');
  assert.equal((await api('/rss.scan/runs?status=invalid')).code, 1400);
});
