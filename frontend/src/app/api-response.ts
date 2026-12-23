import { withBasePath } from './base-path';

/** 前端需要据以跳转或刷新状态的业务响应码。 */
export const ApiCode = {
  Success: 200,
  Unauthenticated: 1401,
  Forbidden: 1403,
  Conflict: 1409,
  SessionReplaced: 1410,
  Unavailable: 1503,
  InvalidCredentials: 2401,
  SubscriptionDisabled: 2410,
  ClientVersionTooOld: 2426,
} as const;

type ApiResponse<T> = {
  code: number;
  message: string;
  data?: T;
};

/** 请求接口并校验统一的业务响应格式。 */
async function fetchApi<T>(path: string, options?: RequestInit): Promise<ApiResponse<T>> {
  const response = await fetch(withBasePath(path), options);
  if (response.status !== 200) throw new Error('API transport failed');
  const result = await response.json() as ApiResponse<T> | null;
  if (!result || typeof result.code !== 'number' || typeof result.message !== 'string') {
    throw new Error('Invalid API response');
  }
  return result;
}

/** 会话换发冲突发生在业务处理之前，可以用浏览器收到的新 Cookie 重试。 */
export async function requestApi<T = unknown>(path: string, options?: RequestInit): Promise<ApiResponse<T> | undefined> {
  let result = await fetchApi<T>(path, options);
  for (const delay of [50, 150, 350, 750, 1500]) {
    if (result.code !== ApiCode.SessionReplaced || options?.signal?.aborted) break;
    await new Promise(resolve => setTimeout(resolve, delay));
    if (options?.signal?.aborted) return;
    result = await fetchApi<T>(path, options);
  }
  if (options?.signal?.aborted) return;
  const loginPath = withBasePath('/login');
  if (result.code === ApiCode.Unauthenticated && typeof window !== 'undefined' && window.location.pathname !== loginPath) {
    window.location.replace(loginPath);
    // 页面即将离开，调用方无需继续显示这次会话错误。
    return;
  }
  return result;
}
