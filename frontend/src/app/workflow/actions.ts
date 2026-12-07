type CleanupTask = { id: string; kind: string; state: string; result?: unknown };
type CleanupCandidate = { hash: string; name: string };
export type NotificationEvent = 'added' | 'completed';

function isCleanupCandidate(value: unknown): value is CleanupCandidate {
  return typeof value === 'object' && value !== null &&
    'hash' in value && typeof value.hash === 'string' && value.hash.length > 0 &&
    'name' in value && typeof value.name === 'string';
}

export function cleanupCandidates(task: CleanupTask | undefined, previewId: string | undefined): CleanupCandidate[] {
  if (!task || task.id !== previewId || task.kind !== 'cleanup-preview' || task.state !== 'completed') return [];
  const { result } = task;
  if (typeof result !== 'object' || result === null || !('candidates' in result) || !Array.isArray(result.candidates)) return [];
  return result.candidates.every(isCleanupCandidate) ? result.candidates : [];
}

export function notificationCommand(path: string, event: NotificationEvent) {
  if (!path.startsWith('/') || !path.slice(1).split('/').every((part) =>
    part && part !== '.' && part !== '..' && !/[^A-Za-z0-9_.-]/.test(part))) return undefined;
  return `${path} ${event} "%K"`;
}
