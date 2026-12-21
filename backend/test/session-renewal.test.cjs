require('reflect-metadata');

const assert = require('node:assert/strict');
const { createHash, randomUUID } = require('node:crypto');
const { test } = require('node:test');
const { Module } = require('@nestjs/common');
const { APP_FILTER, APP_GUARD, APP_INTERCEPTOR, NestFactory } = require('@nestjs/core');
const { AuthController } = require('../src/controller/auth.controller');
const { ApiExceptionFilter } = require('../src/middleware/api-exception.filter');
const { ApiHttpAdapter } = require('../src/middleware/api-http.adapter');
const { ApiResponseInterceptor } = require('../src/middleware/api-response.interceptor');
const { AuthGuard } = require('../src/middleware/auth.guard');
const { AuthService } = require('../src/service/auth.service');
const { RedisService } = require('../src/service/redis.service');
const { SessionService } = require('../src/service/session.service');
const { sessionCookie, sessionRenewalMilliseconds } = require('../src/util/auth-request');

test('真实 Redis 会话在 7 天边界换发，并发只签发一个新 Cookie', {
  skip: process.env.AUTH_REDIS_TEST !== '1' && 'Set AUTH_REDIS_TEST=1 to verify against isolated Redis keys',
}, async (context) => {
  const namespace = 'auth-test-' + randomUUID();
  process.env.AUTH_SESSION_NAMESPACE = namespace;
  const user = { username: 'owner' };
  const rateKey = 'auth:test:' + namespace;
  class AuthTestModule {}
  Module({
    controllers: [AuthController],
    providers: [
      RedisService, SessionService,
      { provide: APP_GUARD, useClass: AuthGuard },
      { provide: APP_FILTER, useClass: ApiExceptionFilter },
      { provide: APP_INTERCEPTOR, useClass: ApiResponseInterceptor },
      {
        provide: AuthService,
        inject: [SessionService],
        useFactory: sessions => ({
          login: async () => ({ user, token: await sessions.issue(user, 0, rateKey) }),
          logout: token => sessions.revokeToken(token),
        }),
      },
    ],
  })(AuthTestModule);

  const app = await NestFactory.create(AuthTestModule, new ApiHttpAdapter(), { logger: false, abortOnError: false });
  const redis = app.get(RedisService);
  const keys = [rateKey, `auth:account:${namespace}:admin`];
  let origin;

  function remember(cookie) {
    const token = cookie.slice(sessionCookie.length + 1);
    const key = `auth:session:${namespace}:${createHash('sha256').update(token).digest('hex')}`;
    keys.push(key);
    return key;
  }

  async function request(path, options) {
    const response = await fetch(origin + '/auth/' + path, options);
    assert.equal(response.status, 200);
    const setCookie = response.headers.get('set-cookie');
    return { body: await response.json(), setCookie, cookie: setCookie?.split(';')[0] };
  }

  async function login() {
    const response = await request('login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: user.username, password: 'Test-only' }),
    });
    assert.equal(response.body.code, 200);
    assert.match(response.setCookie, /Max-Age=2592000/);
    assert.match(response.setCookie, /HttpOnly/);
    return response.cookie;
  }

  try {
    await app.listen(0, '127.0.0.1');
    origin = await app.getUrl();
    const oldCookie = await login();
    const oldKey = remember(oldCookie);
    const oldSession = { headers: { Cookie: oldCookie } };
    const ttl = key => redis.evaluate("return redis.call('PTTL', KEYS[1])", [key]);
    const setTtl = (key, ms) => redis.evaluate("return redis.call('PEXPIRE', KEYS[1], ARGV[1])", [key], [String(ms)]);
    assert.ok(await ttl(oldKey) > 2_591_990_000);

    // 在鉴权脚本内设置下一次读取的 TTL，避免网络耗时使毫秒边界测试不稳定。
    const evaluate = redis.evaluate.bind(redis);
    let nextTtl = sessionRenewalMilliseconds + 1;
    context.mock.method(redis, 'evaluate', (script, scriptKeys, args) => {
      if (nextTtl === undefined || scriptKeys[0] !== oldKey || scriptKeys.length !== 3) {
        return evaluate(script, scriptKeys, args);
      }
      const value = nextTtl;
      nextTtl = undefined;
      return evaluate(`redis.call('PEXPIRE', KEYS[1], ${value})\n${script}`, scriptKeys, args);
    });
    const early = await request('me', oldSession);
    assert.deepEqual(early.body.data, user);
    assert.equal(early.setCookie, null);

    nextTtl = sessionRenewalMilliseconds;
    const responses = await Promise.all(Array.from({ length: 8 }, () => request('me', oldSession)));
    const winners = responses.filter(result => result.body.code === 200);
    assert.equal(winners.length, 1);
    assert.equal(responses.filter(result => result.body.code === 1410 && result.setCookie === null).length, 7);
    const renewed = winners[0];
    assert.match(renewed.setCookie, /Max-Age=2592000/);
    assert.notEqual(renewed.cookie, oldCookie);
    assert.ok(await ttl(remember(renewed.cookie)) > 2_591_990_000);
    assert.equal((await request('me', oldSession)).body.code, 1410);
    const newSession = { headers: { Cookie: renewed.cookie } };
    assert.deepEqual((await request('me', newSession)).body.data, user);

    const logout = cookie => request('logout', {
      method: 'POST',
      headers: { Cookie: cookie, 'X-Media-Workflow-Request': '1' },
    });
    assert.equal((await logout(oldCookie)).body.code, 1410);
    assert.equal((await logout(renewed.cookie)).body.code, 200);
    assert.equal((await request('me', newSession)).body.code, 1401);

    const logoutInWindow = await login();
    await setTtl(remember(logoutInWindow), sessionRenewalMilliseconds);
    const signedOut = await logout(logoutInWindow);
    assert.equal(signedOut.body.code, 200);
    assert.match(signedOut.setCookie, /Expires=Thu, 01 Jan 1970/);
    assert.equal((await request('me', { headers: { Cookie: logoutInWindow } })).body.code, 1401);

    const expiring = await login();
    await setTtl(remember(expiring), 0);
    const expired = await request('me', { headers: { Cookie: expiring } });
    assert.equal(expired.body.code, 1401);
    assert.equal(expired.setCookie, null);
  } finally {
    try {
      await Promise.all(keys.map(key => redis.delete(key)));
    } finally {
      await app.close();
    }
  }
});
