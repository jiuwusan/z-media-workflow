import { resolve } from 'node:path';
import type { NextConfig } from 'next';

const defaultBasePath = '';

/** 读取并规范化站点部署前缀，非根路径统一为 `/xxx`（无尾斜杠），未设置、为空或 `/` 时部署到根目录。 */
function resolveBasePath(raw: string | undefined): string {
  const value = raw === undefined ? defaultBasePath : raw.trim();
  if (!value || value === '/') return '';
  const trimmed = value.replace(/^\/+|\/+$/gu, '');
  if (!trimmed || !/^[a-z0-9._~/-]+$/iu.test(trimmed) || trimmed.includes('..') || trimmed.includes('//')) {
    throw new Error('APP_BASE_PATH must be empty or a valid URL path prefix');
  }
  return `/${trimmed}`;
}

const basePath = resolveBasePath(process.env.APP_BASE_PATH);

const config: NextConfig = {
  ...(basePath ? { basePath } : {}),
  env: {
    NEXT_PUBLIC_BASE_PATH: basePath,
  },
  output: 'standalone',
  outputFileTracingRoot: resolve(process.cwd(), '..'),
  experimental: {
    // 放宽同源 /api 代理超时，避免批量删除 Jellyfin 大目录或 AI 识别耗时超过默认 30 秒时前端误报 500。
    proxyTimeout: 120_000,
  },
  async redirects() {
    if (!basePath) return [];
    return [
      {
        source: '/',
        destination: basePath,
        basePath: false,
        permanent: false,
      },
    ];
  },
  async rewrites() {
    return [
      {
        source: '/api/:path*',
        destination: 'http://127.0.0.1:3001/api/:path*',
      },
    ];
  },
};

export default config;
