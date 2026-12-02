import { AppError } from '../util/error.js';
import { sleep } from '../util/timing.js';

export function createHttpClient({ baseUrl, headers = {}, timeoutMs = 15000 }) {
  const base = new URL(baseUrl.endsWith('/') ? baseUrl : `${baseUrl}/`);
  return async (path, { method = 'GET', query, json, form, timeout = timeoutMs, responseType = 'text', includeStatus = false } = {}) => {
    const url = new URL(path.replace(/^\/+/, ''), base);
    if (url.origin !== base.origin || !url.pathname.startsWith(base.pathname)) throw new AppError('非法 API 路径');
    for (const [key, value] of Object.entries(query ?? {})) if (value !== undefined && value !== null) url.searchParams.set(key, String(value));
    const requestHeaders = { ...headers };
    let body;
    if (json !== undefined) { body = JSON.stringify(json); requestHeaders['Content-Type'] = 'application/json'; }
    if (form) { body = new URLSearchParams(Object.entries(form).map(([k, v]) => [k, String(v)])); requestHeaders['Content-Type'] = 'application/x-www-form-urlencoded'; }
    for (let attempt = 0; ; attempt++) {
      try {
        const res = await fetch(url, { method, headers: requestHeaders, body, redirect: 'manual', signal: AbortSignal.timeout(timeout) });
        if (responseType === 'image' && res.status === 404) { await res.body?.cancel(); return null; }
        if (method === 'GET' && (res.status === 429 || res.status >= 500) && attempt < 2) { await res.body?.cancel(); await sleep(200 * 2 ** attempt); continue; }
        if (!res.ok) {
          await res.body?.cancel();
          const error = new AppError(`上游 API ${method} ${url.pathname} 返回 HTTP ${res.status}`, 502, 'UPSTREAM_ERROR');
          if (includeStatus) error.upstreamStatus = res.status;
          throw error;
        }
        if (responseType === 'image') {
          const contentType = res.headers.get('content-type')?.split(';')[0].trim().toLowerCase();
          if (!['image/jpeg', 'image/png', 'image/webp', 'image/gif', 'image/avif'].includes(contentType)) { await res.body?.cancel(); throw new AppError('上游返回了无效海报图片', 502); }
          return { contentType, body: Buffer.from(await res.arrayBuffer()) };
        }
        const raw = await res.text();
        let data = raw || undefined;
        if (raw && res.headers.get('content-type')?.includes('json')) {
          try { data = JSON.parse(raw); } catch { throw new AppError('上游返回了无效 JSON', 502); }
        }
        return includeStatus ? { status: res.status, data } : data;
      } catch (error) {
        if (error instanceof AppError) throw error;
        if (method === 'GET' && attempt < 2) { await sleep(200 * 2 ** attempt); continue; }
        throw new AppError('上游连接失败或请求超时', 502, 'UPSTREAM_UNAVAILABLE');
      }
    }
  };
}
