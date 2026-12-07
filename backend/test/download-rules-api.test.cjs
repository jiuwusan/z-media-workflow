const assert = require('node:assert/strict');
const { after, before, test } = require('node:test');

let app;
let base;
let completed;
let mediaCompleted;
const calls = [];
const token = 'offline-completion-token';
const hash = 'a'.repeat(40);
const rule = {
  name: 'RSS test', enabled: false, mode: 'regex', include: '', exclude: '',
  sources: ['fixture'], episodeCategory: 'series', seasonCategory: 'complete',
};

before(async () => {
  Object.assign(process.env, {
    MYSQL_USER: 'offline-test', MYSQL_PASSWORD: 'offline-test', MYSQL_DATABASE: 'offline_test',
    REDIS_URL: 'redis://127.0.0.1:6379', DOWNLOAD_COMPLETION_TOKEN: token,
  });
  const { Test } = require('@nestjs/testing');
  const { DataSource } = require('typeorm');
  const { AppModule } = require('../dist/app.module');
  const { RedisConnection } = require('../dist/persistence/redis.connection');
  const { DownloadRulesService } = require('../dist/service/download-rules.service');
  const { DownloadSchedulerService } = require('../dist/service/download-scheduler.service');
  const { MediaWorkflowService } = require('../dist/service/media-workflow.service');
  const { WorkflowTaskService } = require('../dist/service/workflow-task.service');
  const module = await Test.createTestingModule({ imports: [AppModule] })
    .overrideProvider(DataSource).useValue({ isInitialized: true, destroy: async () => {} })
    .overrideProvider(RedisConnection).useValue({ client: { withCommandOptions() { return this; }, get: async () => '1' } })
    .overrideProvider(DownloadSchedulerService).useValue({})
    .overrideProvider(WorkflowTaskService).useValue({})
    .overrideProvider(MediaWorkflowService).useValue({ async queueCompleted(value) { mediaCompleted = value; } })
    .overrideProvider(DownloadRulesService).useValue({
      async save(value) { calls.push(value); },
      async list() { return { rules: [] }; },
      async onTorrentCompleted(value) { completed = value; },
    })
    .compile();
  app = module.createNestApplication({ logger: false });
  await app.listen(0, '127.0.0.1');
  base = await app.getUrl() + '/download-rules';
});

after(() => app?.close());

test('rules require administrator sessions, validate inputs and preserve regex line numbers', async () => {
  assert.equal((await fetch(base)).status, 401);
  const cookie = 'zmw_session=' + 'a'.repeat(64);
  const list = await fetch(base, { headers: { cookie } });
  assert.equal(list.headers.get('cache-control'), 'no-store');
  const post = body => fetch(base, {
    method: 'POST', headers: { cookie, 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
  const invalid = await post({ ...rule, include: '\n\n[' });
  assert.equal(invalid.status, 400);
  assert.match((await invalid.json()).message, /第 3 行/);
  assert.equal((await post(rule)).status, 204);
  assert.deepEqual(calls, [rule]);
});

test('completion callback uses independent credentials and validates the torrent ID', async () => {
  const send = (secret, value = hash) => fetch(base + '/completed', {
    method: 'POST', headers: { Authorization: 'Bearer ' + secret, 'Content-Type': 'application/json' },
    body: JSON.stringify({ hash: value }),
  });
  assert.equal((await send('invalid')).status, 401);
  assert.equal((await send(token, 'untrusted')).status, 400);
  assert.equal(completed, undefined);
  assert.equal((await send(token, hash.toUpperCase())).status, 204);
  assert.equal(completed, hash);
  assert.equal(mediaCompleted, hash);
});
