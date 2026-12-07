const assert = require('node:assert/strict');
const { test } = require('node:test');
const { JellyfinPreflightError, JellyfinService } = require('../dist/service/jellyfin.service');
const { automaticCandidate, mediaSearchTitle } = require('../dist/util/media-recognition');

function service(mock, respond) {
  const config = { url: 'http://jellyfin.invalid/base/', apiKey: 'fictional-token' };
  mock.method(globalThis, 'fetch', (url, init) => {
    assert.equal(init.redirect, 'error');
    assert.ok(init.signal instanceof AbortSignal);
    return Promise.resolve(respond(url, init));
  });
  return [new JellyfinService({ read: async () => [{ name: 'jellyfin', value: { ...config } }] }), config];
}

const movie = {
  Id: 'movie-a', Name: 'Sample', Type: 'Movie', Path: '/movies/Sample.mkv', ParentId: 'folder-a',
  ProductionYear: 2024, ProviderIds: { Imdb: 'tt1234' }, DateCreated: '2026-01-01T03:00:00Z',
  ImageTags: { Primary: 'example' }, LockData: false, LockedFields: ['Genres'], Tags: [], Overview: 'Original overview',
};

const folders = [
  { ItemId: 'library-a', Name: 'Movies', CollectionType: 'movies', Locations: ['/movies'] },
  { ItemId: 'library-b', Name: 'TV', CollectionType: 'tvshows', Locations: ['/television'] },
  { ItemId: 'library-c', Name: 'Music', CollectionType: 'music', Locations: ['/music'] },
];

test('recognition keeps title parts and rejects an ambiguous exact match', () => {
  assert.equal(mediaSearchTitle({ title: 'Unknown', type: 'Movie', path: 'Y:\\Movies\\Example.Part.II.(2024).1080p.WEB-DL.x265.mkv' }), 'Example Part II');
  assert.equal(mediaSearchTitle({ title: 'Unknown', type: 'Series', path: '/tv/Series Name (2024)/', fileName: 'S01E01.mkv' }), 'Series Name');
  assert.equal(mediaSearchTitle({ title: 'Unknown', type: 'Series', path: '/tv/Series.Name.S04.2160p.WEB-DL/' }), 'Series Name');
  assert.equal(mediaSearchTitle({ title: 'Unknown', type: 'Movie', fileName: 'Blade Runner 2049.mkv' }), 'Blade Runner 2049');
  const selected = { id: 'one', title: 'Example: Part II', year: 2024, providerIds: { Tmdb: '100' } };
  const other = { id: 'two', title: 'Example Part II', year: 2020, providerIds: { Tmdb: '200' } };
  assert.equal(automaticCandidate([selected, other], 'Ｅxample Part II', 2024), selected);
  assert.equal(automaticCandidate([selected, other], 'Example Part II'), null);
  assert.equal(automaticCandidate([{ ...selected, providerIds: { Tmdb: ' ' } }], 'Example Part II', 2024), null);
  assert.equal(automaticCandidate([selected], 'Example Part I', 2024), null);
});

test('an operation pins Jellyfin base path and API key and lists the scoped collection', async ({ mock }) => {
  const [jellyfin, config] = service(mock, (url, init) => {
    assert.equal(url.origin, 'http://jellyfin.invalid');
    assert.equal(init.headers['X-Emby-Token'], 'fictional-token');
    if (url.pathname === '/base/Library/VirtualFolders') return Response.json(folders);
    assert.equal(url.pathname, '/base/Items');
    assert.equal(url.searchParams.get('ParentId'), 'library-a');
    assert.equal(url.searchParams.get('SortBy'), 'ProductionYear');
    assert.equal(url.searchParams.get('StartIndex'), '10');
    assert.equal(url.searchParams.get('Limit'), '5');
    return Response.json({ Items: [movie], TotalRecordCount: 11 });
  });
  await jellyfin.withConnection(async (instance) => {
    assert.match(instance, /^[a-f0-9]{64}$/u);
    config.url = 'http://changed.invalid/';
    config.apiKey = 'changed';
    assert.equal((await jellyfin.libraries()).length, 2);
    const result = await jellyfin.list({ libraryId: 'library-a', sort: 'year', start: 10, limit: 5 });
    assert.equal(result.total, 11);
    assert.equal(result.items[0].libraryId, 'library-a');
    assert.equal(result.items[0].fileName, 'Sample.mkv');
    assert.equal(result.items[0].hasImage, true);
  });
});

test('candidate identity stays stable across provider key order and case', async ({ mock }) => {
  let calls = 0;
  const [jellyfin] = service(mock, (url, init) => {
    assert.equal(url.pathname, '/base/Items/RemoteSearch/Movie');
    assert.deepEqual(JSON.parse(init.body), { ItemId: 'movie-a', SearchInfo: { Name: 'Sample', Year: 2024 }, IncludeDisabledProviders: false });
    calls += 1;
    const ProviderIds = calls === 1 ? { Tmdb: '123', Imdb: 'tt456' } : { imdb: 'tt456', tmdb: '123' };
    return Response.json([{ Name: 'Sample', PremiereDate: '2024-01-01T00:00:00Z', ProviderIds }]);
  });
  const first = await jellyfin.search({ id: 'movie-a', type: 'Movie' }, 'Sample', 2024);
  const second = await jellyfin.search({ id: 'movie-a', type: 'Movie' }, 'Sample', 2024);
  assert.equal(first[0].year, 2024);
  assert.equal(first[0].id, second[0].id);
  assert.match(first[0].id, /^[a-f0-9]{64}$/u);
});

test('apply preserves unrelated editable fields and verifies the item by reading back', async ({ mock }) => {
  let upstream = movie;
  let edited;
  let itemReads = 0;
  const [jellyfin] = service(mock, (url, init) => {
    if (url.pathname === '/base/Library/VirtualFolders') return Response.json(folders);
    if (url.pathname === '/base/Items/movie-a' && init.method === 'POST') {
      edited = JSON.parse(init.body);
      upstream = edited;
      return new Response(null, { status: 204 });
    }
    assert.equal(url.pathname, '/base/Items');
    assert.equal(url.searchParams.get('Ids'), 'movie-a');
    if (itemReads === 1) assert.match(url.searchParams.get('Fields'), /\bSettings\b/u);
    itemReads += 1;
    return Response.json({ Items: [upstream], TotalRecordCount: 1 });
  });
  const current = await jellyfin.item('movie-a');
  const candidate = { id: 'candidate-example', title: 'Selected title', year: 2025, providerIds: { Tmdb: '789' } };
  await jellyfin.apply(current, candidate);
  assert.equal(itemReads, 3);
  assert.deepEqual(edited, { ...movie, Name: candidate.title, ProductionYear: candidate.year, ProviderIds: candidate.providerIds });
  upstream = { ...movie, Path: '/movies/Replacement.mkv' };
  await assert.rejects(jellyfin.apply(current, candidate), (error) => error.constructor === JellyfinPreflightError);
});

test('apply stops before writing when Jellyfin would overwrite a series child rating', async ({ mock }) => {
  const series = {
    ...movie, Id: 'series-a', Type: 'Series', Path: '/television/Series', OfficialRating: 'TV-14',
  };
  const [jellyfin] = service(mock, (url, init) => {
    assert.equal(init.method, 'GET');
    if (url.pathname === '/base/Library/VirtualFolders') return Response.json(folders);
    assert.equal(url.pathname, '/base/Items');
    if (url.searchParams.get('Ids') === 'series-a') return Response.json({ Items: [series], TotalRecordCount: 1 });
    assert.equal(url.searchParams.get('ParentId'), 'series-a');
    assert.equal(url.searchParams.get('IncludeItemTypes'), 'Season,Episode');
    return Response.json({ Items: [{ Id: 'child', OfficialRating: 'TV-PG', LockedFields: [] }], TotalRecordCount: 1 });
  });
  const current = await jellyfin.item('series-a');
  const candidate = { id: 'candidate-example', title: 'Selected series', providerIds: { Tvdb: '789' } };
  await assert.rejects(jellyfin.apply(current, candidate), (error) => error.constructor === JellyfinPreflightError);
});

test('only failures before dispatch use the Jellyfin preflight error', async ({ mock }) => {
  let stage = 'preflight';
  let writes = 0;
  let readbacks = 0;
  const [jellyfin] = service(mock, (url, init) => {
    if (url.pathname === '/base/Library/VirtualFolders') return Response.json(folders);
    if (init.method === 'POST') {
      writes += 1;
      return stage === 'post' ? new Response('private upstream details', { status: 502 }) : new Response(null, { status: 204 });
    }
    if (stage === 'preflight' && url.searchParams.get('Fields').includes('Settings')) {
      return new Response('private upstream details', { status: 502 });
    }
    if (stage === 'readback' && !url.searchParams.get('Fields').includes('Settings')) readbacks += 1;
    return Response.json({ Items: [movie], TotalRecordCount: 1 });
  });
  const current = await jellyfin.item('movie-a');
  const candidate = { id: 'candidate-example', title: 'Selected title', providerIds: { Tmdb: '789' } };
  await assert.rejects(jellyfin.apply(current, candidate), (error) =>
    error.constructor === JellyfinPreflightError && error.getStatus() === 409 && !error.message.includes('private'));
  assert.equal(writes, 0);
  stage = 'post';
  await assert.rejects(jellyfin.apply(current, candidate), (error) =>
    error.constructor !== JellyfinPreflightError && error.getStatus() === 502 && !error.message.includes('private'));
  assert.equal(writes, 1);
  stage = 'readback';
  await assert.rejects(jellyfin.apply(current, candidate), (error) =>
    error.constructor !== JellyfinPreflightError && error.getStatus() === 502 && error.message.includes('回读'));
  assert.equal(writes, 2);
  assert.equal(readbacks, 1);
});

test('refresh only targets a validated library and poster forwards safe image headers', async ({ mock }) => {
  const [jellyfin] = service(mock, (url, init) => {
    if (url.pathname === '/base/Library/VirtualFolders') return Response.json(folders);
    if (url.pathname === '/base/Items/library-a/Refresh') {
      assert.equal(init.method, 'POST');
      assert.equal(url.searchParams.get('ReplaceAllMetadata'), 'false');
      return new Response(null, { status: 204 });
    }
    assert.equal(url.pathname, '/base/Items/movie-a/Images/Primary');
    return new Response('image data', { headers: { 'Content-Type': 'image/png', 'Set-Cookie': 'private=upstream' } });
  });
  await jellyfin.refreshLibrary('library-a');
  await assert.rejects(jellyfin.refreshLibrary('library-c'), (error) => error.getStatus() === 404);
  const poster = await jellyfin.poster('movie-a');
  assert.deepEqual([...poster.headers], [['content-type', 'image/png']]);
  assert.equal(await poster.text(), 'image data');
});
