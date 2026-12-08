const assert = require('node:assert/strict');
const { test } = require('node:test');
const { emptyDownloadState } = require('../dist/model/download-rules');
const { DownloadDispatcherService, ADD_SPACING_MS } = require('../dist/service/download-dispatcher.service');
const { DownloadPlannerService } = require('../dist/service/download-planner.service');
const { DownloadRulesService } = require('../dist/service/download-rules.service');
const { TorrentAddRejected } = require('../dist/service/download-integrations.service');

const categories = [{ name: 'episode', savePath: '/media/episodes' }, { name: 'season', savePath: '/media/seasons' }];
const identity = { work: 'Example', year: 2026, season: 1 };

function rule(extra = {}) {
  return { id: 'rule', name: 'Test', enabled: true, revision: 1, sources: ['preferred', 'alternate'],
    episodeCategory: 'episode', seasonCategory: 'season', mode: 'keyword', include: '', exclude: '',
    scanAll: true, seen: [], ...extra };
}

function job(id, extra = {}) {
  return { id, ruleId: 'rule', ruleName: 'Test', title: 'Example S01E01', source: 'Feed',
    state: 'queued', updatedAt: 0, identity, articleKey: id, torrentUrl: 'https://example.test/' + id,
    category: 'episode', episodeCategory: 'episode', categoryRoot: '/media/episodes',
    episodeRoot: '/media/episodes', seasonRoot: '/media/seasons', pack: false, episodes: [1], ...extra };
}

function repository(state) {
  const busy = new Set();
  return {
    async read() { return structuredClone(state); },
    async clock() { return Date.now(); },
    async change(change) { return change(state); },
    async exclusive(key, work) {
      if (busy.has(key)) return;
      busy.add(key);
      try { return await work(); } finally { busy.delete(key); }
    },
  };
}

function worker(store, upstream) {
  return new DownloadDispatcherService(store, {
    withQbittorrentConnection: work => work('test-instance'),
    ...upstream,
  });
}

test('one persistent dispatcher cooldown covers all jobs, concurrent workers and uncertain adds', async (t) => {
  const state = emptyDownloadState();
  state.rules.push(rule());
  state.jobs.push(job('one'), job('two', { episodes: [2] }));
  const store = repository(state);
  let now = 100000;
  t.mock.method(Date, 'now', () => now);
  const submissions = [];
  const upstream = {
    categories: async () => categories,
    findTorrent: async () => null,
    async addStopped(input) {
      submissions.push({ tag: input.tag, time: now });
      if (input.tag.endsWith('one')) throw new Error('response lost after submission');
      throw new TorrentAddRejected();
    },
  };
  const first = worker(store, upstream);
  const second = worker(store, upstream);
  await Promise.all([first.tick(), second.tick()]);
  assert.equal(state.jobs[0].state, 'reconciling');
  assert.equal(state.nextAddAt, now + ADD_SPACING_MS);
  now += ADD_SPACING_MS - 1;
  await second.tick();
  assert.equal(submissions.length, 1);
  assert.equal(state.jobs[0].state, 'reconciling');
  now++;
  await worker(store, upstream).tick();
  assert.deepEqual(submissions, [
    { tag: 'zmw-rss-one', time: 100000 },
    { tag: 'zmw-rss-two', time: 105000 },
  ]);
  assert.equal(state.jobs[1].state, 'failed');
  for (now = 106000; now < 220000; now += 1000) {
    await second.tick();
    assert.equal(state.jobs[0].state, 'reconciling');
  }
  await second.tick();
  assert.equal(submissions.length, 2, 'uncertain request is not resent');
  assert.equal(state.jobs[0].state, 'review');
  assert.equal(state.jobs[0].reviewKind, 'submission');
});

test('submission is checked every five seconds and a late torrent proceeds to selection', async (t) => {
  const state = emptyDownloadState();
  state.rules.push(rule());
  const pending = job('late');
  state.jobs.push(pending);
  const store = repository(state);
  const submittedAt = 100000;
  let now = submittedAt;
  t.mock.method(Date, 'now', () => now);
  const pollTimes = [];
  const started = [];
  const dispatcher = worker(store, {
    categories: async () => categories,
    addStopped: async () => {},
    async findTorrent({ hash }) {
      if (pending.state === 'queued') return null;
      if (!hash) pollTimes.push(now - submittedAt);
      return now < submittedAt + 65000 ? null : {
        hash: 'hash', tags: ['zmw-rss-late'], category: 'episode', savePath: '/media/episodes',
        contentPath: '/media/episodes/show', progress: 0, state: now < submittedAt + 70000 ? 'metaDL' : 'stoppedDL',
      };
    },
    files: async () => [{ index: 0, name: 'S01E01.mkv', progress: 0, priority: 1 }],
    start: async (hash) => { started.push(hash); },
  });
  for (; now <= submittedAt + 70000; now += 1000) await dispatcher.tick();
  assert.deepEqual(pollTimes, Array.from({ length: 14 }, (_, index) => (index + 1) * 5000));
  assert.deepEqual(started, ['hash']);
  assert.equal(pending.state, 'active');
});

test('manual recheck of an older submission starts a full readback window without resubmitting', async (t) => {
  const state = emptyDownloadState();
  const pending = job('older', { state: 'review', submittedAt: 100000, readbacks: 3 });
  state.jobs.push(pending);
  const store = repository(state);
  let now = 400000;
  t.mock.method(Date, 'now', () => now);
  const dispatcher = worker(store, { findTorrent: async () => null });
  await new DownloadRulesService(store).recheck(pending.id);
  for (; now < 520000; now += 5000) {
    await dispatcher.tick();
    assert.equal(pending.state, 'reconciling');
  }
  await dispatcher.tick();
  assert.equal(pending.state, 'review');
  assert.equal(pending.submittedAt, 100000);
});

test('preview does not write state, ranked sources reserve only uncovered episodes and later scans do not duplicate', async () => {
  const state = emptyDownloadState();
  state.rules.push(rule());
  state.jobs.push(job('old', { state: 'completed', episodes: [3] }));
  const store = repository(state);
  let identifications = 0;
  const planner = new DownloadPlannerService(store, {
    withQbittorrentConnection: work => work('test-instance'),
    categories: async () => categories,
    identify: async () => { identifications++; return { ...identity, displayName: '示例剧' }; },
    readFeeds: async () => [
      { id: 'alternate', name: '备用', path: '备用', articles: [
        { id: 'a', title: 'Example.S01E04.1080p [示例剧]', url: 'https://example.test/alternate' },
      ] },
      { id: 'preferred', name: '首选', path: '首选', articles: [
        { id: 'b', title: 'Example.S01E03-E04.1080p [示例剧]', url: 'https://example.test/preferred' },
      ] },
    ],
  });
  const before = structuredClone(state);
  const preview = await planner.preview('rule');
  assert.deepEqual(state, before);
  assert.deepEqual(preview.items.filter(item => item.outcome === 'queued').map(({ source, episodes }) => ({ source, episodes })),
    [{ source: '首选', episodes: [4] }]);
  await planner.scan();
  assert.equal(state.jobs.length, 2);
  assert.deepEqual(state.jobs[1].episodes, [4]);
  const activity = await new DownloadRulesService(store).activity();
  assert.equal(activity.jobs.find(({ id }) => id === state.jobs[1].id).displayName, '示例剧');
  assert.equal(activity.jobs.find(({ id }) => id === state.jobs[1].id).work, 'Example');
  assert.equal(activity.jobs.find(({ id }) => id === 'old').displayName, undefined);
  const firstSeen = identifications;
  state.nextScanAt = 0;
  await planner.scan();
  assert.equal(identifications, firstSeen);
  assert.equal(state.jobs.length, 2);
});

test('whole-season completion removes only covered, owned files within the original episode directory', async () => {
  const state = emptyDownloadState();
  state.checkCompleted = true;
  const pack = job('pack', {
    pack: true, hash: 'packhash', state: 'completed', category: 'season', categoryRoot: '/media/seasons',
    contentPath: '/media/seasons/pack', episodes: [1, 2], fileIndexes: [0, 1], cleanupRequested: true,
  });
  const eligible = job('owned', {
    hash: 'ownedhash', state: 'completed', contentPath: '/media/episodes/owned', episodes: [1], fileIndexes: [0],
  });
  const moved = job('moved', {
    hash: 'movedhash', state: 'completed', contentPath: '/media/episodes/original', episodes: [2], fileIndexes: [0],
  });
  const manual = job('external', {
    hash: 'externalhash', state: 'completed', contentPath: '/media/episodes/external', episodes: [1], fileIndexes: [0], external: true,
  });
  state.jobs.push(pack, eligible, moved, manual);
  let complete = false;
  const deleted = [];
  const upstream = {
    categories: async () => categories,
    findTorrent: async ({ hash }) => {
      const item = state.jobs.find(job => hash === job.hash);
      if (!item || deleted.includes(hash)) return null;
      return { hash, tags: ['zmw-rss-' + item.id], category: item.category, savePath: item.categoryRoot,
        contentPath: item === moved ? '/media/elsewhere/moved' : item.contentPath, progress: 1, state: 'stalledUP' };
    },
    files: async (hash) => hash === pack.hash
      ? [{ index: 0, name: 'S01E01.mkv', progress: 1, priority: 1 },
        { index: 1, name: 'S01E02.mkv', progress: complete ? 1 : 0, priority: 1 }]
      : [{ index: 0, name: 'S01E0' + (hash === moved.hash ? 2 : 1) + '.mkv', progress: 1, priority: 1 }],
    removeWithFiles: async (hash) => { deleted.push(hash); },
  };
  const dispatcher = worker(repository(state), upstream);
  await dispatcher.tick();
  assert.deepEqual(deleted, []);
  assert.match(pack.reason, /保留原分集/);
  complete = true;
  pack.cleanupComplete = false;
  await dispatcher.tick();
  assert.deepEqual(deleted, [eligible.hash]);
  assert.equal(eligible.replacedBy, pack.id);
  assert.equal(moved.replacedBy, undefined);
  assert.equal(manual.replacedBy, undefined);
  assert.match(pack.reason, /已保留/);
});

test('selection must be confirmed before start, and older lost acknowledgements only read back', async () => {
  const state = emptyDownloadState();
  state.rules.push(rule());
  state.jobs.push(job('wanted', { state: 'reconciling', episodes: [2] }));
  const store = repository(state);
  const wanted = state.jobs[0];
  const files = [
    { index: 0, name: 'S01E01.mkv', progress: 0, priority: 1 },
    { index: 1, name: 'S01E02.mkv', progress: 0, priority: 1 },
  ];
  let started = false;
  const upstream = {
    findTorrent: async () => ({ hash: 'hash', tags: ['zmw-rss-wanted'], category: 'episode', savePath: '/media/episodes',
      contentPath: '/media/episodes/show', progress: 0, state: 'stoppedDL' }),
    files: async () => structuredClone(files),
    setFilePriority: async () => {}, // upstream accepts request, then leaves priorities unchanged
    start: async () => { started = true; },
  };
  const dispatcher = worker(store, upstream);
  await dispatcher.tick();
  assert.equal(started, false);
  assert.equal(wanted.state, 'review');
  assert.match(wanted.reason, /未启动/);
});

test('rate-limit rejection pauses only that source across dispatcher restarts', async (t) => {
  const state = emptyDownloadState();
  state.rules.push(rule());
  state.jobs.push(job('limited', { sourceHost: 'blocked' }),
    job('same', { sourceHost: 'blocked', episodes: [2] }),
    job('other', { sourceHost: 'other', episodes: [3] }));
  const store = repository(state);
  let now = 100000;
  const submissions = [];
  t.mock.method(Date, 'now', () => now);
  const upstream = {
    categories: async () => categories,
    findTorrent: async () => null,
    async addStopped(input) {
      submissions.push(input.tag);
      if (input.tag === 'zmw-rss-limited') throw new TorrentAddRejected(undefined, 429);
    },
  };
  await worker(store, upstream).tick();
  assert.equal(state.pausedSources.blocked, true);
  now += ADD_SPACING_MS;
  await worker(store, upstream).tick();
  assert.deepEqual(submissions, ['zmw-rss-limited', 'zmw-rss-other']);
  assert.equal(state.jobs[1].state, 'queued');
});

test('failed manual scans are preserved for retry', async (t) => {
  const state = emptyDownloadState();
  const saved = rule();
  state.rules.push(saved);
  state.nextScanAt = Number.MAX_SAFE_INTEGER;
  state.pendingScans.push(saved.id);
  let now = 100000;
  t.mock.method(Date, 'now', () => now);
  let failed = true;
  const planner = new DownloadPlannerService(repository(state), {
    withQbittorrentConnection: work => work('test-instance'),
    categories: async () => categories,
    async readFeeds() {
      if (failed) throw new Error('qBittorrent unavailable');
      return [{ id: 'preferred', name: 'Test', path: 'Test', articles: [] }];
    },
  });
  await planner.scan();
  assert.deepEqual(state.pendingScans, [saved.id]);
  assert.equal(state.runs[0].state, 'failed');
  failed = false;
  now += 30000;
  await planner.scan();
  assert.equal(state.pendingScans.length, 0);
  assert.equal(state.runs[0].state, 'completed');
});
