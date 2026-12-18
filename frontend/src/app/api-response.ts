/** 前端需要据以跳转或刷新状态的业务响应码。 */
export const ApiCode = {
  Success: 200,
  Unauthenticated: 1401,
  Forbidden: 1403,
  Conflict: 1409,
  Unavailable: 1503,
} as const;

type ApiResponse<T> = {
  code: number;
  message: string;
  data?: T;
};

/** 请求并解析业务响应，未登录或会话失效时统一跳转登录页。 */
export async function requestApi<T = unknown>(path: string, options?: RequestInit): Promise<ApiResponse<T> | undefined> {
  const response = await fetch(path, options);
  if (response.status !== 200) throw new Error('API transport failed');
  const result = await response.json() as ApiResponse<T> | null;
  if (!result || typeof result.code !== 'number' || typeof result.message !== 'string') {
    throw new Error('Invalid API response');
  }
  if (options?.signal?.aborted) return;
  if (result.code === ApiCode.Unauthenticated && typeof window !== 'undefined' && window.location.pathname !== '/login') {
    window.location.replace('/login');
    // 页面即将离开，调用方无需继续显示这次会话错误。
    return;
  }
  return result;
}
