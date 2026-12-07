const assert = require('node:assert/strict');
const { test } = require('node:test');
const { TorrentWorkflowService } = require('../dist/service/torrent-workflow.service');
const { MediaWorkflowService } = require('../dist/service/media-workflow.service');

const candidate = { id: 'candidate', title: 'Example', year: 2026, providerIds: { Tmdb: '123' } };
const target = { id: 'item', title: 'Original', type: 'Movie', path: '/movies/Example.2026.mkv', providerIds: {} };
const stamp = new Date(0).toISOString();
const torrent = (hash, addedAt = 1) => ({ hash, name: hash, addedAt, savePath: '/downloads', contentPath: '/downloads/' + hash });

function task(id, kind, data, result = {}) {
  return { id, kind, title: id, data, result, state: 'running', stage: '', items: [], candidates: [],
    availableAt: 0, createdAt: stamp, updatedAt: stamp };
}

function repo(...rows) {
  const all = new Map(rows.map(row => [row.id, row]));
  return {
    confirmed: async () => new Set(),
    confirmMedia: async () => {},
    get: async id => all.get(id),
    change: async (id, callback) => callback(all.get(id)),
  };
}

test('ambiguous recognition waits for confirmation without changing Jellyfin metadata', async () => {
  const entry = task('ambiguous', 'recognition', { mediaId: target.id, mode: 'apply' });
  let writes = 0;
  const jellyfin = {
    withConnection: work => work('jellyfin'),
    item: async () => target,
    search: async () => [candidate, { ...candidate, id: 'other', providerIds: { Imdb: 'tt123' } }],
    apply: async () => { writes++; },
  };
  const service = new MediaWorkflowService(repo(entry), jellyfin, { identify: async () => ({ work: 'Example', year: 2026 }) }, {});
  await service.execute(entry);
  assert.equal(entry.state, 'review');
  assert.equal(entry.candidates.length, 2);
  assert.equal(writes, 0);
});

test('an interrupted metadata save is recovered by readback without applying a second time', async () => {
  const entry = task('recovered', 'recognition', {
    mediaId: target.id, mediaInstance: 'jellyfin', target, mode: 'apply',
    intent: { type: 'media', instance: 'jellyfin', target, candidate, title: candidate.title, year: candidate.year },
  });
  let writes = 0;
  let refreshes = 0;
  let confirmations = 0;
  const jellyfin = {
    withConnection: work => work('jellyfin'),
    item: async () => ({ ...target, title: candidate.title, year: candidate.year, providerIds: candidate.providerIds }),
    apply: async () => { writes++; },
    refreshItem: async () => { refreshes++; },
  };
  const store = { ...repo(entry), confirmMedia: async () => { confirmations++; } };
  const service = new MediaWorkflowService(store, jellyfin, {}, {});
  await service.execute(entry);
  assert.equal(entry.state, 'completed');
  assert.equal(entry.data.intent, undefined);
  assert.equal(writes, 0);
  assert.equal(refreshes, 1);
  assert.equal(confirmations, 1);
});

test('cleanup only uses a fixed preview, skips changed states and defaults to keeping downloaded files', async () => {
  const preview = { ...task('preview', 'cleanup-preview', { instance: 'qbit', deleteFiles: false,
    cleanupTargets: [torrent('missing'), torrent('recovered'), torrent('re-added')] }, {
    candidates: [torrent('missing'), torrent('recovered'), torrent('re-added')],
  }), state: 'completed' };
  const run = task('cleanup', 'cleanup', { instance: 'qbit', previewId: preview.id, deleteFiles: false });
  const calls = [];
  const current = new Map([['missing', 'missingFiles'], ['recovered', 'uploading'], ['later', 'missingFiles'], ['re-added', 'missingFiles']]);
  const qbit = {
    withQbittorrentConnection: work => work('qbit'),
    findTorrent: async ({ hash }) => current.has(hash)
      ? { ...torrent(hash, hash === 're-added' ? 2 : 1), state: current.get(hash) } : null,
    async removeTorrent(hash, deleteFiles) { calls.push({ hash, deleteFiles }); current.delete(hash); },
  };
  await new TorrentWorkflowService(repo(preview, run), qbit, {}).execute(run);
  assert.deepEqual(calls, [{ hash: 'missing', deleteFiles: false }]);
  assert.deepEqual(run.result, { deleted: 1, skipped: 2, failed: 0 });
});

test('an uncertain cleanup is read back without issuing the same delete request again', async () => {
  const preview = { ...task('preview', 'cleanup-preview', { instance: 'qbit', deleteFiles: true,
    cleanupTargets: [torrent('candidate')] }, {
    candidates: [torrent('candidate')],
  }), state: 'completed' };
  const run = task('cleanup', 'cleanup', { instance: 'qbit', previewId: preview.id, deleteFiles: true, verificationChecks: 2,
    intent: { type: 'remove', instance: 'qbit', hash: 'candidate', deleteFiles: true } });
  let deletes = 0;
  const upstream = {
    withQbittorrentConnection: work => work('qbit'),
    findTorrent: async () => ({ ...torrent('candidate'), state: 'missingFiles' }),
    removeTorrent: async () => { deletes++; },
  };
  await new TorrentWorkflowService(repo(preview, run), upstream, {}).execute(run);
  assert.equal(deletes, 0);
  assert.equal(run.state, 'failed');
  assert.equal(run.data.intent.type, 'remove');
});

test('completion only queues media matching the finished seed, not unrelated entries in the library', async () => {
  const parent = task('parent', 'completed', {
    hash: 'seed', refreshed: true, libraries: ['movies'], mediaInstance: 'jellyfin',
    completedFiles: [{ libraryId: 'movies', path: '/movies/New.mkv' }],
  });
  const children = [];
  const store = { ...repo(parent), async enqueue(_kind, _title, data) {
    children.push(data);
    return { id: data.mediaId, state: 'queued' };
  } };
  const jellyfin = {
    withConnection: work => work('jellyfin'),
    list: async () => ({ items: [
      { id: 'new', title: 'New', type: 'Movie', path: '/movies/New.mkv' },
      { id: 'old', title: 'Old', type: 'Movie', path: '/movies/Old.mkv' },
    ], total: 2 }),
  };
  await new MediaWorkflowService(store, jellyfin, {}, {}).execute(parent);
  assert.deepEqual(children.map(({ mediaId, libraryId }) => ({ mediaId, libraryId })), [{ mediaId: 'new', libraryId: 'movies' }]);
});
