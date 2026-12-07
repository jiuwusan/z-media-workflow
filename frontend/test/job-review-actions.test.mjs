import assert from 'node:assert/strict';
import test from 'node:test';
import { jobReviewActions } from '../src/app/download-rules/job-review-actions.ts';

test('offers manual identity confirmation only for an eligible review', () => {
  assert.deepEqual(jobReviewActions({ state: 'review' }), ['confirm']);
  assert.deepEqual(jobReviewActions({ state: 'review', canConfirm: false }), []);
  assert.deepEqual(jobReviewActions({ state: 'active' }), []);
});

test('offers only the recovery actions the server enables for a job', () => {
  assert.deepEqual(jobReviewActions({ state: 'active', sourcePaused: true }), ['resume-source']);
  assert.deepEqual(jobReviewActions({ state: 'review', canRelease: true }), ['release-removed']);
  assert.deepEqual(jobReviewActions({ state: 'review', canRecheck: true }), ['recheck']);
  assert.deepEqual(jobReviewActions({ state: 'review', canRelease: true, canConfirm: true }), ['confirm', 'release-removed']);
});
