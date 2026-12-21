import { ApiCode, requestApi } from '../../../api-response';

export type MediaLibrary = { id: string; name: string; mediaType: 'movie' | 'series' };
export type RecognitionSettings = { refreshWaitSeconds: number };
export type RecognitionTask = {
  id: string;
  trigger: 'manual' | 'completed';
  status: 'waiting' | 'checking' | 'completed' | 'failed';
  registered: number;
  recognized: number;
  retry: number;
  removed: number;
  startedAt: string;
  finishedAt: string | null;
  checkAfter?: string;
  message: string | null;
};
export type RecognitionRecord = {
  jellyfinItemId: string;
  sourceName: string | null;
  parsedName: string | null;
  parsedYear: number | null;
  selectedCandidate: { name: string; year: number | null; providerIds: Record<string, string> } | null;
  matchMethod: 'exact' | 'title' | 'ai' | 'nameOnly' | 'yearOnly' | 'manual' | null;
  status: 'pending' | 'processing' | 'confirming' | 'retry' | 'recognized' | 'removed';
  message: string | null;
  lastAttemptAt: string | null;
  lastTaskId: string | null;
  recognizedAt: string | null;
};
export type ManualRecognitionFields = { name: string | null; nameEn: string | null; year: number | null };
export type ManualRecognitionCandidate = NonNullable<RecognitionRecord['selectedCandidate']> & { posterUrl?: string | null };
export type ManualRecognitionSearch = {
  searchId: string | null;
  items: ManualRecognitionCandidate[];
};
export type CompletionRecord = {
  id: string;
  torrentHash: string;
  savePath?: string;
  contentPath?: string;
  status: 'completed' | 'skipped' | 'failed';
  message: string | null;
  finishedAt: string;
};

/** 走统一 API 会话处理，写请求带现有 JSON 和防跨站标头。 */
export async function recognitionRequest<T>(path: string, options?: { method?: 'POST' | 'PUT' | 'DELETE'; body?: unknown; signal?: AbortSignal }) {
  const sendBody = options?.method && (options.method !== 'DELETE' || options.body !== undefined);
  const result = await requestApi<T>('/api/media-recognition/' + path, {
    signal: options?.signal,
    cache: 'no-store',
    ...(options?.method ? {
      method: options.method,
      headers: {
        'X-Media-Workflow-Request': '1',
        ...(sendBody ? { 'Content-Type': 'application/json' } : {}),
      },
      ...(sendBody ? { body: JSON.stringify(options.body ?? {}) } : {}),
    } : {}),
  });
  if (!result) return undefined;
  if (result.code !== ApiCode.Success) throw new Error(result.message);
  if (result.data === undefined) throw new Error('媒体识别接口返回了空结果');
  return result.data;
}

/** 格式化 API 返回的时间，缺少时间时使用统一占位。 */
export function recognitionTime(value?: string | null): string {
  return value ? new Date(value).toLocaleString('zh-CN', { hour12: false }) : '-';
}

/** 保留业务失败原因，将网络错误显示为可操作的提示。 */
export function failureText(error: unknown): string {
  return error instanceof Error && !(error instanceof TypeError) && error.message !== 'API transport failed'
    && error.message !== 'Invalid API response' ? error.message : '暂时无法访问媒体识别服务，请稍后重试';
}
