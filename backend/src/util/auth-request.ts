import type { CookieOptions, Request } from 'express';
import { readAppBasePath } from './env';
import { isJsonObject } from './rss-items';

export const sessionCookie = 'z_media_workflow_session';
export const sessionSeconds = 30 * 24 * 60 * 60;
export const sessionRenewalMilliseconds = 7 * 24 * 60 * 60 * 1000;
export const adminConfigName = 'auth.admin';

/** 单管理员保存在 system_configs 中的完整凭据结构。 */
export type AdminCredentialsConfig = {
  username: string;
  passwordHash: string;
  passwordSalt: string;
  sessionVersion: number;
};

/** 鉴权接口公开的管理员字段。 */
export type AuthUser = {
  username: string;
};

/** 通过会话 Guard 校验后附加到请求上的管理员身份和会话令牌。 */
export type AuthRequest = Request & { authUser: AuthUser; sessionToken: string };

/** 校验并读取 system_configs 中的单管理员凭据，结构不完整时返回 null。 */
export function readAdminCredentials(value: unknown): AdminCredentialsConfig | null {
  if (!isJsonObject(value)) return null;
  const { username, passwordHash, passwordSalt, sessionVersion } = value;
  if (
    typeof username !== 'string' || !username.trim() || username.length > 64
    || typeof passwordHash !== 'string' || !/^[0-9a-f]{64}$/iu.test(passwordHash)
    || typeof passwordSalt !== 'string' || !/^[0-9a-f]{32}$/iu.test(passwordSalt)
    || typeof sessionVersion !== 'number' || !Number.isInteger(sessionVersion) || sessionVersion < 0
  ) {
    return null;
  }
  return { username: username.trim(), passwordHash, passwordSalt, sessionVersion };
}

/** 返回统一的 Cookie 属性，确保登录和退出操作使用同一路径。 */
export function sessionCookieOptions(): CookieOptions {
  const secure = process.env.AUTH_COOKIE_SECURE;
  const basePath = readAppBasePath();
  return {
    httpOnly: true,
    sameSite: 'strict',
    secure: secure === 'true' || (secure !== 'false' && process.env.NODE_ENV === 'production'),
    path: `${basePath}/api`,
  };
}

/** 提取 Cookie 中格式有效的会话标识。 */
export function readSessionToken(request: Request): string | undefined {
  const prefix = `${sessionCookie}=`;
  for (const value of request.headers.cookie?.split(';') ?? []) {
    const cookie = value.trim();
    if (cookie.startsWith(prefix)) {
      const token = cookie.slice(prefix.length);
      return /^[A-Za-z0-9_-]{43}$/.test(token) ? token : undefined;
    }
  }
}
