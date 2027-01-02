import { ApiCode, requestApi } from '../../../api-response';
import { withBasePath } from '../../../base-path';

export type MediaLibrary = { id: string; name: string; title?: string | null; mediaType: 'movie' | 'series' };
export type RecognitionSettings = {
  refreshWaitSeconds: number;
  scheduledCheckEnabled: boolean;
  scheduledCheckIntervalMinutes: number;
  scheduledCheckCron?: string;
};
export type RecognitionTask = {
  id: string;
  trigger: 'manual' | 'completed' | 'scheduled';
  status: 'waiting' | 'checking' | 'completed' | 'failed';
  registered: number;
  recognized: number;
  retry: number;
  removed: number;
  repairedEpisodes?: number;
  startedAt: string;
  finishedAt: string | null;
  checkAfter?: string;
  message: string | null;
};
export type RepairEpisodesResult = {
  jellyfinItemId: string;
  checked: number;
  repaired: number;
  skipped: number;
  failed: number;
};
export type DeleteRecognitionRecordResult = {
  jellyfinItemId: string;
  deletedJellyfin: boolean;
  deletedTorrents: number;
  deletedDownloadRecords: number;
  note: string | null;
};
export type RecognitionFallbackMetadata = {
  posterUrl: string | null;
  posterStatus: 'uploaded' | 'failed' | 'none';
  posterError: string | null;
  rssMediaId: string | null;
};
export type RecognitionExtra = {
  metadata?: RecognitionFallbackMetadata;
};
export type RecognitionRecord = {
  jellyfinItemId: string;
  sourceName: string | null;
  parsedName: string | null;
  parsedYear: number | null;
  selectedCandidate: { name: string; year: number | null; providerIds: Record<string, string> } | null;
  extra?: RecognitionExtra | null;
  matchMethod: 'exact' | 'title' | 'ai' | 'nameOnly' | 'yearOnly' | 'manual' | 'rss_desc' | 'av_code' | null;
  status: 'pending' | 'processing' | 'confirming' | 'retry' | 'recognized' | 'removed';
  message: string | null;
  lastAttemptAt: string | null;
  lastTaskId: string | null;
  recognizedAt: string | null;
};
export type RetryPosterResult = {
  jellyfinItemId: string;
  status: RecognitionRecord['status'];
  matchMethod: RecognitionRecord['matchMethod'];
  extra: RecognitionExtra | null;
  message: string | null;
  lastAttemptAt: string | null;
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

export type PosterSize = 'thumb' | 'detail';

export type PosterLoadResult =
  | { status: 'loaded'; blob: Blob }
  | { status: 'missing' }
  | { status: 'error' }
  | { status: 'redirecting' };

/** 生成已识别记录的同源海报代理地址，支持 thumb（海报墙缩略图）与 detail（详情高清图）并附带版本参数绕过旧缓存。 */
export function recognitionPosterUrl(
  libraryId: string,
  itemId: string,
  version?: string | null,
  size: PosterSize = 'detail',
): string {
  const params = new URLSearchParams();
  if (size === 'thumb') params.set('size', 'thumb');
  if (version) params.set('v', version);
  const query = params.toString();
  return withBasePath(
    `/api/media-recognition/libraries/${encodeURIComponent(libraryId)}/records/${encodeURIComponent(itemId)}/poster${query ? '?' + query : ''}`,
  );
}

/** 读取已识别记录的 Jellyfin 实际主海报，区分无海报（404）、异常失败及会话失效跳转。 */
export async function fetchRecognitionPoster(
  libraryId: string,
  itemId: string,
  version: string | null | undefined,
  signal?: AbortSignal,
): Promise<PosterLoadResult> {
  const url = recognitionPosterUrl(libraryId, itemId, version);
  const readOnce = () => fetch(url, { credentials: 'same-origin', signal });

  let response = await readOnce();
  for (const delay of [50, 150, 350]) {
    if (signal?.aborted) return { status: 'error' };
    const contentType = (response.headers.get('content-type') ?? '').toLowerCase();
    if (response.status === 200 && contentType.startsWith('image/')) {
      return { status: 'loaded', blob: await response.blob() };
    }
    if (response.status === 404) return { status: 'missing' };
    if (response.status === 200 && contentType.includes('application/json')) {
      const payload = await response.json().catch(() => null) as { code?: number } | null;
      if (payload?.code === ApiCode.SessionReplaced) {
        await new Promise(resolve => setTimeout(resolve, delay));
        if (signal?.aborted) return { status: 'error' };
        response = await readOnce();
        continue;
      }
      if (payload?.code === ApiCode.Unauthenticated && typeof window !== 'undefined') {
        const loginPath = withBasePath('/login');
        if (window.location.pathname !== loginPath) window.location.replace(loginPath);
        return { status: 'redirecting' };
      }
    }
    return { status: 'error' };
  }

  const finalType = (response.headers.get('content-type') ?? '').toLowerCase();
  if (response.status === 200 && finalType.startsWith('image/')) {
    return { status: 'loaded', blob: await response.blob() };
  }
  return response.status === 404 ? { status: 'missing' } : { status: 'error' };
}

export const maxPosterUploadBytes = 5 * 1024 * 1024;
export const posterUploadAccept = 'image/jpeg,image/png,image/webp,image/gif';

const allowedPosterMimes = new Set(['image/jpeg', 'image/png', 'image/webp', 'image/gif']);
const posterExtToMime: Record<string, string> = {
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  png: 'image/png',
  webp: 'image/webp',
  gif: 'image/gif',
};

/** 识别本地所选海报文件的合法 MIME 类型，仅允许 JPEG、PNG、WebP 与 GIF。 */
export function resolvePosterFileMime(file: File): string | null {
  const raw = file.type.split(';', 1)[0].trim().toLowerCase();
  const normalized = raw === 'image/jpg' ? 'image/jpeg' : raw;
  if (normalized) return allowedPosterMimes.has(normalized) ? normalized : null;
  const ext = file.name.split('.').pop()?.trim().toLowerCase() ?? '';
  return posterExtToMime[ext] ?? null;
}

/** 上传本地图片作为已识别条目的 Jellyfin 主海报（原始二进制流，上限 5 MB）。 */
export async function uploadRecognitionPoster(
  libraryId: string,
  itemId: string,
  file: File,
): Promise<RetryPosterResult | undefined> {
  const contentType = resolvePosterFileMime(file);
  if (!contentType) throw new Error('仅支持上传 JPEG、PNG、WebP 或 GIF 格式的海报图片');
  if (file.size <= 0) throw new Error('海报图片内容不能为空');
  if (file.size > maxPosterUploadBytes) throw new Error('海报图片大小不能超过 5 MB');

  const result = await requestApi<RetryPosterResult>(
    `/api/media-recognition/libraries/${encodeURIComponent(libraryId)}/records/${encodeURIComponent(itemId)}/poster`,
    {
      method: 'POST',
      cache: 'no-store',
      headers: {
        'X-Media-Workflow-Request': '1',
        'Content-Type': contentType,
      },
      body: file,
    },
  );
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
