export class EnvironmentError extends Error {}

function required(env: Record<string, unknown>, key: string): string {
  const value = env[key];
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new EnvironmentError(`缺少环境变量 ${key}`);
  }

  return value;
}

function port(env: Record<string, unknown>, key: string, fallback: number): number {
  const value = String(env[key] ?? fallback);
  const parsed = Number(value);
  if (!/^\d+$/.test(value) || parsed < 1 || parsed > 65535) {
    throw new EnvironmentError(`环境变量 ${key} 必须是 1 到 65535 之间的整数`);
  }

  return parsed;
}

function flag(env: Record<string, unknown>, key: string): boolean {
  const value = env[key] ?? 'false';
  if (value !== 'true' && value !== 'false') {
    throw new EnvironmentError(`环境变量 ${key} 必须是 true 或 false`);
  }

  return value === 'true';
}

export function validateEnvironment(env: Record<string, unknown>) {
  const mysqlHost = env.MYSQL_HOST === undefined ? '127.0.0.1' : required(env, 'MYSQL_HOST');
  const mysqlPublicKeyRetrieval = flag(env, 'MYSQL_ALLOW_PUBLIC_KEY_RETRIEVAL');
  if (mysqlPublicKeyRetrieval && !['127.0.0.1', '::1'].includes(mysqlHost)) {
    throw new EnvironmentError('只有 MYSQL_HOST 为环回地址时才允许开启 MYSQL_ALLOW_PUBLIC_KEY_RETRIEVAL');
  }

  const redisUrl = required(env, 'REDIS_URL');
  try {
    const url = new URL(redisUrl);
    if (
      !['redis:', 'rediss:'].includes(url.protocol) ||
      !url.hostname ||
      !/^(\/\d*)?$/.test(url.pathname)
    ) {
      throw new Error();
    }
    decodeURIComponent(url.username);
    decodeURIComponent(url.password);
  } catch {
    throw new EnvironmentError('环境变量 REDIS_URL 必须是有效的 redis:// 或 rediss:// 地址');
  }

  return {
    HOST: env.HOST === undefined ? '127.0.0.1' : required(env, 'HOST'),
    PORT: port(env, 'PORT', 3000),
    MYSQL_HOST: mysqlHost,
    MYSQL_TLS: flag(env, 'MYSQL_TLS'),
    MYSQL_ALLOW_PUBLIC_KEY_RETRIEVAL: mysqlPublicKeyRetrieval,
    MYSQL_PORT: port(env, 'MYSQL_PORT', 3306),
    MYSQL_USER: required(env, 'MYSQL_USER'),
    MYSQL_PASSWORD: required(env, 'MYSQL_PASSWORD'),
    MYSQL_DATABASE: required(env, 'MYSQL_DATABASE'),
    REDIS_URL: redisUrl,
    SESSION_COOKIE_SECURE: flag(env, 'SESSION_COOKIE_SECURE'),
    LOGIN_TRUST_PROXY: flag(env, 'LOGIN_TRUST_PROXY'),
    DOWNLOAD_COMPLETION_TOKEN: String(env.DOWNLOAD_COMPLETION_TOKEN ?? '').trim(),
  };
}

export type Environment = ReturnType<typeof validateEnvironment>;
