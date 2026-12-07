import type { Job } from './download-rules-data';

export type JobReviewAction = 'confirm' | 'resume-source' | 'release-removed' | 'recheck';

export function jobReviewActions(job: Pick<Job, 'state' | 'canConfirm' | 'sourcePaused' | 'canRelease' | 'canRecheck'>): JobReviewAction[] {
  const actions: JobReviewAction[] = [];
  const hasRecoveryAction = job.sourcePaused || job.canRelease || job.canRecheck;
  if (job.canConfirm ?? (job.state === 'review' && !hasRecoveryAction)) actions.push('confirm');
  if (job.sourcePaused) actions.push('resume-source');
  if (job.canRelease) actions.push('release-removed');
  if (job.canRecheck) actions.push('recheck');
  return actions;
}
