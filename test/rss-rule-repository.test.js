import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { openWorkflowDatabase } from '../src/storage/database.js';
import { RssRuleRepository } from '../src/storage/rss-rule-repository.js';

function setup(t, filename = ':memory:') {
  const database = openWorkflowDatabase(filename);
  t.after(() => database.close());
  return database;
}

function rule(id, overrides = {}) {
  return { id, name: '示例剧', priority: 0, createdAt: '2026-12-02T10:00:00Z', revision: 1, fullScan: true, enabled: true, ...overrides };
}

function intent(id, episodes) {
  return { id, hash: 'a'.repeat(40), category: '电视剧', tag: 'rss', source: 'fixture', files: [], selected: [], episodes, status: 'prepared' };
}

test('keeps same-time rules in insertion order after updates and isolates scheduler settings', t => {
  const database = setup(t);
  const first = new RssRuleRepository(database, 'qbt-1');
  const second = new RssRuleRepository(database, 'qbt-2');
  first.saveRule(rule('z'));
  first.saveRule(rule('a'));
  first.saveRule(rule('z', { revision: 2 }));
  second.saveRule(rule('z', { enabled: false }));

  assert.deepEqual(first.listRules().map(({ id, revision }) => [id, revision]), [['z', 2], ['a', 1]]);
  assert.equal(second.listRules()[0].enabled, false);
  assert.deepEqual(first.getSettings(), { intervalMinutes: 15 });
  assert.deepEqual(first.setSettings(30), { intervalMinutes: 30 });
  assert.deepEqual(first.getSettings(), { intervalMinutes: 30 });
  assert.deepEqual(second.getSettings(), { intervalMinutes: 15 });
});

test('reopens saved retry work and drops pending work when its rule is deleted', t => {
  const directory = mkdtempSync(path.join(tmpdir(), 'rss-rule-repo-'));
  let database;
  t.after(() => {
    database?.close();
    rmSync(directory, { recursive: true, force: true });
  });
  const filename = path.join(directory, 'workflow.sqlite');
  database = openWorkflowDatabase(filename);
  let rss = new RssRuleRepository(database, 'qbt-1');
  rss.saveRule(rule('one'));
  rss.saveRule(rule('two'));
  rss.saveArticle('one', 'article-1', { id: 'review-1', title: '示例剧', status: 'review' });
  rss.saveArticle('one', 'article-2', { id: 'retry-2', status: 'retry' });
  rss.saveArticle('two', 'article-2', { id: 'done-2', status: 'done' });
  rss.addHistory({ id: 'run-1', items: [{ title: '示例剧' }] });
  database.close();

  database = openWorkflowDatabase(filename);
  rss = new RssRuleRepository(database, 'qbt-1');
  assert.deepEqual(rss.getArticle('one', 'article-2'), { id: 'retry-2', status: 'retry' });
  assert.equal(rss.getReview('review-1').title, '示例剧');
  assert.equal(rss.getReview('retry-2'), null);
  assert.deepEqual(rss.pending('one').map(item => item.id), ['review-1', 'retry-2']);
  assert.deepEqual(rss.pending('two'), []);
  assert.equal(rss.deleteRule('one'), true);
  assert.equal(rss.getArticle('one', 'article-2'), null);
  assert.deepEqual(rss.history(), { runs: [{ id: 'run-1', items: [{ title: '示例剧' }] }], pending: [] });
});

test('reserves all episodes together and keeps unresolved or submitted reservations covered', t => {
  const database = setup(t);
  const rss = new RssRuleRepository(database, 'qbt-1');
  const other = new RssRuleRepository(database, 'qbt-2');
  assert.equal(rss.reserve(intent('first', ['S01E03'])), true);
  assert.equal(rss.reserve(intent('conflicting', ['S01E04', 'S01E03'])), false);
  assert.equal(rss.covered('S01E04'), false);
  assert.equal(rss.getIntent('conflicting'), null);
  assert.equal(other.reserve(intent('first', ['S01E03'])), true);
  assert.equal(rss.reserve(intent('first', ['S01E09'])), false);
  assert.equal(rss.covered('S01E09'), false);
  assert.equal(rss.finishIntent('first', 'uncertain').status, 'uncertain');
  assert.deepEqual(rss.intents().map(({ id }) => id), ['first']);
  assert.equal(rss.covered('S01E03'), true);
  assert.equal(rss.finishIntent('first', 'released').status, 'released');
  assert.equal(rss.covered('S01E03'), false);
  assert.equal(rss.reserve(intent('second', ['S01E03', 'S01E04'])), true);
  rss.finishIntent('second', 'submitted');
  assert.deepEqual(rss.intents(), []);
  assert.equal(rss.reserve(intent('third', ['S01E04'])), false);
  assert.equal(other.covered('S01E04'), false);
});

test('tracks submitted delivery without changing the episode ledger', t => {
  const database = setup(t);
  const rss = new RssRuleRepository(database, 'qbt-1');
  const other = new RssRuleRepository(database, 'qbt-2');
  rss.reserve(intent('ready', ['S01E01']));
  rss.reserve(intent('failed', ['S01E02']));
  rss.reserve(intent('prepared', ['S01E03']));
  other.reserve(intent('ready', ['S01E01']));
  rss.finishIntent('ready', 'submitted');
  rss.finishIntent('failed', 'submitted');
  other.finishIntent('ready', 'submitted');

  assert.deepEqual(rss.submittedIntents().map(({ id }) => id), ['ready', 'failed']);
  assert.equal(rss.setDelivery('prepared', 'completed'), null);
  assert.equal(rss.setDelivery('ready', 'downloading').delivery, 'downloading');
  assert.equal(rss.submittedIntents()[0].delivery, 'downloading');
  rss.setDelivery('ready', 'completed');
  rss.setDelivery('failed', 'failed');

  assert.equal(rss.getIntent('ready').status, 'submitted');
  assert.equal(rss.getIntent('ready').delivery, 'completed');
  assert.equal(rss.getIntent('failed').delivery, 'failed');
  assert.equal(rss.covered('S01E01'), true);
  assert.equal(rss.covered('S01E02'), true);
  assert.deepEqual(rss.submittedIntents(), []);
  assert.deepEqual(other.submittedIntents().map(({ id }) => id), ['ready']);
});

test('history returns the latest 50 runs in the configured instance', t => {
  const database = setup(t);
  const rss = new RssRuleRepository(database, 'qbt-1');
  const other = new RssRuleRepository(database, 'qbt-2');
  for (let index = 1; index <= 52; index++) rss.addHistory({ id: `run-${index}` });
  other.addHistory({ id: 'other-run' });

  const { runs } = rss.history();
  assert.equal(runs.length, 50);
  assert.equal(runs[0].id, 'run-52');
  assert.equal(runs[49].id, 'run-3');
  assert.deepEqual(other.history().runs, [{ id: 'other-run' }]);
});

test('only failed submitted receipts can release episode coverage', t => {
  const database = setup(t);
  const rss = new RssRuleRepository(database, 'qbt-1');
  const other = new RssRuleRepository(database, 'qbt-2');
  rss.reserve(intent('shared', ['S01E01', 'S01E02']));
  rss.reserve(intent('finished', ['S01E03']));
  other.reserve(intent('shared', ['S01E01']));
  rss.finishIntent('shared', 'submitted');
  rss.finishIntent('finished', 'submitted');
  other.finishIntent('shared', 'submitted');
  rss.setDelivery('shared', 'failed');
  rss.setDelivery('finished', 'completed');

  assert.deepEqual(rss.failedIntents().map(({ id }) => id), ['shared']);
  assert.deepEqual(other.failedIntents(), []);
  assert.equal(other.releaseFailed('shared'), null);
  assert.equal(rss.releaseFailed('finished'), null);
  assert.equal(rss.covered('S01E03'), true);
  assert.equal(rss.releaseFailed('shared').status, 'released');
  assert.equal(rss.covered('S01E01'), false);
  assert.equal(rss.covered('S01E02'), false);
  assert.equal(other.covered('S01E01'), true);
  assert.equal(rss.reserve(intent('retry-shared', ['S01E01', 'S01E02'])), true);
  assert.deepEqual(rss.failedIntents(), []);
});

test('prunes stale cache rows without removing present article keys or other scopes', t => {
  const database = setup(t);
  const rss = new RssRuleRepository(database, 'qbt-1');
  const other = new RssRuleRepository(database, 'qbt-2');
  rss.setCache('article', 'present', { season: 1 }, 1);
  rss.setCache('article', 'absent', { season: 2 }, 1);
  rss.setCache('template', 'old', { season: 3 }, 1);
  rss.setCache('template', 'recent', { season: 4 }, 100);
  other.setCache('article', 'absent', { season: 5 }, 1);
  rss.pruneCache({ articleBefore: 50, templateBefore: 50, presentKeys: new Set(['present']), now: 100 });

  assert.deepEqual(rss.getCache('article', 'present'), { season: 1 });
  assert.equal(rss.getCache('article', 'absent'), null);
  assert.equal(rss.getCache('template', 'old'), null);
  assert.deepEqual(rss.getCache('template', 'recent'), { season: 4 });
  assert.deepEqual(other.getCache('article', 'absent'), { season: 5 });

  rss.pruneCache({ articleBefore: 90, templateBefore: 90, presentKeys: [], now: 140 });
  assert.deepEqual(rss.getCache('article', 'present'), { season: 1 });
  rss.pruneCache({ articleBefore: 110, templateBefore: 110, presentKeys: [], now: 160 });
  assert.equal(rss.getCache('article', 'present'), null);
});
