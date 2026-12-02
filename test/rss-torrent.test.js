import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import test from 'node:test';
import { RssTorrentService } from '../src/service/rss-torrent.js';

const hash = 'a'.repeat(40);
const source = 'https://tracker.example/download?name=%E5%89%A7%E9%9B%86&key=abc%2Bdef%26ghi';
const files = [{ index: 0, name: 'Series/S01E01.mkv' }, { index: 1, name: 'Series/S01E02.mkv' }];
const tag = 'rss-series-example';
const category = '电视剧';
const job = { source, hash, files, selected: [1], category, tag };
const metadata = { hash, infohash_v1: hash, infohash_v2: '', info: { files: files.map(file => ({ path: file.name, length: 1000 })) } };

test('qBittorrent 5.2.3 handles HTTP metadata and adds one stopped torrent with verified priorities before starting', async t => {
  const calls = [];
  let fetches = 0;
  let stopped = true;
  let added = false;
  const server = createServer(async (req, res) => {
    for await (const chunk of req) req.received = (req.received ?? '') + chunk;
    const url = new URL(req.url, 'http://localhost');
    const path = url.pathname.replace('/proxy/api/v2/', '');
    const input = req.method === 'POST' ? Object.fromEntries(new URLSearchParams(req.received)) : Object.fromEntries(url.searchParams);
    calls.push({ path, input, method: req.method, authorization: req.headers.authorization });
    const reply = (status, body) => {
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(body));
    };
    if (path === 'torrents/fetchMetadata') return ++fetches === 1 ? reply(202, {}) : reply(200, metadata);
    if (path === 'torrents/info') return reply(200, added ? [{ hash, category, tags: `existing, ${tag}`, state: stopped ? 'stoppedDL' : 'downloading' }] : []);
    if (path === 'torrents/files') return reply(200, files.map(file => ({ ...file, priority: file.index, progress: file.index === 1 && !stopped ? 1 : undefined })));
    if (path === 'torrents/categories') return reply(200, { [category]: { name: category, savePath: '/synthetic' } });
    if (path === 'torrents/add') {
      added = true;
      return reply(200, { success_count: 1, pending_count: 0, failure_count: 0, added_torrent_ids: [hash] });
    }
    if (path === 'torrents/start') {
      stopped = false;
      return reply(200);
    }
    return reply(404);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const service = new RssTorrentService({ qbtUrl: `http://127.0.0.1:${server.address().port}/proxy/`, qbtKey: 'synthetic-key' });
  await assert.rejects(service.metadata(source), { status: 504, code: 'RSS_METADATA_PENDING' });
  assert.deepEqual(await service.metadata(source), { hash, files });
  await service.submit(job);
  await service.submit(job);
  const inspection = await service.inspect(hash);
  assert.equal(inspection.stopped, false);
  assert.deepEqual(inspection.tags, ['existing', tag]);
  assert.deepEqual(inspection.files, [{ ...files[0], priority: 0 }, { ...files[1], priority: 1, progress: 1, complete: true }]);
  assert.ok(calls.every(call => call.authorization === 'Bearer synthetic-key'));
  assert.ok(calls.filter(call => call.path === 'torrents/fetchMetadata').every(call => call.method === 'POST' && decodeURIComponent(call.input.source) === source));
  const add = calls.findIndex(call => call.path === 'torrents/add');
  const start = calls.findIndex(call => call.path === 'torrents/start');
  assert.equal(calls[add].method, 'POST');
  assert.deepEqual(calls[add].input, { urls: source, stopped: 'true', category, tags: tag, filePriorities: '0,1', contentLayout: 'Original' });
  assert.ok(calls.slice(add + 1, start).some(call => call.path === 'torrents/files'));
  assert.equal(calls.filter(call => call.path === 'torrents/add').length, 1);
  assert.equal(calls.filter(call => call.path === 'torrents/start').length, 1);
});

test('an unmanaged existing torrent is read without starting or modifying it', async () => {
  const service = new RssTorrentService({}, { http: async endpoint => {
    if (endpoint === 'torrents/info') return [{ hash, category, tags: 'manual', state: 'stoppedDL' }];
    if (endpoint === 'torrents/files') return { status: 200, data: [] };
    assert.fail(`Unexpected endpoint ${endpoint}`);
  } });
  await assert.rejects(service.submit(job), { status: 409 });
});

test('an owned torrent with unexpected file priority stays stopped', async () => {
  let added = false;
  const service = new RssTorrentService({}, { http: async endpoint => {
    if (endpoint === 'torrents/info') return added ? [{ hash, category, tags: tag, state: 'stoppedDL' }] : [];
    if (endpoint === 'torrents/fetchMetadata') return { status: 200, data: metadata };
    if (endpoint === 'torrents/categories') return { [category]: {} };
    if (endpoint === 'torrents/add') {
      added = true;
      return { status: 200, data: { success_count: 1, failure_count: 0, pending_count: 0, added_torrent_ids: [hash] } };
    }
    if (endpoint === 'torrents/files') return { status: 200, data: files.map(file => ({ ...file, priority: 1 })) };
    assert.fail(`Unexpected endpoint ${endpoint}`);
  } });
  await assert.rejects(service.submit(job), { status: 409, code: 'RSS_TORRENT_SELECTION' });
  assert.equal(added, true);
});

test('a hybrid torrent with a pre-existing v1 alias is never added a second time', async () => {
  const v2 = 'b'.repeat(64);
  const service = new RssTorrentService({}, { http: async (endpoint, options) => {
    if (endpoint === 'torrents/info') return options.query.hashes.includes(hash) ? [{ hash }] : [];
    if (endpoint === 'torrents/fetchMetadata') return { status: 200, data: { ...metadata, hash: v2, infohash_v2: v2 } };
    if (endpoint === 'torrents/categories') return { [category]: {} };
    assert.fail(`Unexpected endpoint ${endpoint}`);
  } });
  await assert.rejects(service.submit({ ...job, hash: v2 }), { status: 409, code: 'RSS_TORRENT_CONFLICT' });
});

test('a files lookup race does not report confirmed torrent absence', async () => {
  let found = true;
  const service = new RssTorrentService({}, { http: async endpoint => {
    if (endpoint === 'torrents/info') return found ? [{ hash, category, tags: tag, state: 'stoppedDL' }] : [];
    if (endpoint === 'torrents/files') throw Object.assign(new Error('Not Found'), { upstreamStatus: 404 });
    assert.fail(`Unexpected endpoint ${endpoint}`);
  } });
  await assert.rejects(service.inspect(hash), { status: 504, code: 'RSS_SUBMIT_UNCONFIRMED' });
  found = false;
  assert.equal(await service.inspect(hash), null);
});

test('a selection changed after start remains an uncertain submission', async () => {
  let started = false;
  const service = new RssTorrentService({}, { http: async endpoint => {
    if (endpoint === 'torrents/info') return [{ hash, category, tags: tag, state: started ? 'downloading' : 'stoppedDL' }];
    if (endpoint === 'torrents/files') return { status: 200, data: files.map(file => ({ ...file, priority: started ? 1 : file.index })) };
    if (endpoint === 'torrents/start') { started = true; return; }
    assert.fail(`Unexpected endpoint ${endpoint}`);
  } });
  await assert.rejects(service.submit(job), { status: 504, code: 'RSS_SUBMIT_UNCONFIRMED' });
  assert.equal(started, true);
  await assert.rejects(service.submit(job), { status: 504, code: 'RSS_SUBMIT_UNCONFIRMED' });
});

test('metadata rejects unsupported sources locally and keeps upstream rejection separate from pending', async () => {
  let calls = 0;
  let upstreamStatus = 400;
  const service = new RssTorrentService({}, { http: async () => {
    calls++;
    throw Object.assign(new Error('response includes private data'), { upstreamStatus });
  } });
  for (const invalid of ['file:///tmp/test', `${source}\n${source}`, 'https:tracker.example/file', 'https://name:password@tracker.example/file', 'magnet:?xt=none']) {
    await assert.rejects(service.metadata(invalid), { status: 400 });
  }
  assert.equal(calls, 0);
  const magnet = `magnet:?xt=urn:btih:${hash}`;
  await assert.rejects(service.metadata(magnet), { status: 422, code: 'RSS_METADATA_REJECTED' });
  assert.equal(calls, 1);
  upstreamStatus = 404;
  await assert.rejects(service.metadata(magnet), { status: 422, code: 'RSS_METADATA_UNSUPPORTED' });
  upstreamStatus = undefined;
  await assert.rejects(service.metadata(magnet), { status: 502, code: 'RSS_METADATA_FAILED' });
});
