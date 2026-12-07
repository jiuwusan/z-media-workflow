export const TASK_KINDS = ['recognition', 'completed', 'naming', 'cleanup', 'cleanup-preview', 'library-correction'] as const;
export const TASK_STATES = ['queued', 'running', 'review', 'completed', 'failed'] as const;
export type TaskKind = (typeof TASK_KINDS)[number];
export type TaskState = (typeof TASK_STATES)[number];

export type MediaCandidate = { id: string; title: string; year?: number; providerIds: Record<string, string> };
export type PathMapping = { qbittorrent: string; jellyfin: string };
export type WorkflowSettings = {
  namingCategories: string[];
  pathMappings: PathMapping[];
  cleanupDeleteFiles: boolean;
  refreshWaitSeconds: number;
  notificationAdded: boolean;
  notificationCompleted: boolean;
  notificationAddedInstance?: string;
  notificationCompletedInstance?: string;
};

export type MediaTarget = {
  id: string;
  title: string;
  year?: number;
  type: 'Movie' | 'Series';
  libraryId?: string;
  path?: string;
  providerIds: Record<string, string>;
};

export type MutationIntent =
  | { type: 'media'; instance: string; target: MediaTarget; candidate: MediaCandidate; title: string; year?: number }
  | { type: 'rename'; instance: string; index: number; from: string; to: string }
  | { type: 'remove'; instance: string; hash: string; deleteFiles: boolean };

export type TaskData = {
  fromEvent?: boolean;
  attempts?: number;
  verificationChecks?: number;
  hash?: string;
  instance?: string;
  mediaInstance?: string;
  ids?: string[];
  mediaId?: string;
  parentId?: string;
  libraryId?: string;
  mode?: 'preview' | 'apply';
  previewId?: string;
  deleteFiles?: boolean;
  target?: MediaTarget;
  searchTitle?: string;
  searchYear?: number;
  choice?: MediaCandidate;
  intent?: MutationIntent;
  refreshIndex?: number;
  libraries?: string[];
  completedFiles?: { libraryId: string; path: string }[];
  refreshed?: boolean;
  cleanupTargets?: { hash: string; name: string; addedAt: number; savePath: string; contentPath: string }[];
};

export type TaskItem = {
  id: string;
  title: string;
  state: string;
  message?: string;
  source?: string;
  target?: string;
};

export type TaskResult = {
  candidates?: { hash: string; name: string }[];
  changes?: { index: number; from: string; to: string }[];
  deleted?: number;
  skipped?: number;
  failed?: number;
};

export type WorkflowTask = {
  id: string;
  kind: TaskKind;
  title: string;
  state: TaskState;
  stage: string;
  message?: string;
  createdAt: string;
  updatedAt: string;
  availableAt: number;
  data: TaskData;
  items: TaskItem[];
  candidates: MediaCandidate[];
  result: TaskResult;
};
