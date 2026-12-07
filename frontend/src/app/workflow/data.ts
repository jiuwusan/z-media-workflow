import { responseErrorMessage } from '../subscriptions/subscription-data';

export type Candidate = { id: string; title: string; year?: number; providerIds: Record<string, string> };
export type TaskKind = 'recognition' | 'completed' | 'naming' | 'cleanup' | 'cleanup-preview' | 'library-correction';
export type TaskState = 'queued' | 'running' | 'review' | 'completed' | 'failed';
export type Task = {
  id: string;
  kind: TaskKind;
  title: string;
  state: TaskState;
  stage: string;
  createdAt: string;
  updatedAt: string;
  message?: string;
  items?: { id: string; title: string; state: string; message?: string; source?: string; target?: string }[];
  candidates?: Candidate[];
  result?: Record<string, unknown> | Record<string, unknown>[];
};
export type MediaType = 'Movie' | 'Series';
export type MediaLibrary = { id: string; name: string; type: MediaType };
export type Media = { id: string; title: string; year?: number; libraryId?: string; type: MediaType; fileName?: string; hasImage?: boolean };
export type Torrent = { hash: string; name: string; category: string; state: string; addedAt: number };
export type NamingPreview = { changes: { index: number; from: string; to: string }[]; skipped?: number };
export type Category = { name: string; savePath: string };
export type Settings = {
  namingCategories: string[];
  pathMappings: { qbittorrent: string; jellyfin: string }[];
  cleanupDeleteFiles: boolean;
  refreshWaitSeconds: number;
  notificationAdded: boolean;
  notificationCompleted: boolean;
};
export type PageResult<T> = { items: T[]; total: number };
export type TaskId = { id: string };

export const taskKinds: Record<TaskKind, string> = {
  recognition: '媒体识别', completed: '下载完成处理', naming: '命名处理', cleanup: '种子清理',
  'cleanup-preview': '清理预览', 'library-correction': '媒体纠错',
};
export const taskStates: Record<TaskState, string> = {
  queued: '排队中', running: '执行中', review: '待确认', completed: '已完成', failed: '失败',
};
export const taskColors: Record<TaskState, string> = {
  queued: 'default', running: 'processing', review: 'warning', completed: 'success', failed: 'error',
};
export const mediaTypes: Record<MediaType, string> = { Movie: '电影', Series: '电视剧' };
export const pageSize = 20;

export function withQuery(path: string, values: Record<string, string | number | undefined>) {
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(values)) {
    if (value !== undefined && value !== '') search.set(key, String(value));
  }
  return `${path}?${search}`;
}

export function selectOptions(values: Record<string, string>) {
  return Object.entries(values).map(([value, label]) => ({ value, label }));
}

export function taskPath(id: string) {
  return `/tasks/${encodeURIComponent(id)}`;
}

export function taskHref(id: string) {
  return `/tasks?${new URLSearchParams({ id })}`;
}

export function mediaPath(id: string) {
  return `/library/${encodeURIComponent(id)}`;
}

export function formatTime(value: number | string) {
  const date = typeof value === 'number' ? new Date(value < 1e12 ? value * 1000 : value) : new Date(value);
  return Number.isNaN(date.valueOf()) ? '—' : date.toLocaleString('zh-CN');
}

export async function workflowRequest<T>(path: string, fallback: string, options?: RequestInit): Promise<T> {
  let response: Response;
  try {
    response = await fetch(`/api/workflow${path}`, { cache: 'no-store', ...options });
  } catch (error) {
    if (options?.signal?.aborted) throw error;
    throw new Error(fallback);
  }
  if (response.status === 401) {
    window.location.replace('/login');
    throw new Error('登录已失效，请重新登录。');
  }
  if (!response.ok) throw new Error(await responseErrorMessage(response, fallback));
  if (response.status === 204) return undefined as T;
  return await response.json() as T;
}

export function workflowWrite<T>(path: string, method: 'POST' | 'PATCH', body: object, fallback: string) {
  return workflowRequest<T>(path, fallback, {
    method,
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
}
