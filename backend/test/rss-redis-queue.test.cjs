const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { test } = require('node:test');
const { setTimeout: delay } = require('node:timers/promises');
const { RedisService } = require('../src/service/redis.service');
const { RssRedisQueueService } = require('../src/service/rss-redis-queue.service');
const { RssQueueDeliveryService } = require('../src/service/rss-queue-delivery.service');

test('RSS delivery starts recovery when the application boots', () => {
  const delivery = new RssQueueDeliveryService({}, {});
  let recovered = false;
  delivery.reconcile = async () => { recovered = true; };
  try {
    delivery.onApplicationBootstrap();
    assert.equal(recovered, true);
  } finally {
    delivery.onApplicationShutdown();
  }
});

test('a duplicate hash notification keeps the first queued file check time', {
  skip: process.env.RSS_REDIS_QUEUE_TEST !== '1' && 'Run with RSS_REDIS_QUEUE_TEST=1 to verify against isolated Redis keys',
}, async () => {
  const redis = new RedisService();
  const prefix = 'rss-queue-test:' + randomUUID();
  const id = randomUUID();
  const queue = new RssRedisQueueService(redis, prefix);
  try {
    await queue.enqueue(id, 'awaiting_add', '+inf');
    await queue.scheduleFileCheck(id);
    const first = await queue.view(id);
    assert.equal(first.phase, 'files');
    assert.equal(first.nextAttemptAt.getTime(), (await queue.fileCheckWindow(id)).firstCheckAt);
    assert.equal(await queue.claim(2000), null);
    await delay(20);
    const reopened = new RssRedisQueueService(redis, prefix);
    await reopened.scheduleFileCheck(id);
    assert.deepEqual(await reopened.view(id), first);
    assert.ok((await reopened.fileCheckWindow(id)).remainingMs < 300000);

    const later = first.nextAttemptAt.getTime() + 5000;
    const member = await redis.evaluate("return redis.call('HGET', KEYS[1], 'queueMember')", [queue.keys(id)[2]], []);
    await redis.evaluate("return redis.call('ZADD', KEYS[1], ARGV[1], ARGV[2])", [queue.keys(id)[0]], [String(later), member]);
    await reopened.scheduleFileCheck(id);
    assert.equal((await reopened.view(id)).nextAttemptAt.getTime(), later);
  } finally {
    await Promise.all(queue.keys(id).map(key => redis.delete(key)));
    redis.onApplicationShutdown();
  }
});

test('RSS queue deduplicates delivery, recovers leases and fences stale workers', {
  skip: process.env.RSS_REDIS_QUEUE_TEST !== '1' && 'Run with RSS_REDIS_QUEUE_TEST=1 to verify against isolated Redis keys',
}, async () => {
  const redis = new RedisService();
  const queue = new RssRedisQueueService(redis, 'rss-queue-test:' + randomUUID());
  const firstId = randomUUID();
  const secondId = randomUUID();
  try {
    await Promise.all([queue.enqueue(firstId), queue.enqueue(firstId)]);
    await queue.enqueue(secondId);
    const first = await queue.claim(400);
    assert.equal(first.id, firstId);
    const contenders = await Promise.all([queue.claim(2000), queue.claim(2000)]);
    assert.deepEqual(contenders.filter(Boolean).map(job => job.id), [secondId]);
    await delay(425);
    assert.equal(await queue.finish(first), false);
    const recovered = await queue.claim(2000);
    assert.equal(recovered.id, firstId);
    assert.notEqual(recovered.leaseToken, first.leaseToken);
    assert.equal(await queue.renew(first, 2000), false);
    assert.equal(await queue.reserveAddition(first, 0), -1);
    assert.ok((await queue.reserveAddition(recovered, 140)) > 0);
    await delay(160);
    assert.equal(await queue.reserveAddition(recovered, 140), 0);
    assert.ok((await queue.reserveAddition(recovered, 140)) > 0);
    assert.equal(await queue.reschedule(recovered, { delayMs: 140, phase: 'awaiting_add', message: '等待回查', probe: true }), true);
    assert.equal(await queue.claim(2000), null);
    await delay(160);
    const retried = await queue.claim(2000);
    assert.equal(retried.id, firstId);
    assert.equal(retried.phase, 'awaiting_add');
    assert.equal(retried.attempts, 1);
    assert.equal(retried.probes, 1);
    assert.equal(retried.message, '等待回查');
    assert.equal(await queue.finish(retried), true);
    assert.equal(await queue.finish(retried), false);
    await queue.discard(secondId);
    assert.equal(await queue.claim(2000), null);
  } finally {
    await Promise.all(queue.keys(firstId).concat(queue.keys(secondId)).map(key => redis.delete(key)));
    redis.onApplicationShutdown();
  }
});

test('Redis recovery repairs missed delivery and removes terminal remnants', {
  skip: process.env.RSS_REDIS_QUEUE_TEST !== '1' && 'Run with RSS_REDIS_QUEUE_TEST=1 to verify against isolated Redis keys',
}, async () => {
  const redis = new RedisService();
  const prefix = 'rss-queue-test:' + randomUUID() + ':';
  const queue = new RssRedisQueueService(redis, prefix + 'rss-download:queue');
  const first = { id: randomUUID(), torrentURL: 'https://example.invalid/1', createdAt: new Date(1), status: 'pending' };
  const second = { id: randomUUID(), torrentURL: 'https://example.invalid/2', createdAt: new Date(2), status: 'submitting', torrentHash: 'c'.repeat(40) };
  const records = [first, second];
  const db = { getRepository: async () => ({ find: async ({ where }) => records.filter(row => {
    where = Array.isArray(where) ? where[0] : where;
    return (!where.torrentURL || where.torrentURL.value.includes(row.torrentURL))
    && (!where.id || where.id.value.includes(row.id))
    && (!where.status || where.status.value.includes(row.status));
  }) }) };
  let failure = 'unavailable';
  const delivery = new RssQueueDeliveryService(db, { evaluate: async (script, keys, args) => {
    if (failure === 'unavailable') throw new Error('connection unavailable');
    const result = await redis.evaluate(script, keys.map(key => prefix + key), args);
    if (failure === 'lost-response') throw new Error('connection lost after Redis wrote');
    return result;
  } });
  try {
    assert.deepEqual([...await delivery.deliver([first.torrentURL])], [first.torrentURL]);
    assert.equal(await queue.claim(2000), null);
    failure = 'lost-response';
    assert.deepEqual([...await delivery.deliver([second.torrentURL])], [second.torrentURL]);
    failure = '';
    const before = await queue.claim(2000);
    assert.equal(before.id, second.id);
    await delivery.reconcile();
    const after = await queue.claim(2000);
    assert.equal(after.id, first.id);
    assert.equal(await queue.claim(2000), null);
    first.status = 'added';
    second.status = 'failed';
    await delivery.reconcile();
    assert.equal(await queue.renew(after, 2000), false);
    assert.equal(await queue.renew(before, 2000), false);
    const remaining = [];
    for await (const ids of queue.queuedIds()) remaining.push(...ids);
    assert.deepEqual(remaining, []);
  } finally {
    try {
      await Promise.all([...new Set(records.flatMap(row => queue.keys(row.id)))].map(key => redis.delete(key)));
    } finally {
      redis.onApplicationShutdown();
    }
  }
});
