const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { test } = require('node:test');
const { MediaRecognitionCompletionService } = require('../src/service/media-recognition-completion.service');
const { RedisService } = require('../src/service/redis.service');
const { RssDownloadSyncService } = require('../src/service/rss-download-sync.service');
const { libraryForSavePath, completedContentPath, relatedMediaPath } = require('../src/util/media-completion-path');
const { completionDueKey, completionJobsKey, completionHistoryKey, completionDoneKey } = require('../src/util/media-completion-queue');

const shows = { id: 'a'.repeat(32), name: 'Shows', mediaType: 'series', locations: ['/Media/series', '/Media/episodes'] };
const movies = { id: 'b'.repeat(32), name: 'Movies', mediaType: 'movie', locations: ['/Media/movies'] };

test('completion paths match complete directory segments and require a unique closest library', () => {
  const nested = { ...movies, locations: ['/Media/series/Films'] };
  assert.equal(libraryForSavePath([shows, nested], '/Media/series/Films/'), nested);
  assert.equal(libraryForSavePath([shows, movies], '/Media/movies-extra'), undefined);
  assert.equal(libraryForSavePath([shows, { ...movies, locations: ['/Media/series'] }], '/Media/series'), undefined);
  assert.equal(libraryForSavePath([{ ...shows, locations: ['D:\\TV'] }], 'd:/tv/New')?.id, shows.id);
  assert.equal(completedContentPath('/Media/episodes', '/Incomplete/episodes/Example'), '/Media/episodes/Example');
  assert.equal(completedContentPath('/Media/episodes', '/Media/episodes'), null);
  assert.equal(relatedMediaPath('/Media/series/Example/S01/E02.mkv', '/Media/series/Example'), true);
  assert.equal(relatedMediaPath('/Media/series/Example/S01/E02.mkv', '/Media/series/Example 2'), false);
});

test('only completed callbacks schedule a durable targeted refresh and resumed checks reuse the original due time', {
  skip: process.env.MEDIA_RECOGNITION_INTEGRATION_TEST !== '1' && 'Run with isolated Redis using MEDIA_RECOGNITION_INTEGRATION_TEST=1',
}, async t => {
  const previous = process.env.MARIADB_DATABASE;
  process.env.MARIADB_DATABASE = 'media_completion_test_' + randomUUID();
  const redis = new RedisService();
  if (previous === undefined) delete process.env.MARIADB_DATABASE;
  else process.env.MARIADB_DATABASE = previous;
  const inbox = 'rss-download:callback-inbox';
  const tvHash = '1'.repeat(40), movieHash = '2'.repeat(40), noLibraryHash = '3'.repeat(40), missingItemHash = '4'.repeat(40);
  t.after(async () => {
    try { await Promise.all([inbox, completionDueKey, completionJobsKey, completionHistoryKey,
      ...[tvHash, movieHash, noLibraryHash, missingItemHash].map(hash => completionDoneKey + hash)].map(key => redis.delete(key))); }
    finally { redis.onApplicationShutdown(); }
  });
  const tasks = new Map([
    [tvHash, { hash: tvHash, progress: 1, category: 'episodes', savePath: '/Media/episodes', contentPath: '/Incomplete/episodes/Example' }],
    [movieHash, { hash: movieHash, progress: 1, category: 'another-category', savePath: '/Media/movies/Arrival', contentPath: '/Media/movies/Arrival/Arrival.mkv' }],
    [noLibraryHash, { hash: noLibraryHash, progress: 1, category: 'movies', savePath: '/Other/movies', contentPath: '/Other/movies/Film.mkv' }],
    [missingItemHash, { hash: missingItemHash, progress: 1, category: 'movies', savePath: '/Media/movies', contentPath: '/Media/movies/Missing.mkv' }],
  ]);
  const calls = { refreshes: [], checks: [], waits: [], pages: [] };
  const tvItem = { id: 'c'.repeat(32), path: '/Media/episodes/Example', addedAt: '2019-01-01T00:00:00.0000000Z' };
  const movieItem = { id: 'd'.repeat(32), path: '/Media/movies/Arrival/Arrival.mkv', addedAt: tvItem.addedAt };
  let exposeTv = false;
  const client = {
    libraries: async () => [shows, movies],
    refreshLibrary: async id => { calls.refreshes.push(id); },
    page: async library => {
      calls.pages.push(library.id);
      return library.id === shows.id ? exposeTv ? [tvItem] : [] : [movieItem];
    },
  };
  const recognition = {
    runManualOnce: async () => false,
    settings: async () => ({ refreshWaitSeconds: 45 }),
    markWaiting: async job => { calls.waits.push(job); },
    markCompletionFailed: async () => {},
    latest: async () => null,
    checkCompleted: async (library, _client, job, focus) => {
      calls.checks.push({ library, job, focus });
      return { status: 'completed' };
    },
  };
  const sync = new RssDownloadSyncService({}, redis, {}, {}, {}, {}, {});
  const restart = () => new MediaRecognitionCompletionService(redis, { withAdvisoryLock: async (_key, work) => work() },
    { connect: async () => ({ torrents: async ({ hashes }) => tasks.has(hashes) ? [tasks.get(hashes)] : [] }) },
    { connect: async () => client }, recognition);
  const worker = restart();
  const receive = (hash, event = 'completed') => sync.receive({ event, torrentHash: hash });
  const due = async hash => Number(await redis.evaluate("return redis.call('ZSCORE', KEYS[1], ARGV[1])", [completionDueKey], [hash]));
  const fastForward = hash => redis.evaluate("return redis.call('ZADD', KEYS[1], 0, ARGV[1])", [completionDueKey], [hash]);

  await receive(tvHash, 'added');
  assert.equal(await worker.runOnce(), false);
  await receive(tvHash);
  await receive(tvHash);
  assert.equal(await worker.runOnce(), true);
  assert.deepEqual(calls.refreshes, [shows.id]);
  const first = await due(tvHash);
  assert.equal(first, calls.waits[0].checkAfter);
  assert.ok(first >= Date.now() + 44_000);
  assert.equal(calls.waits[0].contentPath, tvItem.path);
  await receive(tvHash);
  assert.equal(await due(tvHash), first);
  assert.equal(await restart().runOnce(), false);
  assert.deepEqual(calls.pages, []);
  await fastForward(tvHash);
  assert.equal(await restart().runOnce(), true);
  assert.ok((await due(tvHash)) > Date.now());
  assert.deepEqual(calls.checks, []);
  exposeTv = true;
  await fastForward(tvHash);
  assert.equal(await restart().runOnce(), true);
  assert.equal(calls.checks[0].job.id, calls.waits[0].id);
  assert.deepEqual(calls.checks[0].focus, [tvItem]);
  await receive(tvHash);
  assert.equal(await worker.runOnce(), false);

  await receive(movieHash);
  await worker.runOnce();
  await fastForward(movieHash);
  await worker.runOnce();
  assert.deepEqual(calls.checks[1].focus, [movieItem]);
  await receive(noLibraryHash);
  await worker.runOnce();
  assert.deepEqual(calls.refreshes, [shows.id, movies.id]);
  assert.deepEqual((await worker.recent()).items.map(item => item.status), ['skipped', 'completed', 'completed']);
  assert.equal(await redis.evaluate("return redis.call('HEXISTS', KEYS[1], ARGV[1])", [inbox], ['completed:' + tvHash]), 1);
  assert.equal(await redis.evaluate("return redis.call('HEXISTS', KEYS[1], ARGV[1])", [inbox], ['added:' + tvHash]), 1);

  await receive(missingItemHash);
  await worker.runOnce();
  for (let attempt = 0; attempt < 5; attempt++) {
    await fastForward(missingItemHash);
    await worker.runOnce();
  }
  const [missing] = (await worker.recent()).items;
  assert.equal(missing.status, 'failed');
  assert.match(missing.message, /尚未出现在 Jellyfin/);
  assert.deepEqual(calls.refreshes, [shows.id, movies.id, movies.id]);
});
