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
  const entries = new Map(), submitted = [], calls = [];
  const torrent = {
    metadata: async source => entries.get(source),
    inspect: async () => null,
    submit: async plan => { submitted.push(plan); }
  };
  const identify = async title => { calls.push(title); return options.identify ? options.identify(title) : { name: 'Example', year: 2026 }; };
  const engine = new RssRuleEngine({ repository, torrent, identify, model: 'mock', qbittorrent: { rss: async () => feeds, categories: async () => ({ TV: {} }) } });
  const add = (where, row, episodes) => {
    feeds[where].articles.push(row);
    entries.set(row.torrentURL, { hash: (entries.size + 1).toString(16).padStart(40, '0'), files: episodes.map((episode, index) => ({ index, name: `Example.S01E${episode}.mkv` })) });
  };
  const rule = { enabled: true, name: 'Example', category: 'TV', feeds: [high, low] };
  return { engine, rule, add, submitted, calls, repository, torrent };
}

test('RSS rounds select only wanted files and keep the first accepted source across rounds', async t => {
  const { engine, rule, add, submitted } = fixture(t);
  engine.saveRule(rule);
  add('low', article('03'), ['01', '02', '03']);
  await engine.run();
  assert.deepEqual(submitted.map(plan => plan.selected), [[0, 1, 2]]);
  add('low', article('04'), ['03', '04']);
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
  const upgrade = article('04', 'upgrade');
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
  const { engine, rule, add, submitted, torrent, repository } = fixture(t);
  let attempts = 0;
  torrent.submit = async plan => {
    submitted.push(plan);
    if (attempts++ === 0) throw new AppError('test start response lost', 504);
  };
  engine.saveRule(rule);
  add('high', article('05', 'preferred'), ['05']);
  add('low', article('05', 'fallback'), ['05']);
  const first = await engine.run();
  assert.deepEqual(first.items.map(item => item.status), ['retry', 'skipped']);
  assert.equal(repository.intents()[0].status, 'uncertain');
  await engine.run();
  assert.equal(repository.intents().length, 0);
  assert.equal(submitted.length, 2);
  assert.equal(submitted[1].tag, submitted[0].tag);
});

test('editing a rule during metadata lookup leaves old results unsubmitted', async t => {
  const { engine, rule, add, submitted, torrent } = fixture(t);
  const saved = engine.saveRule(rule);
  add('high', article('05'), ['05']);
  const metadata = torrent.metadata;
  torrent.metadata = async source => {
    engine.saveRule({ ...rule, include: '2160p' }, saved.id);
    return metadata(source);
  };
  await engine.run();
  assert.equal(submitted.length, 0);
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

test('a metadata timeout does not repeat successful AI title identification', async t => {
  const { engine, rule, add, calls, torrent, submitted } = fixture(t);
  engine.saveRule(rule);
  add('high', article('05'), ['05']);
  const metadata = torrent.metadata;
  let first = true;
  torrent.metadata = async source => {
    if (first) { first = false; throw new AppError('test metadata pending', 504); }
    return metadata(source);
  };
  assert.equal((await engine.run()).items[0].status, 'retry');
  assert.equal((await engine.run()).items[0].recognition, 'article');
  assert.equal(submitted.length, 1);
  assert.equal(calls.length, 1);
});

test('matching an old same-hash task only records its selected episodes and leaves the task untouched', async t => {
  const { engine, rule, add, torrent, submitted, repository } = fixture(t);
  engine.saveRule(rule);
  const legacy = article('05', 'legacy');
  add('high', legacy, ['03', '04', '05']);
  add('low', article('05', 'alternate'), ['03', '04', '05']);
  const { hash, files } = await torrent.metadata(legacy.torrentURL);
  const metadata = torrent.metadata;
  torrent.metadata = async source => source === legacy.torrentURL
    ? { hash, files: files.map(file => ({ ...file, name: `original-${file.index}.mkv` })) }
    : metadata(source);
  let legacyPresent = true;
  torrent.inspect = async value => value === hash && legacyPresent ? {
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
  add('low', article('04', 'after-removal'), ['03', '04']);
  await engine.run();
  assert.deepEqual(submitted.at(-1).selected, [1]);
});

test('an old task reporting missing files does not establish episode coverage', async t => {
  const { engine, rule, add, torrent, submitted } = fixture(t);
  engine.saveRule(rule);
  const legacy = article('05', 'missing');
  add('high', legacy, ['05']);
  add('low', article('05', 'alternate'), ['05']);
  const { hash, files } = await torrent.metadata(legacy.torrentURL);
  torrent.inspect = async value => value === hash ? { hash, tags: [], state: 'missingFiles', files: files.map(file => ({ ...file, priority: 1, progress: 1 })) } : null;
  const actual = await engine.run();
  assert.deepEqual(actual.items.map(item => item.status), ['retry', 'submitted']);
  assert.deepEqual(submitted.map(plan => plan.source), ['https://rss.test/torrent/alternate']);
});
