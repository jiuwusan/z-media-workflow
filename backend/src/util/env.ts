export const defaultAppBasePath = '';

/** 读取并校验端口环境变量。 */
export function readPort(name: string, fallback: number): number {
  const port = Number(process.env[name] ?? fallback);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`${name} must be an integer between 1 and 65535`);
  }
  return port;
}

/** 读取并规范化站点部署前缀，非根路径统一为 `/xxx`（无尾斜杠），未设置、为空或 `/` 时返回空字符串。 */
export function readAppBasePath(raw: string | undefined = process.env.APP_BASE_PATH): string {
  const value = raw === undefined ? defaultAppBasePath : raw.trim();
  if (!value || value === '/') return '';
  const trimmed = value.replace(/^\/+|\/+$/gu, '');
  if (!trimmed || !/^[a-z0-9._~/-]+$/iu.test(trimmed) || trimmed.includes('..') || trimmed.includes('//')) {
    throw new Error('APP_BASE_PATH must be empty or a valid URL path prefix');
  }
  return `/${trimmed}`;
}
