/** 规范化站点部署前缀，非根路径统一为 `/xxx`（无尾斜杠），根路径返回空字符串。 */
export const appBasePath = (process.env.NEXT_PUBLIC_BASE_PATH ?? '').replace(/\/+$/u, '');

/** 为站内绝对路径或静态资源路径补齐部署前缀。 */
export function withBasePath(path: string): string {
  if (!appBasePath) return path;
  if (path === '/') return appBasePath;
  const normalized = path.startsWith('/') ? path : `/${path}`;
  return normalized === appBasePath || normalized.startsWith(`${appBasePath}/`)
    ? normalized
    : `${appBasePath}${normalized}`;
}
