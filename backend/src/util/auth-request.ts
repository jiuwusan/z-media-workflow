import type { CookieOptions, Request } from 'express';
import type { User } from '../model/user.entity';

export const sessionCookie = 'z_media_workflow_session';
export const sessionSeconds = 8 * 60 * 60;

/** 鉴权接口公开的账号字段，字段类型与用户实体一致。 */
export type AuthUser = Pick<User, 'id' | 'username' | 'role'>;

/** 通过会话 Guard 校验后附加到请求上的账号和会话信息。 */
export type AuthRequest = Request & { authUser: AuthUser; sessionToken: string };

/** 返回统一的 Cookie 属性，确保登录和退出操作使用同一路径。 */
export function sessionCookieOptions(): CookieOptions {
  const secure = process.env.AUTH_COOKIE_SECURE;
  return {
    httpOnly: true,
    sameSite: 'strict',
    secure: secure === 'true' || (secure !== 'false' && process.env.NODE_ENV === 'production'),
    path: '/api',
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
