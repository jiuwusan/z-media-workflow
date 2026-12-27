const assert = require('node:assert/strict');
const { test } = require('node:test');
const { reviewSeasonCompletion, storageOverlaps } = require('../src/util/rss-download-replacement.ts');
const { RssDownloadReplacementService } = require('../src/service/rss-download-replacement.service.ts');

const file = (index, episode, progress = 1, priority = 1) => ({ index, name: 'Series/S02E' + episode + '.mkv', progress, priority });
const season = { seasonNumber: 2, episodes: '01,02,03', torrentFiles: [1, 2, 3] };

test('season completion checks selected file priorities and progress', () => {
  const files = [file(1, '01'), file(2, '02'), file(3, '03')];
  assert.equal(reviewSeasonCompletion(season.torrentFiles, files).status, 'verified');
  assert.equal(reviewSeasonCompletion(season.torrentFiles, [file(1, '01'), file(2, '02', 0.9), file(3, '03')]).status, 'waiting');
  assert.equal(reviewSeasonCompletion(season.torrentFiles, [...files, file(4, '04', 0, 0)]).status, 'verified');
  assert.equal(reviewSeasonCompletion(season.torrentFiles, [...files, file(4, '04')]).status, 'review');
  assert.equal(reviewSeasonCompletion([1, 2], [file(1, '01', 1, 6), file(2, '02'), file(3, '03')], true).status, 'verified');
});

test('storage checks detect shared and unverifiable paths', () => {
  assert.equal(storageOverlaps('/downloads/season', '/downloads/season/ep01.mkv'), true);
  assert.equal(storageOverlaps('/downloads//season', '/downloads/season/ep01.mkv'), true);
  assert.equal(storageOverlaps('/downloads/season', '/downloads/season-old'), false);
  assert.equal(storageOverlaps('D:\\Media\\Show', 'd:/media/show/E01.mkv'), true);
  assert.equal(storageOverlaps('/downloads/season', '/downloads/../other'), true);
});

function replacementHarness() {
  const seasonHash = 'a'.repeat(40);
  const episodeHash = 'b'.repeat(40);
  const settings = { enabled: true };
  const common = { mediaId: 'media', status: 'completed' };
  const whole = {
    ...common, ...season, id: 'season', type: 'season',
    media: { id: 'media', releaseYear: '2026', mixedDir: null, rootDir: 'season' },
    torrentHash: seasonHash, torrentFiles: [1, 2, 3], rssName: 'Feed', source: 'rss',
  };
  const old = {
    ...common, id: 'old', type: 'episode', torrentHash: episodeHash, episodes: '01',
    torrentFiles: [1], rssName: 'Feed', source: 'rss',
  };
  const torrents = [
    { hash: seasonHash, tags: ['Feed'], progress: 1, state: 'stalledUP', contentPath: '/media/season', savePath: '/media', category: 'seasons' },
    { hash: episodeHash, tags: ['Feed'], progress: 1, state: 'stoppedUP', contentPath: '/media/episodes', savePath: '/media', category: 'episodes' },
  ];
  const deleted = [];
  const records = [whole, old];
  const cached = new Map();
  const faults = { failDeleteTorrent: false, deleteRecord: false };
  const filter = criteria => records.filter(row => Object.entries(criteria).every(([key, value]) =>
    value?.type === 'in' ? value.value.includes(row[key]) : typeof value === 'object' ? Boolean(row[key]) : row[key] === value));
  const repository = {
    find: async ({ where }) => filter(where),
    findBy: async where => filter(where),
    countBy: async where => filter(where).length,
    delete: async criteria => {
      const target = records.find(row => row.id === criteria.id);
      assert.ok(target);
      assert.equal(criteria.type, 'episode');
      if (faults.deleteRecord) throw new Error('database unavailable');
      records.splice(records.indexOf(target), 1);
      return { affected: 1 };
    },
  };
  const client = {
    clientKey: 'client',
    torrents: async q => q?.hashes ? torrents.filter(task => task.hash === q.hashes) : [...torrents],
    deleteTorrentWithFiles: async hash => {
      if (faults.failDeleteTorrent) throw new Error('qbittorrent unavailable');
      const index = torrents.findIndex(task => task.hash === hash);
      deleted.push(hash);
      if (index >= 0) torrents.splice(index, 1);
    },
  };
  const service = new RssDownloadReplacementService(
    { getRepository: async () => repository, withAdvisoryLock: async (_key, work) => work() },
    { get: async () => settings },
    { snapshot: async () => ({ settings }) },
    { connect: async () => client },
    {
      getMany: async ids => new Map([...cached].filter(([id]) => ids.includes(id))),
      save: async (id, state) => { cached.set(id, structuredClone(state)); },
      delete: async id => { cached.delete(id); },
    },
  );
  return { service, whole, old, torrents, deleted, settings, faults, cached, records };
}

test('directly deletes old episode torrents and records on completed season without file priority or tag checks', async () => {
  const h = replacementHarness();
  // 即使没有标签、处于未完成状态、且不查文件优先级，也会直接清理旧分集。
  h.old.status = 'downloading';
  h.torrents[1].tags = [];
  h.torrents[1].progress = 0.5;
  h.torrents[1].state = 'stalledDL';
  await h.service.runOnce();
  assert.equal(h.cached.get(h.whole.id).status, 'verified');
  assert.equal(h.cached.has(h.old.id), false);
  assert.deepEqual(h.deleted, [h.old.torrentHash]);
  assert.deepEqual(h.records, [h.whole]);
});

test('retains old tasks overlapping with the new season directory or sharing the season hash, while deleting sibling episodes', async () => {
  const h = replacementHarness();
  // 与整季新目录重叠时坚决保留，防止误删新全集。
  h.torrents[1].contentPath = '/media/season/S02E01.mkv';
  await h.service.runOnce();
  assert.match(h.cached.get(h.old.id).reason, /路径重叠/);
  assert.deepEqual(h.deleted, []);
  assert.equal(h.records.length, 2);

  // 同剧同季多个旧分集位于独立分集目录时全部清理。
  h.torrents[1].contentPath = '/media/episodes/Show.S02/S02E01.mkv';
  const secondHash = 'd'.repeat(40);
  h.records.push({
    mediaId: 'media', status: 'completed', id: 'old-2', type: 'episode',
    torrentHash: secondHash, episodes: '02,03', torrentFiles: [1, 2], rssName: 'Feed', source: 'rss',
  });
  h.torrents.push({
    hash: secondHash, tags: [], progress: 1, state: 'stoppedUP',
    contentPath: '/media/episodes/Show.S02', savePath: '/media', category: 'episodes',
  });
  await h.service.runOnce();
  assert.deepEqual(h.deleted, [h.old.torrentHash, secondHash]);
  assert.deepEqual(h.records, [h.whole]);
});

test('retries failed qBittorrent or database deletions on next poll and cleans records whose torrent is already absent', async () => {
  const h = replacementHarness();
  h.faults.failDeleteTorrent = true;
  await h.service.runOnce();
  assert.equal(h.cached.get(h.old.id).status, 'failed');
  assert.deepEqual(h.records, [h.whole, h.old]);

  // 种子已被手动删除但数据库删除失败时，保留记录等待下轮重试，成功后清除。
  h.faults.failDeleteTorrent = false;
  h.torrents.pop();
  h.faults.deleteRecord = true;
  await h.service.runOnce();
  assert.deepEqual(h.records, [h.whole, h.old]);

  h.faults.deleteRecord = false;
  await h.service.runOnce();
  assert.deepEqual(h.records, [h.whole]);
  assert.deepEqual(h.deleted, []);
});

test('cleanup keeps episode records linked to another media ID', async () => {
  const h = replacementHarness();
  h.old.mediaId = 'unrelated-media';
  await h.service.runOnce();
  assert.deepEqual(h.records, [h.whole, h.old]);
  assert.deepEqual(h.deleted, []);
});

function jellyfinReplacementHarness(options = {}) {
  const seasonHash = 'a'.repeat(40);
  const episodeHash = 'b'.repeat(40);
  const settings = { enabled: true };
  const media = {
    id: 'media', name: 'Flowers Bloom', nameZh: '花落花开', releaseYear: '1995', seasonNumber: '01',
    mixedDir: '花落花开.Flowers.Bloom.S01.1995.Mixed',
    rootDir: '花落花开.Hua.Luo.Hua.Kai.S01.1995.2160p',
  };
  const whole = {
    id: 'season', mediaId: 'media', status: 'completed', type: 'season',
    seasonNumber: '01', episodes: '01,02,03', torrentFiles: [1, 2, 3],
    media, torrentHash: seasonHash, rssName: 'Feed', source: 'rss',
  };
  const old = {
    id: 'old', mediaId: 'media', status: 'completed', type: 'episode',
    episodes: '01', torrentFiles: [1], torrentHash: episodeHash, rssName: 'Feed', source: 'rss',
  };
  const torrents = [
    {
      hash: seasonHash, tags: ['Feed'], progress: 1, state: 'stalledUP',
      contentPath: '/MediasVol3/series/花落花开.Hua.Luo.Hua.Kai.S01.1995.2160p',
      savePath: '/MediasVol3/series', category: 'seasons',
    },
    {
      hash: episodeHash, tags: ['Feed'], progress: 1, state: 'stoppedUP',
      contentPath: '/MediasVol3/episodes/花落花开.Flowers.Bloom.S01.1995.Mixed',
      savePath: '/MediasVol3/episodes', category: 'episodes',
    },
  ];
  const records = options.noEpisodeRecords ? [whole] : [whole, old];
  if (options.noEpisodeRecords) torrents.pop();
  const recognitionUpdates = [];
  const mediaUpdates = [];
  const cached = new Map();
  let qbTorrentCalls = 0;
  let jfConnectCalls = 0;
  const filter = criteria => records.filter(row => Object.entries(criteria).every(([key, value]) =>
    value?.type === 'in' ? value.value.includes(row[key]) : typeof value === 'object' ? Boolean(row[key]) : row[key] === value));
  const recordRepo = {
    find: async ({ where }) => filter(where),
    findBy: async where => filter(where),
    countBy: async where => filter(where).length,
    delete: async criteria => {
      const target = records.find(row => row.id === criteria.id);
      records.splice(records.indexOf(target), 1);
      return { affected: 1 };
    },
  };
  const mediaRepo = {
    update: async (where, change) => {
      mediaUpdates.push({ where, change });
      if (where.id === media.id && where.mixedDir === media.mixedDir) {
        Object.assign(media, change);
        return { affected: 1 };
      }
      return { affected: 0 };
    },
  };
  const recognitionRepo = {
    update: async (where, change) => {
      recognitionUpdates.push({ where, change });
      return { affected: 1 };
    },
  };
  const qbClient = {
    clientKey: 'client',
    torrents: async q => {
      qbTorrentCalls++;
      return q?.hashes ? torrents.filter(task => task.hash === q.hashes) : [...torrents];
    },
    deleteTorrentWithFiles: async hash => {
      const idx = torrents.findIndex(task => task.hash === hash);
      if (idx >= 0) torrents.splice(idx, 1);
    },
  };
  const jfDeleted = [];
  const jfRefreshed = [];
  let failDelete = Boolean(options.failDelete);
  const jfLibraries = [{
    id: 'lib-tv', name: 'series', mediaType: 'series',
    locations: ['/MediasVol3/episodes', '/MediasVol3/series'],
  }];
  const jfSeries = options.jfSeries ?? [
    { id: 'jf-season', name: '花落花开', path: '/MediasVol3/series/花落花开.Hua.Luo.Hua.Kai.S01.1995.2160p' },
    { id: 'jf-old-mixed', name: '花落花开', path: '/MediasVol3/episodes/花落花开.Flowers.Bloom.S01.1995.Mixed' },
  ];
  const jfClient = {
    libraries: async () => jfLibraries,
    searchSeries: async term => options.emptySearch ? [] : jfSeries.filter(item => item.name.includes(term)),
    listSeries: async () => jfSeries,
    deleteItem: async id => {
      if (failDelete) throw new Error('jellyfin delete failed');
      jfDeleted.push(id);
      const idx = jfSeries.findIndex(item => item.id === id);
      if (idx >= 0) jfSeries.splice(idx, 1);
    },
    refreshLibrary: async id => { jfRefreshed.push(id); },
  };
  const jellyfinService = {
    connect: async () => {
      jfConnectCalls++;
      if (options.unconfigured) throw new Error('请先配置 Jellyfin 服务地址和 API Key');
      return jfClient;
    },
  };
  const service = new RssDownloadReplacementService(
    {
      getRepository: async entity => entity?.name === 'MediaRecognitionRecord'
        ? recognitionRepo
        : entity?.name === 'RssMedia'
          ? mediaRepo
          : recordRepo,
      withAdvisoryLock: async (_key, work) => work(),
    },
    { get: async () => settings },
    { snapshot: async () => ({ settings }) },
    { connect: async () => qbClient },
    {
      getMany: async ids => new Map([...cached].filter(([id]) => ids.includes(id))),
      save: async (id, state) => { cached.set(id, structuredClone(state)); },
      delete: async id => { cached.delete(id); },
    },
    undefined,
    jellyfinService,
  );
  return {
    service, media, whole, old, torrents, records, jfDeleted, jfRefreshed, recognitionUpdates, mediaUpdates,
    setFailDelete: value => { failDelete = value; },
    counts: () => ({ qbTorrentCalls, jfConnectCalls }),
  };
}

test('deletes the old episode Jellyfin series, marks recognition removed, and clears rss_media.mixed_dir', async () => {
  const h = jellyfinReplacementHarness();
  await h.service.runOnce();
  assert.deepEqual(h.records, [h.whole]);
  assert.deepEqual(h.jfDeleted, ['jf-old-mixed']);
  assert.deepEqual(h.recognitionUpdates, [{
    where: { jellyfinItemId: 'jf-old-mixed' },
    change: { status: 'removed', message: '整季替换已清理旧分集并从 Jellyfin 删除' },
  }]);
  assert.equal(h.media.mixedDir, null);
  assert.equal(h.mediaUpdates.length, 1);
  assert.deepEqual(h.jfRefreshed, []);

  // 稳态下再次轮询不再请求 qBittorrent 或 Jellyfin。
  const before = h.counts();
  await h.service.runOnce();
  assert.deepEqual(h.counts(), before);
});

test('falls back to listSeries when searchSeries misses due to title mismatch', async () => {
  const h = jellyfinReplacementHarness({ emptySearch: true });
  await h.service.runOnce();
  assert.deepEqual(h.jfDeleted, ['jf-old-mixed']);
  assert.equal(h.media.mixedDir, null);
  assert.equal(h.recognitionUpdates.length, 1);
});

test('cleans residual historical mixed_dir in Jellyfin even when no episode download records remain', async () => {
  const h = jellyfinReplacementHarness({ noEpisodeRecords: true });
  await h.service.runOnce();
  assert.deepEqual(h.jfDeleted, ['jf-old-mixed']);
  assert.equal(h.media.mixedDir, null);
  assert.equal(h.recognitionUpdates.length, 1);
});

test('clears mixed_dir directly when Jellyfin no longer has the residual episode directory', async () => {
  const h = jellyfinReplacementHarness({
    noEpisodeRecords: true,
    jfSeries: [{ id: 'jf-season', name: '花落花开', path: '/MediasVol3/series/花落花开.Hua.Luo.Hua.Kai.S01.1995.2160p' }],
  });
  await h.service.runOnce();
  assert.deepEqual(h.jfDeleted, []);
  assert.equal(h.media.mixedDir, null);
  assert.equal(h.mediaUpdates.length, 1);
});

test('keeps mixed_dir when Jellyfin deletion fails and retries cleanly on the next run', async () => {
  const h = jellyfinReplacementHarness({ failDelete: true });
  await h.service.runOnce();
  assert.deepEqual(h.records, [h.whole]);
  assert.deepEqual(h.jfDeleted, []);
  assert.deepEqual(h.jfRefreshed, ['lib-tv']);
  assert.equal(h.media.mixedDir, '花落花开.Flowers.Bloom.S01.1995.Mixed');

  // 下一轮虽然已无 episode 记录（cleanedAny = false），仍会根据非空 mixed_dir 自动重试并最终置空。
  h.setFailDelete(false);
  await h.service.runOnce();
  assert.deepEqual(h.jfDeleted, ['jf-old-mixed']);
  assert.equal(h.media.mixedDir, null);
});

test('skips Jellyfin deletion and retains mixed_dir while another torrent still occupies the old episode directory', async () => {
  const h = jellyfinReplacementHarness();
  h.torrents.push({
    hash: 'e'.repeat(40), tags: ['Manual'], progress: 1, state: 'stalledUP',
    contentPath: '/MediasVol3/episodes/花落花开.Flowers.Bloom.S01.1995.Mixed',
    savePath: '/MediasVol3/episodes', category: 'episodes',
  });
  await h.service.runOnce();
  assert.deepEqual(h.records, [h.whole]);
  assert.deepEqual(h.jfDeleted, []);
  assert.equal(h.media.mixedDir, '花落花开.Flowers.Bloom.S01.1995.Mixed');
});
