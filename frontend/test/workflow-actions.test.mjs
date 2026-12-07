import assert from 'node:assert/strict';
import test from 'node:test';
import { cleanupCandidates, notificationCommand } from '../src/app/workflow/actions.ts';

test('offers cleanup only for the completed preview with explicit candidates', () => {
  const candidates = [{ hash: 'abc', name: '示例种子' }];
  const preview = { id: 'preview', kind: 'cleanup-preview', state: 'completed', result: { candidates } };
  assert.deepEqual(cleanupCandidates(preview, 'preview'), candidates);
  assert.deepEqual(cleanupCandidates({ ...preview, state: 'running' }, 'preview'), []);
  assert.deepEqual(cleanupCandidates({ ...preview, kind: 'cleanup' }, 'preview'), []);
  assert.deepEqual(cleanupCandidates(preview, 'another-preview'), []);
  assert.deepEqual(cleanupCandidates({ ...preview, result: { candidates: [{ hash: '' }] } }, 'preview'), []);
});

test('generates qBittorrent commands only for safe absolute script paths', () => {
  assert.equal(notificationCommand('/opt/media-hooks/notify', 'added'), '/opt/media-hooks/notify added "%K"');
  assert.equal(notificationCommand('/opt/media-hooks/notify', 'completed'), '/opt/media-hooks/notify completed "%K"');
  assert.equal(notificationCommand('/opt/media hooks/notify', 'added'), undefined);
  assert.equal(notificationCommand('/opt/../notify', 'completed'), undefined);
  assert.equal(notificationCommand('notify.sh', 'added'), undefined);
  assert.equal(notificationCommand('/tmp/notify" & whoami', 'completed'), undefined);
  assert.equal(notificationCommand('/tmp/$script', 'added'), undefined);
});
