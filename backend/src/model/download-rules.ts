export type RuleInput = {
  name: string;
  enabled: boolean;
  mode: 'regex' | 'keyword';
  include: string;
  exclude: string;
  sources: string[];
  episodeCategory: string;
  seasonCategory: string;
};

export type DownloadRule = RuleInput & {
  id: string;
  revision: number;
  scanAll: boolean;
  resumedAt?: number;
  seen: string[];
};

export type Work = { work: string; year?: number; season: number; displayName?: string };
export type JobState = 'queued' | 'submitting' | 'reconciling' | 'selecting' | 'starting' |
  'active' | 'completed' | 'review' | 'failed' | 'cancelled';

export type DownloadJob = {
  id: string;
  articleKey: string;
  ruleId: string;
  ruleRevision?: number;
  ruleName: string;
  source: string;
  title: string;
  torrentUrl?: string;
  sourceHash?: string;
  sourceHost?: string;
  instance?: string;
  readbacks?: number;
  submittedAt?: number;
  submissionRecheckAt?: number;
  hash?: string;
  external?: boolean;
  category: string;
  categoryRoot?: string;
  contentPath?: string;
  episodeCategory: string;
  episodeRoot?: string;
  seasonRoot?: string;
  identity?: Work;
  episodes: number[];
  finishedEpisodes?: number[];
  fileIndexes?: number[];
  fileSignature?: string;
  pack: boolean;
  expectedPackCount?: number;
  state: JobState;
  reason?: string;
  reviewKind?: 'identity' | 'submission' | 'metadata';
  updatedAt: number;
  notBefore?: number;
  cleanupRequested?: boolean;
  cleanupRequestedByCallback?: boolean;
  cleanupComplete?: boolean;
  cleanupRemovingBy?: string;
  replacedBy?: string;
};

export type RunRecord = {
  id: string;
  startedAt: number;
  finishedAt?: number;
  state: 'running' | 'completed' | 'failed';
  matched: number;
  queued: number;
  reason?: string;
};

export type DownloadState = {
  rules: DownloadRule[];
  jobs: DownloadJob[];
  runs: RunRecord[];
  intervalMinutes: number;
  checkCompleted: boolean;
  nextScanAt: number;
  nextAddAt: number;
  pendingScans: string[];
  scanClaim?: { requests: string[] };
  scanRetryAt?: number;
  rescanGeneration: number;
  pausedSources: Record<string, boolean>;
  articles: Record<string, { identity: Work; touched: number }>;
  templates: Record<string, { identity: Work; touched: number }>;
};

export function emptyDownloadState(): DownloadState {
  return {
    rules: [],
    jobs: [],
    runs: [],
    intervalMinutes: 15,
    checkCompleted: false,
    nextScanAt: 0,
    nextAddAt: 0,
    pendingScans: [],
    rescanGeneration: 0,
    pausedSources: {},
    articles: {},
    templates: {},
  };
}
