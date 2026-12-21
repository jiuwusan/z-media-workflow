const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { createServer } = require('node:http');
const { test } = require('node:test');
const { notificationIntegrationName } = require('../src/model/notification-integration.model');
const { RssMediaRecord } = require('../src/model/rss-media-record.entity');
const { MediaRecognitionCompletionService } = require('../src/service/media-recognition-completion.service');
const { MediaRecognitionService } = require('../src/service/media-recognition.service');
const { MessageNotificationService } = require('../src/service/message-notification.service');
const { RedisService } = require('../src/service/redis.service');
const { RssDownloadQueueService } = require('../src/service/rss-download-queue.service');
const { RssDownloadReplacementService } = require('../src/service/rss-download-replacement.service');
const { RssMediaRetentionService } = require('../src/service/rss-media-retention.service');
const { rssAddUnconfirmedReason, WorkflowNotificationService } = require('../src/service/workflow-notification.service');
const { mediaRecognitionLibraryLock } = require('../src/util/media-completion-queue');
const { rssNotificationConfigName } = require('../src/util/rss-notification');

test('download, completed import, recognition and cleanup emit alerts after recording their outcomes', async () => {
  const reports = [];
  const alerts = { report: async alert => reports.push(alert) };
  const repository = { update: async () => ({ affected: 1 }) };
  const queue = new RssDownloadQueueService({}, {}, {}, {}, {}, { queue: { renew: async () => true } }, alerts);
  const row = { id: 'download-id', status: 'submitting', media: { nameZh: '圆月弯刀' } };
  await queue.finish(repository, row, {}, 'needs_review', '无法确认文件清单');
  assert.equal(row.status, 'needs_review');
  await queue.finish(repository, row, {}, 'completed', null);

  let managed = null;
  const completions = new MediaRecognitionCompletionService({ evaluate: async () => 1 }, {
    getRepository: async () => ({ findOne: async () => managed }),
  }, {}, {}, { markCompletionFailed: async () => {} }, alerts);
  const job = { torrentHash: 'hash', subject: '铁血大旗门' };
  await completions.finish(job, 'skipped', '未匹配媒体库');
  managed = { title: '铁血大旗门发布名', media: { nameZh: '铁血大旗门' } };
  await completions.finish(job, 'skipped', '未匹配媒体库');
  await completions.finish(job, 'failed', '刷新重试耗尽');
  await completions.finish(job, 'completed', null);

  const recognition = new MediaRecognitionService({}, { getRepository: async () => repository }, {}, {}, {}, alerts);
  recognition.saveTask = async () => {};
  recognition.identify = async () => ({ status: 'retry', parsedName: '识别中的作品', message: '没有可用候选' });
  await recognition.recognizeBatch({ id: 'movie-library', name: '电影库', mediaType: 'movie' }, {
    mediaPaths: async () => new Map([['item-id', '/films/Film.mkv']]),
  }, { id: 'run', retry: 0, removed: 0 }, [{ jellyfinItemId: 'item-id', status: 'pending', selectedCandidate: null }]);

  const replacement = new RssDownloadReplacementService({}, {}, {}, {}, { save: async () => {} }, alerts);
  const season = { id: 'season-id', type: 'season', media: { nameZh: '圆月弯刀' } };
  const old = { id: 'episode-id', type: 'episode', episodes: '03' };
  const states = new Map();
  await replacement.save(states, old, { kind: 'episode', seasonId: season.id, status: 'waiting', reason: '正常等待' }, season);
  await replacement.save(states, old, { kind: 'episode', seasonId: season.id, status: 'retained', reason: '路径重叠，保留旧任务' }, season);

  const retention = new RssMediaRetentionService({}, {}, {}, {}, {}, {}, {}, alerts);
  const media = { id: 'media-id', nameZh: '铁血大旗门', seasonNumber: '01', cleanupNote: null };
  await retention.saveCleanupNote(repository, media, 'qBittorrent 暂不可用', false);
  assert.equal(reports.length, 5);
  await retention.saveCleanupNote(repository, media, 'qBittorrent 暂不可用', false);

  assert.deepEqual(reports.map(({ kind, subject, reason }) => [kind, subject, reason]), [
    ['download', '圆月弯刀', '无法确认文件清单'],
    ['import', '铁血大旗门', '未匹配媒体库'],
    ['import', '铁血大旗门', '刷新重试耗尽'],
    ['recognition', '识别中的作品', '没有可用候选'],
    ['replacement', '圆月弯刀（第 03 集）', '路径重叠，保留旧任务'],
    ['retention', '铁血大旗门（S01）', 'qBittorrent 暂不可用'],
  ]);
});

test('real Redis deduplicates workflow alerts and batches recognition per library against a local webhook', {
  skip: process.env.WORKFLOW_NOTIFICATION_REDIS_TEST !== '1' && 'Run with isolated local Redis using WORKFLOW_NOTIFICATION_REDIS_TEST=1',
}, async t => {
  process.env.REDIS_HOST = '127.0.0.1';
  process.env.REDIS_PORT = process.env.WORKFLOW_TEST_REDIS_PORT || '16379';
  process.env.REDIS_PASSWORD = '';
  process.env.MARIADB_DATABASE = `workflow-notification-test-${randomUUID()}`;
  const received = [];
  const localKey = 'zwh_' + 'x'.repeat(43);
  let failSend = false;
  const server = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    received.push({ path: req.url, auth: req.headers.authorization, ...JSON.parse(body) });
    if (failSend) { res.writeHead(503).end(); return; }
    res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ code: 200,
      data: { attempted: 1, succeeded: 1, results: [{ channel: 'local stub', type: 'feishu', ok: true }] } }));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const redis = new RedisService();
  t.after(async () => {
    for (const key of ['pending', 'due', 'attempted']) await redis.delete('workflow-alerts:' + key);
    await redis.delete(mediaRecognitionLibraryLock('shows'));
    redis.onApplicationShutdown();
  });
  await redis.ping();

  const configs = { get: async name => name === notificationIntegrationName
    ? { baseUrl: 'http://127.0.0.1:' + server.address().port, apiKey: localKey }
    : name === rssNotificationConfigName ? { manualOrigin: 'http://127.0.0.1:31349' } : null };
  const retryRows = [
    { jellyfinLibraryId: 'shows', jellyfinItemId: '1', status: 'retry', message: '无确定候选' },
    { jellyfinLibraryId: 'shows', jellyfinItemId: '2', status: 'retry', message: '确认超时' },
    { jellyfinLibraryId: 'movies', jellyfinItemId: '3', status: 'retry', message: 'Jellyfin 拒绝提交' },
  ];
  const database = { getRepository: async entity => ({ findBy: async () => entity === RssMediaRecord
    ? [{ id: 'bound', status: 'submitting', torrentHash: 'bound-hash' }, { id: 'unbound', status: 'submitting', torrentHash: null }]
    : retryRows.filter(row => row.status === 'retry') }) };
  const service = new WorkflowNotificationService(redis, database, configs, new MessageNotificationService(configs));
  const download = { kind: 'download', id: 'failed', subject: '圆月弯刀', reason: '无法核对选集' };
  const unbound = { ...download, id: 'unbound', subject: '等待回调的任务', reason: rssAddUnconfirmedReason, awaitingAdd: true };
  await Promise.all([service.report(download), service.report(download), service.report(unbound),
    service.report({ ...unbound, id: 'bound' }), service.report({ ...unbound, id: 'not-due' }, 60_000),
    service.report({ kind: 'import', id: 'import', subject: '下载完成的作品', reason: '未匹配媒体库' }),
    service.report({ kind: 'replacement', id: 'episode', group: 'season', subject: '全集 第 3 集', reason: '无法确认删除' }),
    service.report({ kind: 'retention', id: 'retention', subject: '已完结作品', reason: '部分 Jellyfin 媒体删除失败' }),
    ...retryRows.map(row => service.report({ kind: 'recognition', group: row.jellyfinLibraryId, id: row.jellyfinItemId,
      groupName: row.jellyfinLibraryId === 'shows' ? '剧集库' : '电影库', subject: '作品 ' + row.jellyfinItemId, reason: row.message })),
    service.report({ kind: 'recognition', group: 'shows', id: 'resolved', subject: '已解决的作品', reason: '旧原因' }),
  ]);
  await redis.set(mediaRecognitionLibraryLock('shows'), 'checking');
  await Promise.all([service.runOnce(), service.runOnce()]);
  assert.equal(received.length, 6);
  assert.ok(received.every(message => message.path === '/api/v1/notify' && message.auth === `Bearer ${localKey}`));
  assert.equal(received.filter(message => message.content.includes('等待回调的任务')).length, 1);
  assert.ok(received.some(message => message.content.includes('圆月弯刀') && message.content.includes('无法核对选集')
    && message.content.includes('http://127.0.0.1:31349/admin/rss-download')));
  assert.ok(received.some(message => message.content.includes('作品 3') && message.content.includes('电影库')));
  assert.ok(received.every(message => !message.content.includes('作品 1') && !message.content.includes('已解决的作品')));

  await redis.delete(mediaRecognitionLibraryLock('shows'));
  await service.runOnce();
  assert.equal(received.length, 7);
  assert.match(received[6].content, /剧集库[\s\S]*作品 [12][\s\S]*作品 [12]/u);
  assert.match(received[6].content, /\/admin\/media-recognition/u);
  assert.doesNotMatch(received[6].content, /已解决的作品/u);
  await service.report(download);
  await service.runOnce();
  assert.equal(received.length, 7);

  failSend = true;
  const newReason = { ...download, reason: '新增其他原因' };
  await service.report(newReason);
  await service.runOnce();
  await service.report(newReason);
  await service.runOnce();
  assert.equal(received.length, 8);
});
