const SESSION_COOKIE = 'zmw_session';

export function readSessionToken(cookie: string | undefined): string | undefined {
  const entry = cookie?.split(';').map((part) => part.trim()).find((part) => part.startsWith(SESSION_COOKIE + '='));
  const token = entry?.slice(SESSION_COOKIE.length + 1);
  return token && /^[0-9a-f]{64}$/.test(token) ? token : undefined;
}

export function sessionCookie(token: string, maxAge: number, secure: boolean): string {
  return `${SESSION_COOKIE}=${token}; Path=/; Max-Age=${maxAge}; HttpOnly; SameSite=Strict${secure ? '; Secure' : ''}`;
}
