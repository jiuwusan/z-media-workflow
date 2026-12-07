const assert = require('node:assert/strict');
const { test } = require('node:test');
const { mappedLibraryFiles } = require('../dist/util/workflow-paths');

const files = [
  { name: 'Example/E01.mkv', progress: 1, priority: 1 },
  { name: 'Other/E02.mkv', progress: 0, priority: 0 },
  { name: 'Example/fanart.jpg', progress: 1, priority: 1 },
];
const libraries = [
  { id: 'movies', paths: ['/media/movies'] },
  { id: 'shows', paths: ['/media/shows'] },
  { id: 'nested', paths: ['/media/shows/Example'] },
];

test('completion maps only selected, completed video files and chooses the deepest library', () => {
  const expected = [{ libraryId: 'nested', path: '/media/shows/Example/E01.mkv' }];
  assert.deepEqual(mappedLibraryFiles('/volume/series', files, [{ qbittorrent: '/volume/series', jellyfin: '/media/shows' }], libraries), expected);
  assert.deepEqual(mappedLibraryFiles('/media/shows', files, [], libraries), expected);
});

test('completion ignores similar prefixes, traversal, unfinished videos and ambiguous libraries', () => {
  const mappings = [{ qbittorrent: '/volume/series', jellyfin: '/media/shows' }];
  assert.deepEqual(mappedLibraryFiles('/volume/series-a', files, mappings, libraries), []);
  assert.deepEqual(mappedLibraryFiles('/media/shows', [{ ...files[0], name: '../movie.mp4' }], [], libraries), []);
  assert.deepEqual(mappedLibraryFiles('/media/shows', [{ ...files[0], progress: 0.99 }], [], libraries), []);
  assert.deepEqual(mappedLibraryFiles('/media/shows', files, [], [...libraries, { id: 'another', paths: ['/media/shows/Example'] }]), []);
});
