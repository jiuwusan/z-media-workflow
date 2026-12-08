import { responseErrorMessage } from '../subscriptions/subscription-data';

export type RuleFields = {
  name: string;
  enabled: boolean;
  mode: 'regex' | 'keyword';
  include: string;
  exclude: string;
  sources: string[];
  episodeCategory: string;
  seasonCategory: string;
};

export type Rule = RuleFields & { id: string };
export type Feed = { id: string; name: string; path: string };
export type Category = { name: string; savePath: string };
export type RuleOptions = { intervalMinutes: number; checkCompleted: boolean };
export type RuleConfiguration = RuleOptions & {
  rules: Rule[];
  feeds: Feed[];
  categories: Category[];
  connectionError?: string;
};

export type PreviewItem = {
  title: string;
  source: string;
  episodes: number[];
  outcome: string;
  reason: string;
};

export type Job = {
  id: string;
  title: string;
  source: string;
  ruleName: string;
  state: string;
  reason?: string;
  work?: string;
  displayName?: string;
  season?: number;
  episodes: number[];
  updatedAt: number;
  canConfirm?: boolean;
  sourcePaused?: boolean;
  canRelease?: boolean;
  canRecheck?: boolean;
};

export type Activity = {
  jobs: Job[];
  runs: {
    id: string;
    startedAt: number;
    finishedAt?: number;
    state: string;
    matched: number;
    queued: number;
    reason?: string;
  }[];
};

export type Confirmation = { work: string; year?: number; season: number; episodes: number[] };

export const configurationError = '暂时无法读取下载规则，请重试。';
export const activityError = '暂时无法读取执行记录，请重试。';

export async function request(path: string, fallback: string, options?: RequestInit) {
  let response: Response;
  try {
    response = await fetch(`/api/download-rules${path}`, { cache: 'no-store', ...options });
  } catch (error) {
    if (options?.signal?.aborted) throw error;
    throw new Error(fallback);
  }
  if (response.status === 401) {
    window.location.replace('/login');
    return null;
  }
  if (!response.ok) throw new Error(await responseErrorMessage(response, fallback));
  return response;
}

export function jsonRequest(method: 'POST' | 'PATCH' | 'DELETE', body: object): RequestInit {
  return { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) };
}

export function errorText(error: unknown, fallback: string) {
  return error instanceof Error ? error.message : fallback;
}
