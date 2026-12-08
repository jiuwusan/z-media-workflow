const assert = require('node:assert/strict');
const { test } = require('node:test');

const hash = '0123456789abcdef0123456789abcdef01234567';
const magnet = 'magnet:?xt=urn:btih:' + hash.toUpperCase();
const download = 'https://tracker.example.test/seed?token=private';
const uid = '{1a51f8d2-9181-4824-84e3-eb3f35bfc222}';

function createService(t, handler) {
  const { DownloadIntegrationsService } = require('../dist/service/download-integrations.service');
  t.mock.method(globalThis, 'fetch', (url, options) => {
    assert.equal(options.redirect, 'error');
    assert.ok(options.signal);
    return handler(url, options);
  });
  return new DownloadIntegrationsService({
    read: async ([name]) => [{ value: { url: 'https://service.example.test/base/', apiKey: 'fixture-key', model: 'saved-model' } }],
  });
}

test('reads nested RSS data with stable identities, publication date, and a normalized magnet hash', async (t) => {
  const service = createService(t, (url, options) => {
    assert.equal(options.headers.Authorization, 'Bearer fixture-key');
    assert.equal(url.pathname, '/base/api/v2/rss/items');
    assert.equal(url.searchParams.get('withData'), 'true');
    return Response.json({ folder: { feed: {
      url: 'https://tracker.example.test/feed?token=private', uid,
      articles: [
        { id: 'first?passkey=secret', title: 'Example S01E01', torrentURL: magnet, date: '2026-12-07T01:02:03Z' },
        { id: 'v2', title: 'Example S01E02', torrentURL: 'magnet:?xt=urn:btmh:1220' + 'ab'.repeat(32) },
        { id: 'invalid', title: 'Example S01E03', torrentURL: 'file:///private' },
      ],
    } }, oldFeed: { url: 'https://tracker.example.test/old?token=private', articles: [] } });
  });
  const [feed, fallback] = await service.readFeeds();
  assert.equal(feed.id, uid);
  assert.equal(feed.path, 'folder\\feed');
  assert.equal(feed.articles[0].url, magnet);
  assert.equal(feed.articles[0].hash, hash);
  assert.equal(feed.articles[0].publishedAt, Date.UTC(2026, 11, 7, 1, 2, 3));
  assert.doesNotMatch(feed.articles[0].id, /secret/);
  assert.equal(feed.articles[1].hash, 'ab'.repeat(20));
  assert.equal(feed.articles[2].url, '');
  assert.doesNotMatch(fallback.id, /tracker|private/);
  assert.deepEqual(await service.readFeeds(), [feed, fallback]);
});

test('submits one torrent per request and distinguishes rejection from indeterminate outcomes', async (t) => {
  let mode = 202;
  const requests = [];
  const service = createService(t, (url, options) => {
    assert.equal(url.pathname, '/base/api/v2/torrents/add');
    assert.equal(options.method, 'POST');
    requests.push(Object.fromEntries(options.body));
    if (mode === 'transport') throw new Error('private upstream url');
    return new Response('private upstream data', { status: mode });
  });
  const { TorrentAddRejected } = require('../dist/service/download-integrations.service');
  const input = { url: download, category: 'TV', tag: 'owned' };
  await service.addStopped(input);
  assert.deepEqual(requests[0], {
    urls: download, category: 'TV', tags: 'owned', autoTMM: 'true', stopped: 'true', stopCondition: 'MetadataReceived', contentLayout: 'Original',
  });
  await service.addStopped({ ...input, url: magnet });
  assert.equal(requests[1].stopped, 'false');
  assert.equal(requests[1].stopCondition, 'MetadataReceived');
  mode = 409;
  await assert.rejects(service.addStopped(input), TorrentAddRejected);
  for (const uncertain of [408, 502, 'transport']) {
    mode = uncertain;
    await assert.rejects(service.addStopped(input), (error) => {
      assert.equal(error instanceof TorrentAddRejected, false);
      assert.doesNotMatch(error.message, /private/);
      return true;
    });
  }
  await assert.rejects(service.addStopped({ ...input, url: download + '\n' + magnet }), TorrentAddRejected);
  assert.equal(requests.length, 6);
});

test('reads exact torrent ownership and uses per-hash file and lifecycle endpoints', async (t) => {
  const calls = [];
  const service = createService(t, (url, options) => {
    const action = url.pathname.split('/').at(-1);
    calls.push([action, Object.fromEntries(options.body ?? url.searchParams)]);
    if (action === 'info') return Response.json([
      { hash: 'f'.repeat(40), tags: 'owned-other', category: 'TV', state: 'stoppedDL', save_path: '/tv', content_path: '/tv/other', progress: 0 },
      { hash: hash.toUpperCase(), tags: 'a, owned', category: 'TV', state: 'stoppedDL', save_path: '/tv', content_path: '/tv/show', progress: 0 },
    ]);
    if (action === 'files') return Response.json([{ index: 1, name: 'show.mkv', progress: 0, priority: 1 }]);
    if (action === 'categories') return Response.json({ TV: { name: 'TV', savePath: '/tv' } });
    return new Response();
  });
  assert.deepEqual(await service.findTorrent({ tag: 'owned', hash: hash.toUpperCase() }), {
    hash, tags: ['a', 'owned'], category: 'TV', state: 'stoppedDL', savePath: '/tv', contentPath: '/tv/show', progress: 0,
  });
  assert.equal(await service.findTorrent({ tag: 'own' }), null);
  assert.deepEqual(await service.categories(), [{ name: 'TV', savePath: '/tv' }]);
  assert.deepEqual(await service.files(hash), [{ index: 1, name: 'show.mkv', progress: 0, priority: 1 }]);
  await service.setFilePriority(hash, [1, 3], 0);
  await service.start(hash);
  await service.removeWithFiles(hash);
  await assert.rejects(service.removeWithFiles('all'));
  assert.deepEqual(calls.slice(-3), [
    ['filePrio', { hash, id: '1|3', priority: '0' }], ['start', { hashes: hash }], ['delete', { hashes: hash, deleteFiles: 'true' }],
  ]);
});

test('uses the saved DeepSeek model and accepts only a complete, valid identity', async (t) => {
  const title = 'Example S03E05 [示例剧 / 示例剧别名 第5集]';
  let output = { work: ' Example ', year: 2022, season: 3 };
  let finishReason = 'stop';
  const service = createService(t, (url, options) => {
    assert.equal(url.pathname, '/base/chat/completions');
    const request = JSON.parse(options.body);
    assert.equal(request.model, 'saved-model');
    assert.deepEqual(request.response_format, { type: 'json_object' });
    assert.deepEqual(JSON.parse(request.messages[1].content), { title });
    return Response.json({ choices: [{ finish_reason: finishReason, message: { content: JSON.stringify(output) } }] });
  });
  const identify = () => service.identify(title);
  assert.deepEqual(await identify(), { work: 'Example', year: 2022, season: 3 });
  output.displayName = ' 示例剧 ';
  assert.deepEqual(await identify(), { work: 'Example', year: 2022, season: 3, displayName: '示例剧' });
  for (const displayName of ['自行翻译', 'Example', '示例剧 / 示例剧别名', 123, null]) {
    output.displayName = displayName;
    assert.deepEqual(await identify(), { work: 'Example', year: 2022, season: 3 });
  }
  output = { work: null, year: null, season: null };
  assert.equal(await identify(), null);
  output = { work: 'Example', year: 2, season: 100 };
  await assert.rejects(identify());
  finishReason = 'length';
  await assert.rejects(identify());
});

test('pages through one torrent snapshot with an exact state filter and deterministic ties', async (t) => {
  const torrent = (character, added_on, state) => ({
    hash: character.repeat(40), name: `Example ${character}`, added_on, state,
    category: 'TV', tags: '', save_path: '/tv', content_path: '/tv/example', progress: 0,
  });
  let requests = 0;
  const service = createService(t, (url) => {
    requests++;
    assert.equal(url.pathname, '/base/api/v2/torrents/info');
    assert.equal(url.searchParams.has('offset'), false);
    assert.equal(url.searchParams.has('limit'), false);
    return Response.json([
      torrent('c', 20, 'missingFiles'), torrent('a', 20, 'missingFiles'),
      torrent('b', 30, 'error'), torrent('d', 10, 'missingFiles'),
    ]);
  });
  const missing = await service.listTorrents({ start: 1, limit: 1, state: 'missingFiles' });
  assert.equal(missing.total, 3);
  assert.deepEqual(missing.items.map(({ name, addedAt }) => ({ name, addedAt })), [{ name: 'Example c', addedAt: 20_000 }]);
  const all = await service.listTorrents({ start: 0, limit: 10 });
  assert.deepEqual(all.items.map(({ name }) => name), ['Example b', 'Example a', 'Example c', 'Example d']);
  assert.equal(all.total, 4);
  assert.equal((await service.findTorrent({ hash: 'b'.repeat(40) })).name, 'Example b');
  await assert.rejects(service.listTorrents({ start: -1, limit: 1 }), { status: 400 });
  assert.equal(requests, 3);
});

test('validates lifecycle forms and updates only the targeted notification preference fields', async (t) => {
  const requests = [];
  const prefs = {
    autorun_on_torrent_added_enabled: true, autorun_on_torrent_added_program: 'fixture-private-program',
    autorun_enabled: false, autorun_program: '', mail_notification_password: 'fixture-private-password',
  };
  const service = createService(t, (url, options) => {
    const action = url.pathname.split('/').at(-1);
    if (action === 'preferences') return Response.json(prefs);
    const form = Object.fromEntries(options.body);
    requests.push([action, form]);
    if (action === 'setPreferences') Object.assign(prefs, JSON.parse(form.json));
    return new Response();
  });
  assert.deepEqual(await service.notificationSettings(), {
    added: { enabled: true, configured: true }, completed: { enabled: false, configured: false },
  });
  await service.setNotification({ event: 'added', enabled: false });
  await service.setNotification({ event: 'completed', enabled: true, scriptPath: '/opt/media/notify.sh' });
  assert.equal(prefs.autorun_on_torrent_added_program, 'fixture-private-program');
  await service.renameFile(hash.toUpperCase(), 'Show/E01.mkv', 'Show/S01E01.mkv');
  await service.removeTorrent(hash, false);
  for (const scriptPath of ['/tmp/../notify.sh', '/opt//notify.sh', '/opt/notify.sh;pwd', '/opt/a b', '/opt/a\n']) {
    await assert.rejects(service.setNotification({ event: 'completed', enabled: true, scriptPath }), { status: 400 });
  }
  await assert.rejects(service.renameFile(hash, 'Show/E01.mkv', '../S01E01.mkv'), { status: 400 });
  await assert.rejects(service.renameFile(hash, 'Show/E01.mkv', 'Else/S01E01.mkv'), { status: 400 });
  await assert.rejects(service.removeTorrent(hash, 'false'), { status: 400 });
  assert.deepEqual(requests, [
    ['setPreferences', { json: JSON.stringify({ autorun_on_torrent_added_enabled: false }) }],
    ['setPreferences', { json: JSON.stringify({ autorun_enabled: true, autorun_program: '/opt/media/notify.sh completed "%K"' }) }],
    ['renameFile', { hash, oldPath: 'Show/E01.mkv', newPath: 'Show/S01E01.mkv' }],
    ['delete', { hashes: hash, deleteFiles: 'false' }],
  ]);
});
