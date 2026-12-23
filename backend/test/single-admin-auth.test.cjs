const assert = require('node:assert/strict');
const { test } = require('node:test');
const { QueryFailedError } = require('typeorm');
const { AuthService } = require('../src/service/auth.service.ts');
const { SessionService } = require('../src/service/session.service.ts');
const { SetupService } = require('../src/service/setup.service.ts');
const { adminConfigName, readAdminCredentials, sessionCookieOptions } = require('../src/util/auth-request.ts');

/** 创建内存版 Redis 替身，模拟单管理员会话与限流计数。 */
function createMemoryRedis() {
  const store = new Map();
  const counters = new Map();
  return {
    store,
    get: async key => store.get(key) ?? null,
    set: async (key, value) => { store.set(key, value); },
    delete: async key => { store.delete(key); },
    incrementWithExpiry: async key => {
      const next = (counters.get(key) ?? 0) + 1;
      counters.set(key, next);
      return next;
    },
    evaluate: async (script, keys, args = []) => {
      if (script.includes("return redis.call('DEL', KEYS[1])")) return Number(store.delete(keys[0]));
      if (script.includes("redis.call('SET', KEYS[2], ARGV[2])")) {
        const [sessionKey, accountKey, ...clearKeys] = keys;
        if ((store.get(accountKey) ?? '') !== args[0]) return 0;
        store.set(accountKey, args[1]);
        store.set(sessionKey, args[2]);
        for (const k of clearKeys) {
          store.delete(k);
          counters.delete(k);
        }
        return 1;
      }
      const [sessionKey, accountKey] = keys;
      const session = store.get(sessionKey);
      if (!session) return false;
      const match = /^(\d+):([0-9a-f]+)$/.exec(session);
      if (!match) return false;
      const account = store.get(accountKey);
      const prefix = `${match[1]}:${match[2]}:`;
      if (!account || !account.startsWith(prefix)) return false;
      return [account.slice(prefix.length), 0];
    },
  };
}

/** 创建内存版 system_configs 仓储与数据库替身。 */
function createMemoryDb() {
  const rows = new Map();
  const repo = {
    findOneBy: async ({ name }) => rows.get(name) ?? null,
    findOne: async ({ where }) => rows.get(where.name) ?? null,
    insert: async entity => {
      if (rows.has(entity.name)) {
        throw new QueryFailedError('INSERT', [], { code: 'ER_DUP_ENTRY' });
      }
      rows.set(entity.name, structuredClone(entity));
    },
  };
  return {
    rows,
    getRepository: async () => repo,
    transaction: async work => work({ getRepository: () => repo }),
  };
}

test('SetupService stores single admin in system_configs.auth.admin and blocks duplicate setup', async () => {
  const db = createMemoryDb();
  const setup = new SetupService(db);

  assert.deepEqual(await setup.status(), { initialized: false });
  assert.deepEqual(await setup.createAdmin('owner', 'OwnerPass123'), { initialized: true });
  assert.deepEqual(await setup.status(), { initialized: true });

  const saved = readAdminCredentials(db.rows.get(adminConfigName)?.value);
  assert.ok(saved);
  assert.equal(saved.username, 'owner');
  assert.equal(saved.sessionVersion, 0);
  assert.match(saved.passwordHash, /^[0-9a-f]{64}$/);
  assert.match(saved.passwordSalt, /^[0-9a-f]{32}$/);

  await assert.rejects(() => setup.createAdmin('another', 'AnotherPass123'), /系统已完成初始化/);
});

test('AuthService and SessionService authenticate against system_configs.auth.admin, rotate sessions, and enforce rate limits', async () => {
  const db = createMemoryDb();
  const redis = createMemoryRedis();
  const setup = new SetupService(db);
  const sessions = new SessionService(redis);
  const auth = new AuthService(db, redis, sessions);

  // 未初始化时拒绝登录
  await assert.rejects(() => auth.login('owner', 'OwnerPass123'), /账号或密码错误/);

  await setup.createAdmin('owner', 'OwnerPass123');

  // 错误用户名或错误密码均返回凭据错误
  await assert.rejects(() => auth.login('wrong', 'OwnerPass123'), /账号或密码错误/);
  await assert.rejects(() => auth.login('owner', 'WrongPass999'), /账号或密码错误/);

  // 正确凭据登录并签发会话
  const first = await auth.login('owner', 'OwnerPass123');
  assert.deepEqual(first.user, { username: 'owner' });
  assert.match(first.token, /^[A-Za-z0-9_-]{43}$/);
  assert.deepEqual((await sessions.authenticate(first.token, false)).user, { username: 'owner' });

  // 携带旧令牌重新登录会撤销旧令牌并保留新令牌有效
  const second = await auth.login('owner', 'OwnerPass123', first.token);
  assert.equal(await sessions.authenticate(first.token, false), null);
  assert.deepEqual((await sessions.authenticate(second.token, false)).user, { username: 'owner' });

  // 退出仅撤销当前令牌
  await auth.logout(second.token);
  assert.equal(await sessions.authenticate(second.token, false), null);

  // revokeAll 立即吊销所有已有会话
  const third = await auth.login('owner', 'OwnerPass123');
  assert.deepEqual((await sessions.authenticate(third.token, false)).user, { username: 'owner' });
  await sessions.revokeAll();
  assert.equal(await sessions.authenticate(third.token, false), null);

  // 15 分钟内失败超过 10 次触发 429 限流
  for (let i = 0; i < 10; i++) {
    await assert.rejects(() => auth.login('OWNER', 'BadPass123'), /账号或密码错误/);
  }
  await assert.rejects(() => auth.login('owner', 'OwnerPass123'), /尝试次数过多/);
});

test('sessionCookieOptions follows APP_BASE_PATH for default root and custom subpath deployments', () => {
  const previous = process.env.APP_BASE_PATH;
  try {
    delete process.env.APP_BASE_PATH;
    assert.equal(sessionCookieOptions().path, '/api');

    process.env.APP_BASE_PATH = '/mediaflow';
    assert.equal(sessionCookieOptions().path, '/mediaflow/api');

    process.env.APP_BASE_PATH = '/custom/sub/';
    assert.equal(sessionCookieOptions().path, '/custom/sub/api');

    process.env.APP_BASE_PATH = '';
    assert.equal(sessionCookieOptions().path, '/api');

    process.env.APP_BASE_PATH = '/';
    assert.equal(sessionCookieOptions().path, '/api');
  } finally {
    if (previous === undefined) delete process.env.APP_BASE_PATH;
    else process.env.APP_BASE_PATH = previous;
  }
});
