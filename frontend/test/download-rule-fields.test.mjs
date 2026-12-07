import assert from 'node:assert/strict';
import test from 'node:test';
import { invalidRegexLine, parseEpisodes } from '../src/app/download-rules/fields.ts';

test('reports the original line number of an invalid expression after blank lines', () => {
  assert.equal(invalidRegexLine('1080p\r\n\r\n[invalid'), 3);
  assert.equal(invalidRegexLine('1080p\n\\q'), 2);
  assert.equal(invalidRegexLine('1080p\n\nS01E\\d+'), undefined);
});

test('keeps distinct valid episode numbers across supported separators', () => {
  assert.deepEqual(parseEpisodes('05， 6、7\n8'), [5, 6, 7, 8]);
  assert.equal(parseEpisodes('5, 05'), null);
  assert.equal(parseEpisodes('5, 0'), null);
  assert.equal(parseEpisodes('10000'), null);
  assert.equal(parseEpisodes('1.5'), null);
  assert.equal(parseEpisodes(''), null);
});
