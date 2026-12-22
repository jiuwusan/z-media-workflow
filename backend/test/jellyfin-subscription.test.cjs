const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { test } = require('node:test');
const {
  BadRequestException,
  ConflictException,
  HttpException,
  HttpStatus,
  UnauthorizedException,
} = require('@nestjs/common');
const { ApiExceptionFilter } = require('../src/middleware/api-exception.filter');
const { ApiCode } = require('../src/model/api-response.model');
const { JellyfinSubscriptionFeedback } = require('../src/model/jellyfin-subscription-feedback.entity');
const { JellyfinSubscriptionVersion } = require('../src/model/jellyfin-subscription-version.entity');
const { JellyfinSubscription } = require('../src/model/jellyfin-subscription.entity');
const { JellyfinUser } = require('../src/model/jellyfin-user.entity');
const { JellyfinSubscriptionAdminService } = require('../src/service/jellyfin-subscription-admin.service');
const { JellyfinSubscriptionService } = require('../src/service/jellyfin-subscription.service');

/** 构造内存仓储、Redis 计数桩与管理/订阅服务实例。 */
function createHarness({ globalJellyfin = { baseUrl: 'http://jf.internal:8096', configured: true }, remoteUsers = new Map() } = {}) {
  const users = [];
  const subscriptions = [];
  const versions = [];
  const feedbacks = [];
  const configStore = new Map();
  const redisCounters = new Map();

  const matchesWhere = (row, where) => {
    if (!where) return true;
    return Object.entries(where).every(([key, expected]) => {
      if (expected && typeof expected === 'object' && '_type' in expected && expected._type === 'in') {
        return expected._value.includes(row[key]);
      }
      return row[key] === expected;
    });
  };

  const sortRows = (rows, order) => {
    if (!order) return rows;
    const entries = Object.entries(order);
    return [...rows].sort((a, b) => {
      for (const [key, dir] of entries) {
        const av = a[key] instanceof Date ? a[key].getTime() : a[key];
        const bv = b[key] instanceof Date ? b[key].getTime() : b[key];
        if (av === bv) continue;
        const cmp = av < bv ? -1 : 1;
        return dir === 'DESC' ? -cmp : cmp;
      }
      return 0;
    });
  };

  const makeRepo = (list, defaults) => ({
    create: input => ({ ...defaults(), ...input }),
    find: async (opts = {}) => {
      let rows = list.filter(row => matchesWhere(row, opts.where));
      rows = sortRows(rows, opts.order);
      if (typeof opts.take === 'number') rows = rows.slice(0, opts.take);
      return rows;
    },
    findBy: async where => list.filter(row => matchesWhere(row, where)),
    findOneBy: async where => list.find(row => matchesWhere(row, where)) ?? null,
    countBy: async where => list.filter(row => matchesWhere(row, where)).length,
    save: async entity => {
      const idx = list.findIndex(item => item.id === entity.id);
      const now = new Date();
      if (idx >= 0) {
        list[idx] = { ...list[idx], ...entity, updatedAt: now };
        return list[idx];
      }
      const created = { ...defaults(), ...entity, createdAt: entity.createdAt ?? now, updatedAt: entity.updatedAt ?? now };
      list.push(created);
      return created;
    },
    delete: async where => {
      for (let i = list.length - 1; i >= 0; i--) {
        if (matchesWhere(list[i], where)) list.splice(i, 1);
      }
    },
  });

  const userRepo = makeRepo(users, () => ({ id: randomUUID() }));
  const subRepo = makeRepo(subscriptions, () => ({}));
  const verRepo = makeRepo(versions, () => ({ id: randomUUID() }));
  const fbRepo = makeRepo(feedbacks, () => ({ id: randomUUID() }));

  const getRepository = entity => {
    if (entity === JellyfinUser) return userRepo;
    if (entity === JellyfinSubscription) return subRepo;
    if (entity === JellyfinSubscriptionVersion) return verRepo;
    if (entity === JellyfinSubscriptionFeedback) return fbRepo;
    throw new Error('Unexpected entity');
  };

  const manager = { getRepository };
  const database = {
    getRepository: async entity => getRepository(entity),
    transaction: async work => work(manager),
  };
  const configs = {
    get: async name => (configStore.has(name) ? structuredClone(configStore.get(name)) : null),
    update: async (name, change, initial) => {
      if (!configStore.has(name) && initial !== undefined) configStore.set(name, structuredClone(initial));
      const updated = await change(structuredClone(configStore.get(name)), manager);
      configStore.set(name, structuredClone(updated));
      return structuredClone(updated);
    },
  };
  const redis = {
    incrementWithExpiry: async key => {
      const next = (redisCounters.get(key) ?? 0) + 1;
      redisCounters.set(key, next);
      return next;
    },
  };
  const jellyfin = {
    readConfig: async () => globalJellyfin,
    connect: async () => ({
      user: async id => remoteUsers.get(id) ?? null,
    }),
  };

  const admin = new JellyfinSubscriptionAdminService(database, configs, jellyfin);
  const service = new JellyfinSubscriptionService(database, redis, jellyfin, admin);
  return { service, admin, users, subscriptions, versions, feedbacks, redisCounters };
}

test('subscription lifecycle enforces direct min version, avoids bumping on label-only edits, supports rollback and custom tokens', async () => {
  const jfUserId = 'a'.repeat(32);
  const remoteUsers = new Map([[jfUserId, { id: jfUserId, name: 'mom', isAdministrator: false }]]);
  const { service, admin, users, subscriptions, versions } = createHarness({ remoteUsers });

  const user = {
    id: randomUUID(),
    jellyfinUserId: jfUserId,
    jellyfinUsername: 'mom',
    jellyfinPassword: 'mom-plain-password',
    note: '妈妈',
    createdAt: new Date(),
    updatedAt: new Date(),
  };
  users.push(user);

  // 未配置全局代理时不能创建代理模式订阅。
  await assert.rejects(
    () => service.createSubscription({
      label: '代理测试', userId: user.id, useProxy: true, resolution: '1080p', totalBitrateBps: 4_000_000,
    }),
    BadRequestException,
  );

  // 非法自定义令牌被拒绝。
  await assert.rejects(
    () => service.createSubscription({
      label: '短令牌', userId: user.id, useProxy: false, resolution: '1080p', totalBitrateBps: 4_000_000, token: 'too-short',
    }),
    BadRequestException,
  );

  // 直连模式即使传入 minClientVersionCode=50，也自动抬升为 72 并自动发布 v1。
  const created = await service.createSubscription({
    label: '妈妈手机',
    userId: user.id,
    useProxy: false,
    resolution: '1080p',
    totalBitrateBps: 4_000_000,
    refreshIntervalSeconds: 900,
    minClientVersionCode: 50,
  });
  assert.equal(created.subscription.currentRevision, 1);
  assert.equal(created.subscription.minClientVersionCode, 72);
  assert.match(created.link, /^\/api\/jellyfin-subscription\/client\/config#[A-Za-z0-9_-]{43}$/);
  assert.equal('token' in created.subscription, false);

  const subId = created.subscription.id;
  // 列表接口绝不暴露 token 与密码。
  const listed = await service.listSubscriptions();
  assert.equal(listed.length, 1);
  assert.equal('token' in listed[0], false);
  assert.equal('jellyfinPassword' in listed[0], false);

  // 仅修改备注名称，不递增版本号。
  const labelOnly = await service.updateSubscription(subId, {
    label: '妈妈的新手机',
    userId: user.id,
    useProxy: false,
    resolution: '1080p',
    totalBitrateBps: 4_000_000,
    refreshIntervalSeconds: 900,
    minClientVersionCode: 72,
  });
  assert.equal(labelOnly.published, false);
  assert.equal(labelOnly.subscription.currentRevision, 1);
  assert.equal(labelOnly.subscription.label, '妈妈的新手机');

  // 配置全局代理后切换至代理模式 + 4K，自动发布 v2。
  await admin.saveSettings({
    clientBaseUrl: 'https://jf.example.com',
    proxy: { host: 'proxy.example.com', port: 8080, username: 'px', password: 'pw' },
  });
  // 全局地址变更已自动同步该订阅为 v2，再修改画质和代理发布为 v3。
  assert.equal(subscriptions[0].currentRevision, 2);

  const edited = await service.updateSubscription(subId, {
    label: '妈妈的新手机',
    userId: user.id,
    useProxy: true,
    resolution: '4k',
    totalBitrateBps: 0,
    refreshIntervalSeconds: 1800,
    minClientVersionCode: 72,
    note: '改用 4K 与代理',
  });
  assert.equal(edited.published, true);
  assert.equal(edited.subscription.currentRevision, 3);

  // 历史版本列表按版本号倒序，且不含 snapshotJson / 密码。
  const history = await service.listVersions(subId);
  assert.deepEqual(history.map(item => item.revision), [3, 2, 1]);
  assert.equal('snapshotJson' in history[0], false);
  assert.equal(history[0].summary.useProxy, true);
  assert.equal(history[2].summary.useProxy, false);

  // 乐观锁：错误的 expectedRevision 拒绝回滚。
  await assert.rejects(
    () => service.rollbackVersion(subId, { targetRevision: 1, expectedRevision: 2 }),
    ConflictException,
  );

  // 回滚到 v1：严格单调递增生成 v4，并将订阅设置同步回 v1（直连 / 1080p）。
  const rolled = await service.rollbackVersion(subId, { targetRevision: 1, expectedRevision: 3 });
  assert.equal(rolled.revision, 4);
  assert.equal(rolled.subscription.currentRevision, 4);
  assert.equal(rolled.subscription.useProxy, false);
  assert.equal(rolled.subscription.resolution, '1080p');
  const v4 = versions.find(v => v.subscriptionId === subId && v.revision === 4);
  assert.equal(v4.note, '回滚至 v1');
  assert.equal(JSON.parse(v4.snapshotJson).revision, 4);

  // 自定义令牌与冲突校验（不递增版本号）。
  const customToken = 'My.Custom_Token~2026-Mom';
  const rotated = await service.rotateSubscriptionToken(subId, customToken);
  assert.equal(rotated.link, `/api/jellyfin-subscription/client/config#${customToken}`);
  assert.equal(subscriptions[0].currentRevision, 4);
  assert.equal((await service.getSubscriptionLink(subId)).link, rotated.link);

  // 另一条订阅不能占用相同令牌。
  await assert.rejects(
    () => service.createSubscription({
      label: '冲突令牌', userId: user.id, useProxy: false, resolution: '1080p', totalBitrateBps: 4_000_000, token: customToken,
    }),
    ConflictException,
  );

  // 当托管用户在 Jellyfin 侧已被删除时，禁止用于新建订阅。
  remoteUsers.delete(jfUserId);
  await assert.rejects(
    () => service.createSubscription({
      label: '失效用户', userId: user.id, useProxy: false, resolution: '1080p', totalBitrateBps: 4_000_000,
    }),
    BadRequestException,
  );

  // 删除订阅级联清理版本历史，保留托管用户。
  await service.deleteSubscription(subId);
  assert.equal(subscriptions.length, 0);
  assert.equal(versions.length, 0);
  assert.equal(users.length, 1);
});

test('client config protocol enforces rate limit, bearer auth, disabled (2410), min version (2426), ETag unchanged, and feedback 50-row cap', async () => {
  const jfUserId = 'b'.repeat(32);
  const remoteUsers = new Map([[jfUserId, { id: jfUserId, name: 'living', isAdministrator: false }]]);
  const { service, users, feedbacks, redisCounters } = createHarness({ remoteUsers });

  const user = {
    id: randomUUID(),
    jellyfinUserId: jfUserId,
    jellyfinUsername: 'living',
    jellyfinPassword: 'living-password',
    note: null,
    createdAt: new Date(),
    updatedAt: new Date(),
  };
  users.push(user);

  const token = 'LivingRoom-Custom-Token-2026';
  const { subscription } = await service.createSubscription({
    label: '客厅电视',
    userId: user.id,
    useProxy: false,
    resolution: '4k',
    totalBitrateBps: 0,
    minClientVersionCode: 72,
    token,
  });

  // 1. 缺失或大小写不匹配的令牌返回 1401。
  await assert.rejects(
    () => service.fetchClientConfig({
      clientIp: '10.0.0.1', authorization: undefined, clientVersionHeader: '72', ifNoneMatch: undefined,
    }),
    UnauthorizedException,
  );
  await assert.rejects(
    () => service.fetchClientConfig({
      clientIp: '10.0.0.1', authorization: `Bearer ${token.toLowerCase()}`, clientVersionHeader: '72', ifNoneMatch: undefined,
    }),
    UnauthorizedException,
  );

  // 2. 客户端版本过低返回业务码 2426，且经过 ApiExceptionFilter 映射为 HTTP 200 + code 2426。
  let versionError = null;
  try {
    await service.fetchClientConfig({
      clientIp: '10.0.0.1', authorization: `Bearer ${token}`, clientVersionHeader: '71', ifNoneMatch: undefined,
    });
  } catch (err) {
    versionError = err;
  }
  assert.ok(versionError instanceof HttpException);
  assert.equal(versionError.getResponse().code, ApiCode.ClientVersionTooOld);

  // 3. 首次拉取返回完整配置快照与相对 feedbackUrl。
  const firstFetch = await service.fetchClientConfig({
    clientIp: '10.0.0.1', authorization: `Bearer ${token}`, clientVersionHeader: '72', ifNoneMatch: undefined,
  });
  assert.equal(firstFetch.unchanged, false);
  assert.equal(firstFetch.feedbackUrl, 'feedback');
  assert.equal(firstFetch.config.schemaVersion, 3);
  assert.equal(firstFetch.config.subscriptionId, subscription.id);
  assert.equal(firstFetch.config.connection.proxy, null);
  assert.equal(firstFetch.config.connection.jellyfin.username, 'living');
  assert.equal(firstFetch.config.connection.jellyfin.password, 'living-password');

  // 4. 携带匹配 ETag 返回 unchanged: true（不含 config）。
  const secondFetch = await service.fetchClientConfig({
    clientIp: '10.0.0.1', authorization: `Bearer ${token}`, clientVersionHeader: '72', ifNoneMatch: firstFetch.etag,
  });
  assert.deepEqual(secondFetch, {
    unchanged: true,
    etag: firstFetch.etag,
    revision: 1,
  });

  // 5. 停用订阅后即使携带匹配 ETag 也必须返回业务码 2410（不能用 ETag 绕过停用）。
  await service.setSubscriptionState(subscription.id, false);
  let disabledError = null;
  try {
    await service.fetchClientConfig({
      clientIp: '10.0.0.1', authorization: `Bearer ${token}`, clientVersionHeader: '72', ifNoneMatch: firstFetch.etag,
    });
  } catch (err) {
    disabledError = err;
  }
  assert.ok(disabledError instanceof HttpException);
  assert.equal(disabledError.getResponse().code, ApiCode.SubscriptionDisabled);

  // 验证 ApiExceptionFilter 将 2410 与 2426 均以 HTTP 200 输出准确业务码。
  const replies = [];
  const filter = new ApiExceptionFilter({
    httpAdapter: {
      isHeadersSent: () => false,
      setHeader: () => {},
      reply: (_res, body, status) => replies.push({ body, status }),
    },
  });
  const fakeHost = { switchToHttp: () => ({ getResponse: () => ({}) }) };
  filter.catch(disabledError, fakeHost);
  filter.catch(versionError, fakeHost);
  assert.equal(replies[0].status, HttpStatus.OK);
  assert.equal(replies[0].body.code, 2410);
  assert.equal(replies[1].status, HttpStatus.OK);
  assert.equal(replies[1].body.code, 2426);

  // 6. 触发 IP 限流（超过 120 次/分钟）返回 429 -> 1429。
  redisCounters.set('jfsub:rl:config:10.0.0.99', 120);
  await assert.rejects(
    () => service.fetchClientConfig({
      clientIp: '10.0.0.99', authorization: `Bearer ${token}`, clientVersionHeader: '72', ifNoneMatch: undefined,
    }),
    err => err instanceof HttpException && err.getStatus() === HttpStatus.TOO_MANY_REQUESTS,
  );

  // 7. 设备反馈：参数校验、按明文 device_id 去重更新、超过 50 条自动裁剪保留最新 50 条。
  await assert.rejects(
    () => service.submitClientFeedback({
      clientIp: '10.0.0.2',
      authorization: `Bearer ${token}`,
      body: { deviceId: 'short', platform: 'android', versionCode: 72, revision: 1, status: 'applied', errorCode: '' },
    }),
    BadRequestException,
  );

  for (let i = 1; i <= 55; i++) {
    const devId = `device-living-tv-${String(i).padStart(4, '0')}`;
    await service.submitClientFeedback({
      clientIp: '10.0.0.2',
      authorization: `Bearer ${token}`,
      body: { deviceId: devId, platform: 'android', versionCode: 72, revision: 1, status: 'applied', errorCode: '' },
    });
    // 给每条递增明确历史时间戳（早于当前系统时间），验证裁剪保留最新 50 条。
    const row = feedbacks.find(fb => fb.deviceId === devId);
    row.seenAt = new Date(Date.UTC(2026, 0, 1, 0, 0, i));
  }
  // 再重复上报最后一台设备，验证原地更新不新增重复行。
  await service.submitClientFeedback({
    clientIp: '10.0.0.2',
    authorization: `Bearer ${token}`,
    body: {
      deviceId: 'device-living-tv-0055', platform: 'android', versionCode: 73, revision: 1, status: 'error', errorCode: 'REVOKED',
    },
  });

  const savedFeedbacks = await service.listFeedbacks(subscription.id);
  assert.equal(savedFeedbacks.length, 50);
  assert.equal(savedFeedbacks[0].deviceId, 'device-living-tv-0055');
  assert.equal(savedFeedbacks[0].status, 'error');
  assert.equal(savedFeedbacks[0].errorCode, 'REVOKED');
  assert.equal(savedFeedbacks.some(item => item.deviceId === 'device-living-tv-0001'), false);
});
