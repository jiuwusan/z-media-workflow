import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import test from 'node:test';
import { RssTorrentService, rssSourceHashes } from '../src/service/rss-torrent.js';

const hash = 'a'.repeat(40);
const source = 'https://tracker.example/download?name=%E5%89%A7%E9%9B%86&key=abc%2Bdef%26ghi';
const files = [{ index: 4, name: 'Series/S01E01.mkv' }, { index: 9, name: 'Series/S01E02.mkv' }];
const tag = 'rss-series-example';
const category = '电视剧';
const job = { source, hash, files, selected: [9], category, tag };

test('direct URL add reconciles a 202 by tag and selects real file indexes before starting', async t => {
  const calls = [];
  const chosen = new Map([[4, 1], [9, 0]]);
  let stopped = true;
  let added = false;
  const server = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    const url = new URL(req.url, 'http://localhost');
    const path = url.pathname.replace('/proxy/api/v2/', '');
    const input = Object.fromEntries(req.method === 'POST' ? new URLSearchParams(body) : url.searchParams);
    calls.push({ path, input, method: req.method, authorization: req.headers.authorization });
    const reply = (status, data) => {
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(data));
    };
    if (path === 'torrents/add') {
      added = true;
      return reply(202, { success_count: 0, pending_count: 1, failure_count: 0, added_torrent_ids: [] });
    }
    if (path === 'torrents/info') return reply(200, added ? [{ hash, category, tags: 'existing, ' + tag, state: stopped ? 'stoppedDL' : 'downloading' }] : []);
    if (path === 'torrents/files') return reply(200, files.map(file => ({ ...file, priority: chosen.get(file.index), progress: file.index === 9 && !stopped ? 1 : 0 })));
    if (path === 'torrents/filePrio' && stopped) {
      for (const id of input.id.split('|')) chosen.set(Number(id), Number(input.priority));
      return reply(200);
    }
    if (path === 'torrents/start' && chosen.get(4) === 0 && chosen.get(9) === 1) {
      stopped = false;
      return reply(200);
    }
    return reply(404);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const base = 'http://127.0.0.1:' + server.address().port + '/proxy/';
  const service = new RssTorrentService({ qbtUrl: base, qbtKey: 'synthetic-key' });
  const intent = { ...job, hash: undefined };
  assert.equal(await service.add(intent), null);
  const observed = await service.reconcile(intent);
  assert.equal(observed.hash, hash);
  assert.deepEqual(observed.tags, ['existing', tag]);
  await service.select(job, observed);
  await service.start(hash);
  const inspection = await service.reconcile(job);
  assert.equal(inspection.active, true);
  assert.equal(inspection.files[1].complete, true);
  assert.ok(calls.every(call => call.authorization === 'Bearer synthetic-key'));
  assert.deepEqual(calls.map(call => call.path), [
    'torrents/add', 'torrents/info', 'torrents/files', 'torrents/filePrio', 'torrents/filePrio',
    'torrents/info', 'torrents/files', 'torrents/start', 'torrents/info', 'torrents/files'
  ]);
  assert.deepEqual(calls[0].input, { urls: source, stopped: 'true', category, tags: tag, contentLayout: 'Original' });
  assert.equal(calls[0].method, 'POST');
  assert.deepEqual(calls[1].input, { tag });
  assert.deepEqual(calls.slice(3, 5).map(call => call.input).sort((a, b) => a.id.localeCompare(b.id)), [
    { hash, id: '4', priority: '0' }, { hash, id: '9', priority: '1' }
  ]);
});

test('qBittorrent add returns the unique hash from a successful response', async () => {
  const service = new RssTorrentService({}, { http: async () => ({ status: 200, data: {
    success_count: 1, pending_count: 0, failure_count: 0, added_torrent_ids: [hash]
  } }) });
  assert.equal(await service.add(job), hash);
});

test('reconciliation rejects an unmanaged or wrong-category task returned by qBittorrent', async () => {
  for (const row of [{ category, tags: 'manual' }, { category: 'Other', tags: tag }]) {
    const service = new RssTorrentService({}, { http: async path => {
      assert.equal(path, 'torrents/info');
      return [{ hash, ...row, state: 'stoppedDL' }];
    } });
    await assert.rejects(service.reconcile(job), { status: 409, code: 'RSS_TORRENT_CONFLICT' });
  }
});

test('an owned stopped task whose file priority did not change fails readback', async () => {
  const service = new RssTorrentService({}, { http: async endpoint => {
    if (endpoint === 'torrents/info') return [{ hash, category, tags: tag, state: 'stoppedDL' }];
    if (endpoint === 'torrents/files') return { status: 200, data: files.map(file => ({ ...file, priority: 1 })) };
    if (endpoint !== 'torrents/filePrio') assert.fail(endpoint);
  } });
  const observed = await service.reconcile(job);
  await assert.rejects(service.select(job, observed), { status: 409, code: 'RSS_TORRENT_SELECTION' });
});

test('a files lookup race does not report confirmed torrent absence', async () => {
  let found = true;
  const service = new RssTorrentService({}, { http: async endpoint => {
    if (endpoint === 'torrents/info') return found ? [{ hash, category, tags: tag, state: 'stoppedDL' }] : [];
    if (endpoint === 'torrents/files') throw Object.assign(new Error('Not Found'), { upstreamStatus: 404 });
    assert.fail(endpoint);
  } });
  await assert.rejects(service.inspect(hash), { status: 504, code: 'RSS_SUBMIT_UNCONFIRMED' });
  found = false;
  assert.equal(await service.inspect(hash), null);
});

test('source validation obtains magnet hashes locally and rejects malformed sources without upstream traffic', async () => {
  const v2 = 'b'.repeat(64);
  const service = new RssTorrentService({}, { http: async path => assert.fail(path) });
  assert.deepEqual(rssSourceHashes(source), []);
  assert.deepEqual(rssSourceHashes('magnet:?xt=urn:btih:' + hash + '&xt=urn:btmh:1220' + v2), [hash, v2]);
  assert.deepEqual(rssSourceHashes('magnet:?xt=urn:btih:' + 'A'.repeat(32)), ['0'.repeat(40)]);
  for (const invalid of ['file:///tmp/test', source + '\n' + source, 'https:tracker.example/file', 'https://name:password@tracker.example/file', 'magnet:?xt=none']) {
    await assert.rejects(service.add({ ...job, source: invalid }), { status: 400 });
  }
});

test('season replacement removes one explicit hash with its download files', async () => {
  const service = new RssTorrentService({}, { http: async (endpoint, options) => {
    assert.equal(endpoint, 'torrents/delete');
    assert.deepEqual(options, { method: 'POST', form: { hashes: hash, deleteFiles: true }, includeStatus: true });
  } });
  assert.throws(() => service.remove('all'), /hash/);
  await service.remove(hash);
});
