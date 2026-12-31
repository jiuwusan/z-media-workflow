const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { test } = require('node:test');
const { createConnection } = require('mysql2/promise');
const { DataSource } = require('typeorm');
const { databaseOptions } = require('../src/database/database-options');
const { RssDownloadCallbackController } = require('../src/controller/rss-download-callback.controller');
const { rssDownloadQueueLock } = require('../src/model/rss-download-queue.model');
const { RssDownloadRule } = require('../src/model/rss-download-rule.entity');
const { RssMedia } = require('../src/model/rss-media.entity');
const { RssMediaRecord } = require('../src/model/rss-media-record.entity');
const { DatabaseService } = require('../src/service/database.service');
const { RedisService } = require('../src/service/redis.service');
const { RssDownloadQueueService } = require('../src/service/rss-download-queue.service');
const { RssDownloadSyncService } = require('../src/service/rss-download-sync.service');
const { RssRedisQueueService } = require('../src/service/rss-redis-queue.service');

test('callback validates its independent token and preserves the original qBittorrent category', async () => {
  const callbackToken = randomUUID();
  const calls = [];
  const received = [];
  const controller = new RssDownloadCallbackController(
    { receive: async event => { calls.push(event); return { accepted: true }; } },
    { callbackToken: async () => callbackToken,
      recordReceipt: async event => { received.push(event); } });
  const event = { event: 'added', torrentHash: 'A'.repeat(40), category: '分集' };
  const token = 'Bearer ' + callbackToken;
  await assert.rejects(() => controller.receive('Bearer wrong', event, 'application/json'), /令牌/);
  await assert.rejects(() => controller.receive(token, { ...event, torrentHash: 'invalid' }, 'application/json'), /参数/);
  await controller.receive(token, event, 'application/json');
  assert.deepEqual(calls, [{ ...event, torrentHash: 'a'.repeat(40) }]);
  assert.deepEqual(received, ['added']);
});

test('Redis queue handles early callbacks, prioritizes direct hashes, and only imports original categories', {
  skip: process.env.RSS_QUEUE_INTEGRATION_TEST !== '1' && 'Run with isolated MariaDB and Redis using RSS_QUEUE_INTEGRATION_TEST=1',
}, async () => {
  const options = databaseOptions();
  const database = 'rss_integration_test_' + randomUUID().replaceAll('-', '');
  const holder = await createConnection({ host: options.host, port: options.port, user: options.username,
    password: options.password, connectTimeout: 3000 });
  const dataSource = new DataSource({ ...options, database });
  const originalRedisSchema = process.env.MARIADB_DATABASE;
  process.env.MARIADB_DATABASE = database;
  const redis = new RedisService();
  if (originalRedisSchema === undefined) delete process.env.MARIADB_DATABASE;
  else process.env.MARIADB_DATABASE = originalRedisSchema;
  const keysUsed = new Set();
  const cache = { evaluate: (script, keys, args) => {
    keys.forEach(key => keysUsed.add(key));
    return redis.evaluate(script, keys, args);
  } };
  const delivery = { queue: new RssRedisQueueService(cache) };
  const tasks = new Map();
  const fileLists = new Map();
  const completedSeasons = [];
  const settings = { enabled: true, queueAddIntervalSeconds: 0 };
  const configs = { get: async () => settings };
  const qb = {
    clientKey: 'test-client',
    torrents: async ({ hashes, tag } = {}) => [...tasks.values()].filter(task =>
      (!hashes || hashes.split('|').includes(task.hash)) && (!tag || task.tags.includes(tag))),
    files: async hash => fileLists.get(hash) ?? [],
    categories: async () => ['episodes', 'seasons'],
    addMode: async () => 'stopped',
    add: async (_url, _category, tag) => {
      assert.match(tag, /^rss-/);
      return 'c'.repeat(40);
    },
  };
  const recognition = { inspect: async title => {
    assert.match(title, /^Example Season 1/);
    return {
      mediaType: 'series',
      name: 'Example',
      nameZh: null,
      seasonNumber: '01',
      releaseYear: '2026',
      episodes: '',
      isSeasonPackCandidate: true,
      parseStatus: 'parsed',
      parseError: null,
    };
  } };
  const databaseService = new DatabaseService(dataSource);
  const sync = new RssDownloadSyncService(databaseService, cache, { connect: async () => qb },
    configs, delivery, recognition, { runOnce: async id => { completedSeasons.push(id); } });
  let created = false;
  try {
    await holder.query('CREATE DATABASE `' + database + '`');
    created = true;
    await dataSource.initialize();
    await dataSource.runMigrations();
    const [{ legacy_columns: legacyColumns }] = await dataSource.query(`
      SELECT COUNT(*) AS legacy_columns FROM information_schema.columns
      WHERE table_schema = DATABASE() AND table_name = 'rss_downloads'
        AND column_name IN ('torrent_hash_id', 'queue_order', 'queue_status', 'queue_state',
          'queue_add_requested_at', 'next_queue_attempt_at', 'queue_message', 'rule_id', 'qb_category')`);
    assert.equal(Number(legacyColumns), 0);
    const defaultRuleId = randomUUID();
    await dataSource.getRepository(RssDownloadRule).insert({
      id: defaultRuleId,
      name: '默认剧集规则',
      enabled: true,
      sortOrder: 10,
      jellyfinLibraryId: 'a'.repeat(32),
      jellyfinLibraryName: '剧集',
      jellyfinLibraryType: 'series',
      resourceTypes: ['series'],
      feeds: [{ uid: 'feed-1', name: 'Feed' }],
      qbCategory: 'seasons',
      selectedOptions: { resolution: ['1080p'] },
      requiredKeywords: [],
      blockedWords: [],
      minReleaseYear: null,
      varietyMode: 'candidate',
      retentionDays: 60,
    });
    const mediaId = randomUUID();
    const rssId = randomUUID();
    const directId = randomUUID();
    const mediaCreatedAt = new Date('2026-01-01T01:00:00Z');
    await dataSource.getRepository(RssMedia).insert({ id: mediaId, ruleId: defaultRuleId, name: 'Example', seasonNumber: '01', releaseYear: '2026',
      createdAt: mediaCreatedAt });
    const records = dataSource.getRepository(RssMediaRecord);
    await records.insert({ id: rssId, mediaId, type: 'episode', episodes: '04', rssName: 'Feed',
      torrentURL: 'https://example.invalid/1', reason: 'RSS', status: 'submitting' });
    await records.insert({ id: directId, mediaId, type: 'episode', episodes: '05', rssName: 'Feed',
      torrentURL: 'https://example.invalid/2', reason: 'RSS', status: 'pending' });
    const rssHash = 'a'.repeat(40);
    tasks.set(rssHash, { hash: rssHash, category: 'seasons', tags: ['rss-' + rssId], state: 'stoppedDL', progress: 0 });
    await databaseService.withAdvisoryLock(rssDownloadQueueLock, async () => {
      await sync.receive({ event: 'added', torrentHash: rssHash, category: 'seasons' });
      await sync.consumeEvents();
      assert.equal((await records.findOneBy({ id: rssId })).torrentHash, null);
    });
    await sync.consumeEvents();
    assert.equal((await records.findOneBy({ id: rssId })).torrentHash, rssHash);
    const callbackCheck = await delivery.queue.view(rssId);
    assert.equal(callbackCheck.nextAttemptAt.getTime(), (await delivery.queue.fileCheckWindow(rssId)).firstCheckAt);
    await sync.onEvent({ event: 'added', torrentHash: rssHash, category: 'seasons' });
    assert.deepEqual(await delivery.queue.view(rssId), callbackCheck);
    await delivery.queue.discard(rssId);

    await delivery.queue.enqueue(directId);
    const queue = new RssDownloadQueueService(databaseService, configs, { snapshot: async () => ({ settings, options: [] }) },
      { connect: async () => qb }, {}, delivery);
    assert.equal(await queue.runOnce(), true);
    const direct = await records.findOne({ where: { id: directId }, select: { id: true, torrentHash: true, status: true } });
    assert.equal(direct.torrentHash, 'c'.repeat(40));
    assert.equal(direct.status, 'submitting');
    const directCheck = await delivery.queue.view(directId);
    assert.equal(directCheck.phase, 'files');
    assert.ok(directCheck.nextAttemptAt.getTime() >= (await delivery.queue.fileCheckWindow(directId)).firstCheckAt);
    assert.equal(await queue.runOnce(), false);

    const delayedId = randomUUID();
    const delayedHash = 'd'.repeat(40);
    await records.insert({ id: delayedId, mediaId, type: 'episode', episodes: '08', rssName: 'Feed',
      torrentURL: 'https://example.invalid/delayed', reason: 'RSS', status: 'submitting' });
    tasks.set(delayedHash, { hash: delayedHash, category: 'episodes', tags: ['rss-' + delayedId], state: 'stoppedDL', progress: 0 });
    await sync.compensate();
    assert.equal((await records.findOneBy({ id: delayedId })).torrentHash, null);
    settings.syncFallbackEnabled = true;
    await sync.compensate();
    assert.equal((await records.findOneBy({ id: delayedId })).torrentHash, delayedHash);

    const partialManualHash = 'e'.repeat(40);
    tasks.set(partialManualHash, { hash: partialManualHash, category: 'seasons', tags: [], state: 'downloading', progress: 0.5,
      contentPath: '/downloads/Example Season 1 Partial' });
    await sync.onEvent({ event: 'added', torrentHash: partialManualHash, category: 'seasons' });
    fileLists.set(partialManualHash, [
      { index: 1, name: 'Example.S01E06.mkv', priority: 0, progress: 0 },
      { index: 2, name: 'Example.S01E07.mkv', priority: 1, progress: 1 },
    ]);
    tasks.get(partialManualHash).progress = 1;
    await sync.onEvent({ event: 'completed', torrentHash: partialManualHash });
    const importedPartial = await records.findOne({ where: { torrentHash: partialManualHash },
      select: { id: true, type: true, source: true, status: true, episodes: true, torrentFiles: true },
    });
    // 单分类下取消部分正片（补单集）时，强制降级为 episode，绝不触发整季替换清理或误标完结
    assert.deepEqual(
      [importedPartial.type, importedPartial.source, importedPartial.status, importedPartial.episodes, importedPartial.torrentFiles],
      ['episode', 'manual', 'completed', '07', [2]],
    );
    assert.deepEqual(completedSeasons, []);
    assert.equal((await dataSource.getRepository(RssMedia).findOneBy({ id: mediaId })).endedAt, null);

    const manualHash = 'b'.repeat(40);
    tasks.set(manualHash, { hash: manualHash, category: 'seasons', tags: [], state: 'downloading', progress: 0.5,
      contentPath: '/downloads/Example Season 1' });
    // The current category has changed. A late completion alone must never admit this task.
    assert.deepEqual(await sync.onEvent({ event: 'added', torrentHash: manualHash, category: '' }), { accepted: false });
    assert.deepEqual(await sync.onEvent({ event: 'completed', torrentHash: manualHash }), { accepted: false });
    await sync.onEvent({ event: 'added', torrentHash: manualHash, category: 'seasons' });
    assert.equal(await records.countBy({ torrentHash: manualHash }), 0);
    fileLists.set(manualHash, [
      { index: 1, name: 'Example.S01E06.mkv', priority: 1, progress: 1 },
      { index: 2, name: 'Example.S01E07.mkv', priority: 1, progress: 1 },
    ]);
    tasks.get(manualHash).progress = 1;
    await sync.onEvent({ event: 'completed', torrentHash: manualHash });
    const imported = await records.findOne({ where: { torrentHash: manualHash },
      select: { id: true, type: true, rssName: true, torrentURL: true, source: true, status: true, episodes: true, torrentFiles: true,
        createdAt: true },
    });
    assert.deepEqual([imported.type, imported.rssName, imported.torrentURL, imported.source, imported.status, imported.episodes, imported.torrentFiles],
      ['season', null, null, 'manual', 'completed', '06,07', [1, 2]]);
    assert.deepEqual(completedSeasons, [imported.id]);
    const media = await dataSource.getRepository(RssMedia).findOneBy({ id: mediaId });
    assert.equal(media.createdAt.getTime(), mediaCreatedAt.getTime());
    assert.equal(media.endedAt.getTime(), imported.createdAt.getTime());
    await sync.onEvent({ event: 'added', torrentHash: manualHash, category: 'seasons' });
    assert.equal(await records.countBy({ torrentHash: manualHash }), 1);
    assert.deepEqual(completedSeasons, [imported.id]);

  } finally {
    try {
      if (dataSource.isInitialized) await dataSource.destroy();
      if (created) await holder.query('DROP DATABASE `' + database + '`');
      await Promise.all([...keysUsed].map(key => redis.delete(key)));
    } finally {
      await holder.end();
      redis.onApplicationShutdown();
    }
  }
});
