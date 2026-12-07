const assert = require('node:assert/strict');
const { test } = require('node:test');

function files(...names) {
  return names.map((name, index) => ({ index, name, priority: 1, progress: 1 }));
}

test('normalizes only an episode marker and preserves the path, title, year, and release details', () => {
  const { planTorrentNames } = require('../dist/util/torrent-naming');
  const input = files(
    'Show/Example.2025.S2-EP7.2160p.WEB-DL.mkv',
    'Show/Season 2/[Group] Example EP08 2025 1080p.mp4',
    'Show/Example-E9-1080p.mkv',
    'Show/剧名 第2季 第10集 2025 1080p.mkv',
    'Show/Example.S02E11.mkv',
  );
  assert.deepEqual(planTorrentNames(input), {
    changes: [
      { index: 0, from: input[0].name, to: 'Show/Example.2025.S02E07.2160p.WEB-DL.mkv' },
      { index: 1, from: input[1].name, to: 'Show/Season 2/[Group] Example S02E08 2025 1080p.mp4' },
      { index: 2, from: input[2].name, to: 'Show/Example-S01E09-1080p.mkv' },
      { index: 3, from: input[3].name, to: 'Show/剧名 S02E10 2025 1080p.mkv' },
    ], skipped: 1,
  });
});

test('skips ambiguous, special, and unsafe files and every case-insensitive target collision', () => {
  const { planTorrentNames } = require('../dist/util/torrent-naming');
  const input = files(
    '../Example.E02.mkv', '/Example.E02.mkv', 'Show\\Example.E02.mkv', 'Show//Example.E02.mkv',
    'Extras/Example.E02.mkv', 'Show/Example.S00E01.mkv', 'Show/Example.Special.E03.mkv',
    'Show/Example.E04-E05.mkv', 'Show/Example (2025) 1080p.mkv', 'Show/Example.E02.srt',
    'Show/Example.E02.mkv', 'show/EXAMPLE.S01E02.MKV',
    'Show/Other.EP3.mkv', 'Show/Other.E03.mkv',
    'Show/Multi.S01E03.S02E04.mkv', 'Season 2/Mixed.S3E7.mkv',
    'Show/Folder.E11.mkv', 'Show/folder.s01e11.mkv/contents.txt',
  );
  assert.deepEqual(planTorrentNames(input), { changes: [], skipped: input.length });
});
