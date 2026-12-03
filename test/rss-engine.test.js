import test from 'node:test';
import assert from 'node:assert/strict';
import { openWorkflowDatabase } from '../src/storage/database.js';
import { RssRuleRepository } from '../src/storage/rss-rule-repository.js';
import { RssRuleEngine } from '../src/service/rss-rule-engine.js';
import { AppError } from '../src/util/error.js';

const low = 'https://rss.test/low', high = 'https://rss.test/high';
const article = (episode, name = episode) => ({ id: name, title: `Example.2026.S01E${episode}.1080p`, torrentURL: `https://rss.test/torrent/${name}` });

function fixture(t, options = {}) {
  const database = openWorkflowDatabase(':memory:');
  t.after(() => database.close());
  const repository = new RssRuleRepository(database, 'fake-server');
  const feeds = { low: { url: low, articles: [] }, high: { url: high, articles: [] } };
  const entries = new Map(), submitted = [], added = [], jobs = new Map(), calls = [];
  const torrent = {
    inspect: async () => null,
    add: async plan => {
      const entry = entries.get(plan.source);
      added.push(plan);
      jobs.set(plan.tag, { ...entry, category: plan.category, savePath: plan.category === 'Packs' ? '/media/packs' : '/media/episodes', files: entry.files.map(file => ({ ...file, priority: 1 })), stopped: true, active: false });
      return entry.hash;
    },
    reconcile: async plan => jobs.get(plan.tag) ?? null,
    matches: (plan, job) => plan.selected?.every(index => job.files.some(file => file.index === index && file.priority > 0)),
    select: async plan => {
      const job = jobs.get(plan.tag);
      for (const file of job.files) file.priority = Number(plan.selected.includes(file.index));
      job.plan = plan;
    },
    start: async hash => {
      const job = [...jobs.values()].findLast(candidate => candidate.hash === hash);
      submitted.push(job.plan);
      Object.assign(job, { stopped: false, active: true });
    }
  };
  const identify = async title => { calls.push(title); return options.identify ? options.identify(title) : { name: 'Example', year: 2026 }; };
  const categories = { TV: { savePath: '/media/episodes' }, Packs: { savePath: '/media/packs' } };
  const engineOptions = { repository, torrent, identify, model: 'mock', qbittorrent: { rss: async () => feeds, categories: async () => categories } };
  const engine = new RssRuleEngine(engineOptions);
  const add = (where, row, episodes) => {
    feeds[where].articles.push(row);
    entries.set(row.torrentURL, { hash: (entries.size + 1).toString(16).padStart(40, '0'), files: episodes.map((episode, index) => ({ index, name: `Example.S01E${episode}.mkv` })) });
  };
  const rule = { enabled: true, name: 'Example', category: 'TV', packCategory: 'Packs', feeds: [high, low] };
  return { engine, restart: () => new RssRuleEngine(engineOptions), rule, add, added, submitted, calls, repository, torrent, entries, feeds, jobs, categories };
}

test('RSS rounds select only wanted files and keep the first accepted source across rounds', async t => {
  const { engine, rule, add, submitted } = fixture(t);
  engine.saveRule(rule);
  add('low', article('01-E03', 'initial-pack'), ['01', '02', '03']);
  await engine.run();
  assert.deepEqual(submitted.map(plan => plan.selected), [[0, 1, 2]]);
  add('low', article('03-E04', '04'), ['03', '04']);
  add('high', article('05', 'high-five'), ['05']);
  add('low', article('05', 'low-five'), ['05']);
  await engine.run();
  assert.deepEqual(submitted.slice(1).map(plan => [plan.source.split('/').at(-1), plan.selected]), [['high-five', [0]], ['04', [1]]]);
  add('low', article('06', 'low-six'), ['06']);
  await engine.run();
  add('high', article('06', 'high-six'), ['06']);
  await engine.run();
  assert.equal(submitted.at(-1).source.split('/').at(-1), 'low-six');
  assert.equal(submitted.length, 4);
});

test('rule edit scans existing RSS again, preserves episode coverage and reuses title recognition', async t => {
  const { engine, rule, add, submitted, calls } = fixture(t);
  const saved = engine.saveRule({ ...rule, include: '1080p' });
  add('low', article('03'), ['03']);
  const upgrade = article('03-E05', 'upgrade');
  upgrade.title = upgrade.title.replace('1080p', '2160p');
  add('low', upgrade, ['03', '04', '05']);
  await engine.run();
  engine.saveRule({ ...rule, include: '2160p' }, saved.id);
  await engine.run();
  assert.deepEqual(submitted.map(plan => plan.selected), [[0], [1, 2]]);
  assert.equal(calls.length, 1);
});

test('preview obeys rule priority and leaves articles and selections available for execution', async t => {
  const { engine, rule, add, submitted } = fixture(t);
  engine.saveRule({ ...rule, name: 'First', feeds: [low] });
  engine.saveRule({ ...rule, name: 'Higher', priority: 1, feeds: [high] });
  add('low', article('05', 'earlier-rule'), ['05']);
  add('high', article('05', 'higher-rule'), ['05']);
  const preview = await engine.run({ preview: true });
  assert.deepEqual(preview.items.map(row => [row.ruleName, row.status]), [['Higher', 'matched'], ['First', 'skipped']]);
  assert.equal(submitted.length, 0);
  assert.equal(engine.history().runs.length, 0);
  await engine.run();
  assert.deepEqual(submitted.map(row => row.source.split('/').at(-1)), ['higher-rule']);
});

test('moving a rule changes the next round order without resetting its scan or edit state', async t => {
  const { engine, rule, add, submitted } = fixture(t);
  const first = engine.saveRule({ ...rule, name: 'First', feeds: [low] });
  const second = engine.saveRule({ ...rule, name: 'Second', feeds: [high] });
  await engine.run();
  engine.reorder({ id: second.id, direction: 'up' });
  assert.deepEqual(engine.settings().rules.map(({ id, revision, fullScan }) => [id, revision, fullScan]), [[second.id, second.revision, false], [first.id, first.revision, false]]);
  const { enabled, ...fields } = rule;
  const edited = engine.saveRule({ ...fields, name: 'Second edited', feeds: [high] }, second.id);
  assert.equal(edited.enabled, enabled);
  assert.ok(edited.priority > engine.rule(first.id).priority);
  add('low', article('05', 'earlier-rule'), ['05']);
  add('high', article('05', 'moved-rule'), ['05']);
  await engine.run();
  assert.deepEqual(submitted.map(row => row.source.split('/').at(-1)), ['moved-rule']);
  engine.reorder({ id: second.id, direction: 'down' });
  assert.deepEqual(engine.settings().rules.map(row => row.id), [first.id, second.id]);
});

test('timeouts retry, and a rejected identification continues only after administrator confirmation', async t => {
  let attempts = 0;
  const { engine, rule, add, submitted } = fixture(t, { identify: async title => {
    if (title.includes('E06')) return { name: null };
    if (attempts++ === 0) throw new AppError('test timeout', 504);
    return { name: 'Example', year: 2026 };
  } });
  engine.saveRule(rule);
  add('high', article('05'), ['05']);
  add('low', article('06'), ['06']);
  assert.deepEqual((await engine.run()).items.map(row => row.status), ['retry', 'review']);
  assert.equal(submitted.length, 0);
  assert.deepEqual((await engine.run()).items.map(row => row.status), ['submitted']);
  const [pending] = engine.history().pending;
  assert.equal(pending.status, 'review');
  const result = await engine.review(pending.id, { name: 'Example', season: 1, year: 2026 });
  assert.equal(result.items[0].recognition, 'manual');
  assert.deepEqual(submitted.map(plan => plan.source.split('/').at(-1)), ['05', '06']);
});

test('uncertain submission preserves reservation until the same intent is confirmed', async t => {
  const { engine, restart, rule, add, added, submitted, torrent, repository } = fixture(t);
  const submit = torrent.add;
  torrent.add = async plan => {
    assert.equal(repository.getIntent(plan.id).status, 'dispatched');
    await submit(plan);
    throw new AppError('test add response lost', 504);
  };
  engine.saveRule(rule);
  add('high', article('05', 'preferred'), ['05']);
  add('low', article('05', 'fallback'), ['05']);
  const first = await engine.run();
  assert.deepEqual(first.items.map(item => item.status), ['awaiting_add', 'skipped']);
  assert.equal(repository.intents()[0].status, 'dispatched');
  await restart().run();
  assert.equal(repository.intents().length, 0);
  assert.equal(added.length, 1);
  assert.equal(submitted.length, 1);
  assert.equal(submitted[0].tag, added[0].tag);
});

test('editing a rule during recognition leaves old results unsubmitted', async t => {
  const { engine, rule, add, added } = fixture(t, { identify: async () => {
    engine.saveRule({ ...rule, include: '2160p' }, saved.id);
    return { name: 'Example', year: 2026 };
  } });
  const saved = engine.saveRule(rule);
  add('high', article('05'), ['05']);
  await engine.run();
  assert.equal(added.length, 0);
  assert.equal(engine.settings().rules[0].fullScan, true);
});

test('missing year with a known same-name work requires confirmation across sources', async t => {
  const { engine, rule, add, submitted } = fixture(t, { identify: async title => ({ name: 'Example', ...(title.includes('2026') ? { year: 2026 } : {}) }) });
  engine.saveRule(rule);
  add('high', article('05', 'with-year'), ['05']);
  const unknownYear = article('05', 'no-year');
  unknownYear.title = unknownYear.title.replace('2026.', '');
  add('low', unknownYear, ['05']);
  const run = await engine.run();
  assert.deepEqual(run.items.map(item => item.status), ['submitted', 'review']);
  const [pending] = engine.history().pending;
  await engine.review(pending.id, { name: 'Example', year: 2026, season: 1 });
  assert.equal(submitted.length, 1);
});

test('explicitly failed and later absent downloads can be selected again', async t => {
  const { engine, rule, add, submitted, torrent } = fixture(t);
  engine.saveRule(rule);
  add('high', article('05'), ['05']);
  await engine.run();
  const [first] = submitted;
  torrent.inspect = async () => ({ tags: [first.tag], state: 'missingFiles', files: [{ index: 0, progress: 0 }] });
  await engine.run();
  assert.equal(submitted.length, 1);
  torrent.inspect = async () => null;
  await engine.run();
  assert.equal(submitted.length, 2);
  assert.notEqual(submitted[1].tag, first.tag);
});

test('missing local files do not repeat adding the torrent or recognizing its title', async t => {
  const { engine, rule, add, calls, torrent, added, submitted } = fixture(t);
  engine.saveRule(rule);
  add('high', article('05'), ['05']);
  const reconcile = torrent.reconcile;
  let first = true;
  torrent.reconcile = async plan => {
    const job = await reconcile(plan);
    if (first) { first = false; return { ...job, files: [] }; }
    return job;
  };
  assert.equal((await engine.run()).items[0].status, 'awaiting_files');
  await engine.run();
  assert.equal(added.length, 1);
  assert.equal(submitted.length, 1);
  assert.equal(calls.length, 1);
});

test('matching an old same-hash task only records its selected episodes and leaves the task untouched', async t => {
  const { engine, rule, add, torrent, submitted, repository, entries, feeds } = fixture(t);
  engine.saveRule(rule);
  const legacy = article('03-E05', 'legacy');
  add('high', legacy, ['03', '04', '05']);
  add('low', article('03-E05', 'alternate'), ['03', '04', '05']);
  const { hash, files } = entries.get(legacy.torrentURL)
  legacy.torrentURL = 'magnet:?xt=urn:btih:' + hash;
  let legacyPresent = true;
  torrent.inspect = async value => [value].flat().includes(hash) && legacyPresent ? {
    hash, tags: [], state: 'downloading', files: files.map((file, index) => ({ ...file, priority: index === 2 ? 0 : 1, progress: [1, 0.5, 0][index] }))
  } : null;

  const preview = await engine.run({ preview: true });
  assert.deepEqual(preview.items.map(item => [item.status, item.episodes, item.skippedEpisodes]), [
    ['skipped', [], ['S01E03', 'S01E04']], ['matched', ['S01E05'], ['S01E03', 'S01E04']]
  ]);
  assert.equal(repository.submittedIntents().length, 0);
  assert.equal(submitted.length, 0);

  const actual = await engine.run();
  assert.deepEqual(actual.items.map(item => item.status), ['skipped', 'submitted']);
  assert.deepEqual(submitted.map(plan => [plan.source, plan.selected]), [['https://rss.test/torrent/alternate', [2]]]);
  assert.equal(engine.history().pending.length, 0);

  legacyPresent = false;
  feeds.high.articles.length = 0;
  add('low', article('03-E04', 'after-removal'), ['03', '04']);
  await engine.run();
  assert.deepEqual(submitted.at(-1).selected, [1]);
});

test('an old task reporting missing files does not establish episode coverage', async t => {
  const { engine, rule, add, torrent, submitted, entries } = fixture(t);
  engine.saveRule(rule);
  const legacy = article('05', 'missing');
  add('high', legacy, ['05']);
  add('low', article('05', 'alternate'), ['05']);
  const { hash, files } = entries.get(legacy.torrentURL)
  legacy.torrentURL = 'magnet:?xt=urn:btih:' + hash;
  torrent.inspect = async value => [value].flat().includes(hash) ? { hash, tags: [], state: 'missingFiles', files: files.map(file => ({ ...file, priority: 1, progress: 1 })) } : null;
  const actual = await engine.run();
  assert.deepEqual(actual.items.map(item => item.status), ['retry', 'submitted']);
  assert.deepEqual(submitted.map(plan => plan.source), ['https://rss.test/torrent/alternate']);
});

test('bilingual title ranges reuse the work template and a preview leaves SQLite unchanged', async t => {
  const { engine, rule, add, added, calls, repository } = fixture(t);
  const saved = engine.saveRule(rule);
  for (const [range, suffix, video] of [['03-E04', '03–04', ['03', '04']], ['05-E06', '05-06', ['05', '06']]]) {
    const item = article(range);
    item.title = 'Example 2026 S01E' + range + ' 2160p [示例 第' + suffix + '集]';
    add('high', item, video);
  }
  const preview = await engine.run({ preview: true });
  assert.ok(preview.items.every(item => item.status === 'matched'));
  assert.equal(calls.length, 1);
  assert.equal(added.length, 0);
  assert.equal(repository.listRules()[0].fullScan, true);
  assert.equal(repository.getArticle(saved.id, preview.items[0].id), null);
  assert.equal(repository.db.prepare('SELECT count(*) AS n FROM rss_recognition_cache').get().n, 0);
});

test('unbounded packs and contradictory ranges need human episode confirmation before any add', async t => {
  const { engine, rule, add, added, submitted } = fixture(t);
  engine.saveRule(rule);
  add('high', { ...article('05', 'whole'), title: '示例 更新' }, ['05']);
  add('low', { ...article('06', 'conflict'), title: 'Example S01E06 [示例 第07集]' }, ['06']);
  const { items } = await engine.run();
  assert.deepEqual(items.map(({ status, needsEpisodes }) => [status, needsEpisodes]), [['review', true], ['review', true]]);
  assert.equal(added.length, 0);
  await assert.rejects(engine.review(items[0].id, { name: 'Example', season: 1 }), /分集号/);
  await engine.review(items[0].id, { name: 'Example', season: 1, episodes: [5] });
  assert.equal(added.length, 1);
  assert.equal(submitted.length, 1);
});

test('an overlapping file that contains a covered episode remains stopped', async t => {
  const { engine, rule, add, added, submitted } = fixture(t);
  engine.saveRule(rule);
  add('high', article('03'), ['03']);
  await engine.run();
  add('high', article('03-E04', 'combined'), ['03-E04']);
  const { items } = await engine.run();
  assert.equal(items[0].status, 'awaiting_selection');
  assert.deepEqual(items[0].episodes, ['S01E04']);
  await engine.review(items[0].intentId, { action: 'recheck' });
  assert.equal(added.length, 2);
  assert.equal(submitted.length, 1);
});

test('articles with the same torrent URL are grouped into one submission', async t => {
  const { engine, rule, add, added, submitted } = fixture(t);
  engine.saveRule(rule);
  const first = article('03', 'one-url');
  const second = { ...article('04', 'other'), torrentURL: first.torrentURL };
  add('high', first, ['03', '04']);
  add('low', second, ['03', '04']);
  const { items } = await engine.run();
  assert.deepEqual(items.map(({ status }) => status), ['submitted', 'submitted']);
  assert.equal(added.length, 1);
  assert.deepEqual(submitted[0].selected, [0, 1]);
});

test('a disappeared or delayed task remains reserved after the readback budget is reached', async t => {
  const { engine, restart, rule, add, added, torrent } = fixture(t);
  engine.saveRule(rule);
  const first = article('05', 'one-url');
  add('high', first, ['05']);
  let reads = 0;
  torrent.reconcile = async () => { reads++; return null; };
  await engine.run();
  add('low', { ...article('06', 'second'), torrentURL: first.torrentURL }, ['06']);
  const recovered = restart();
  for (let round = 0; round < 5; round++) await recovered.run();
  assert.equal(reads, 3);
  assert.equal(added.length, 1);
  const pending = recovered.history().pending.find(item => item.intentId);
  assert.match(pending.reason, /上限/);
  await recovered.review(pending.id, { action: 'recheck' });
  assert.equal(added.length, 1);
  assert.equal(reads, 4);
});

test('a lost start response is reconciled without repeating add or start', async t => {
  const { engine, restart, rule, add, added, torrent, submitted } = fixture(t);
  engine.saveRule(rule);
  add('high', article('05'), ['05']);
  const start = torrent.start;
  torrent.start = async hash => {
    await start(hash);
    throw new AppError('lost start response', 504);
  };
  assert.equal((await engine.run()).items[0].status, 'awaiting_selection');
  await restart().run();
  assert.equal(added.length, 1);
  assert.equal(submitted.length, 1);
  assert.equal(engine.history().pending.length, 0);
});

test('permission or rate-limit responses prevent subsequent submissions to the same host', async t => {
  const { engine, rule, add, added, torrent } = fixture(t);
  engine.saveRule(rule);
  add('high', article('05'), ['05']);
  add('low', article('06'), ['06']);
  const submit = torrent.add;
  torrent.add = async plan => {
    added.push(plan);
    throw Object.assign(new AppError('upstream 429', 502), { upstreamStatus: 429 });
  };
  const { items } = await engine.run();
  assert.deepEqual(items.map(item => item.status), ['awaiting_add', 'review']);
  assert.equal(added.length, 1);
  torrent.add = submit;
  const intent = engine.history().pending.find(item => item.intentId);
  assert.equal(intent.sourceBlocked, true);
  await engine.review(intent.id, { action: 'resume-source' });
  await engine.run();
  assert.equal(added.length, 2);
  assert.notEqual(added[0].source, added[1].source);
});

test('an observed stopped task can be released only once its tag and hash are absent', async t => {
  const { engine, rule, add, torrent } = fixture(t);
  engine.saveRule(rule);
  add('high', article('05'), ['05-E06']);
  const { items } = await engine.run();
  const { intentId } = items[0];
  await assert.rejects(engine.review(intentId, { action: 'release-removed' }), /任务仍存在/);
  torrent.reconcile = async () => null;
  const result = await engine.review(intentId, { action: 'release-removed' });
  assert.equal(result.items[0].status, 'error');
  assert.equal(engine.history().pending.length, 0);
});

test('whole season callback replaces only owned episode tasks once the full pack finishes', async t => {
  const { engine, rule, add, added, submitted, torrent, jobs, restart } = fixture(t);
  engine.saveRule({ ...rule, packCategory: 'Packs' });
  add('high', article('01', 'old'), ['01']);
  await engine.run();
  add('high', { ...article('02', 'pack'), title: 'Example 2026 S01 全集' }, ['01', '02']);
  await engine.run();
  assert.deepEqual(added.map(job => job.category), ['TV', 'Packs']);
  assert.deepEqual(submitted[1].selected, [0, 1]);
  assert.equal(engine.settings().pollPackCompletion, false);
  const deleted = [];
  torrent.remove = async hash => {
    deleted.push(hash);
    jobs.delete(submitted.find(job => job.hash === hash).tag);
  };
  add('low', article('02', 'episode-while-pack-downloads'), ['02']);
  const pendingRound = await restart().run();
  assert.deepEqual(pendingRound.items.map(item => item.status), ['skipped']);
  assert.equal(added.length, 2);
  assert.deepEqual(deleted, []);
  assert.equal(jobs.has(submitted[0].tag), true);
  await engine.torrentCompleted(submitted[1].hash);
  assert.deepEqual(deleted, []);
  for (const file of jobs.get(submitted[1].tag).files) file.progress = 1;
  jobs.get(submitted[0].tag).state = 'uploading';
  await engine.run();
  assert.deepEqual(deleted, []);
  const restarted = restart();
  await restarted.torrentCompleted(submitted[1].hash);
  await restarted.torrentCompleted(submitted[1].hash);
  assert.deepEqual(deleted, [submitted[0].hash]);
  add('high', article('02', 'late-episode'), ['02']);
  assert.equal((await restarted.run()).items.find(item => item.title.includes('E02')).status, 'skipped');
  assert.equal(added.length, 2);
});

test('optional pack polling refuses old files outside their category directory', async t => {
  const { engine, rule, add, submitted, torrent, jobs } = fixture(t);
  engine.saveRule(rule);
  add('high', article('01'), ['01']);
  await engine.run();
  add('high', { ...article('02', 'pack'), title: 'Example 2026 S01 全集' }, ['01', '02']);
  await engine.run();
  for (const file of jobs.get(submitted[1].tag).files) file.progress = 1;
  jobs.get(submitted[0].tag).savePath = '/media/packs';
  torrent.remove = async () => assert.fail('out-of-scope old files');
  engine.setSettings({ intervalMinutes: 15, pollPackCompletion: true });
  await engine.run();
  assert.match(engine.history().runs[0].items[0].reason, /保留 1 个/);
});

test('category validation rejects nested directories', async t => {
  const { engine, rule, categories } = fixture(t);
  await engine.validateCategories(rule);
  categories.Packs.savePath = '/media/episodes/nested';
  await assert.rejects(engine.validateCategories(rule), /互不包含/);
});

test('a pack whose declared episode count disagrees with its files is never started', async t => {
  const { engine, rule, add, added, submitted } = fixture(t);
  engine.saveRule(rule);
  add('high', { ...article('02', 'pack'), title: 'Example 2026 全3集' }, ['01', '02']);
  const result = await engine.run();
  assert.equal(result.items[0].status, 'error');
  assert.equal(added[0].category, 'Packs');
  assert.equal(submitted.length, 0);
});

test('a full pack that misses an already scheduled episode does not remove any old tasks', async t => {
  const { engine, rule, add, submitted, torrent, jobs } = fixture(t);
  engine.saveRule(rule);
  add('high', article('01'), ['01']);
  add('high', article('03'), ['03']);
  await engine.run();
  add('high', { ...article('02', 'pack'), title: 'Example 2026 全集' }, ['01', '02']);
  await engine.run();
  const pack = submitted.at(-1);
  jobs.get(pack.tag).files.forEach(file => { file.progress = 1; });
  torrent.remove = async () => assert.fail('incomplete replacement');
  await engine.torrentCompleted(pack.hash);
  assert.match(engine.history().runs[0].items[0].reason, /保留全部/);
});

test('a lost removal response is reconciled after restart without deleting the same hash twice', async t => {
  const { engine, restart, rule, add, submitted, torrent, jobs } = fixture(t);
  engine.saveRule(rule);
  add('high', article('01'), ['01']);
  await engine.run();
  add('high', { ...article('02', 'pack'), title: 'Example 2026 全集' }, ['01', '02']);
  await engine.run();
  const [old, pack] = submitted;
  jobs.get(pack.tag).files.forEach(file => { file.progress = 1; });
  let removes = 0;
  torrent.remove = async hash => {
    assert.equal(hash, old.hash);
    removes++;
    jobs.delete(old.tag);
    throw new Error('response lost');
  };
  await engine.torrentCompleted(pack.hash);
  const restarted = restart();
  restarted.start();
  await restarted.active;
  assert.equal(removes, 1);
  assert.match(restarted.history().runs[0].items[0].reason, /1 个任务已不存在/);
  await restarted.close(1000);
});
