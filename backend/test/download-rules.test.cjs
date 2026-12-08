const assert = require('node:assert/strict');
const { test } = require('node:test');
const { categoryRoots, episodeMarkers, matchTitle, selectEpisodes, workKey } = require('../dist/util/download-series');

test('exclusion wins, with per-line matching and case-insensitive keywords', () => {
  assert.equal(matchTitle({ mode: 'keyword', include: 'Web-DL\nBluRay', exclude: 'sample' }, '示例 WEB-DL'), true);
  assert.equal(matchTitle({ mode: 'regex', include: 'WEB|1080p', exclude: 'sample$' }, '示例 WEB sample'), false);
  assert.equal(matchTitle({ mode: 'regex', include: '', exclude: '' }, '任意标题'), true);
});

test('recognizes season, episode ranges and explicit complete seasons', () => {
  assert.deepEqual(episodeMarkers('示例 S02E03-E05 1080p'), { season: 2, episodes: [3, 4, 5], pack: false, conflict: false });
  assert.deepEqual(episodeMarkers('示例 第 04 集').episodes, [4]);
  assert.equal(episodeMarkers('示例 全12集').pack, true);
  assert.equal(episodeMarkers('示例 S01E01 S02E02').conflict, true);
  assert.notEqual(workKey({ work: 'Example', year: 2026, season: 1 }), workKey({ work: 'Example', year: 2026, season: 2 }));
});

test('recognizes the HDSky season pack label without an explicit episode total', () => {
  for (const label of ['剧集(合集)', '剧集（合集）', '剧集 ( 合集 )']) {
    assert.deepEqual(episodeMarkers(`[TV Series/${label}] Example S01 2160p`),
      { season: 1, episodes: [], pack: true, conflict: false });
  }
  assert.equal(episodeMarkers('[TV Series/剧集(合集)] Example S01 全28集').expectedPackCount, 28);
  assert.equal(episodeMarkers('[TV Series/剧集(分集)] Example S01E01-E28').pack, false);
  assert.equal(episodeMarkers('[TV Series/剧集(合集)] Example S01 非全集').pack, false);
});

test('partial torrents select only the necessary files and stop on inconsistent seasons', () => {
  const files = [
    { index: 1, name: 'show/S01E03.mkv', priority: 1 },
    { index: 2, name: 'show/S01E04.mkv', priority: 1 },
    { index: 3, name: 'show/sample.mkv', priority: 1 },
  ];
  assert.deepEqual(selectEpisodes({ identity: { work: 'Example', season: 1 }, episodes: [4], pack: false }, files),
    { indexes: [2], episodes: [4] });
  assert.equal(selectEpisodes({ identity: { work: 'Example', season: 2 }, episodes: [4], pack: false }, files), null);
  assert.equal(selectEpisodes({ identity: { work: 'Example', season: 1 }, episodes: [], pack: true }, files), null);
});

test('season replacement requires disjoint absolute save paths', () => {
  const one = { name: 'episode', savePath: '/downloads/episodes' };
  assert.equal(categoryRoots([one, { name: 'pack', savePath: '/downloads/episodes/packs' }], 'episode', 'pack'), null);
  assert.deepEqual(categoryRoots([one, { name: 'pack', savePath: '/downloads/packs' }], 'episode', 'pack'),
    { episodeRoot: '/downloads/episodes', seasonRoot: '/downloads/packs' });
});
