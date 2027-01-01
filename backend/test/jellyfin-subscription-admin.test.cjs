const assert = require('node:assert/strict');
const http = require('node:http');
const { randomUUID } = require('node:crypto');
const { test } = require('node:test');
const { BadRequestException, ConflictException, NotFoundException, UnauthorizedException } = require('@nestjs/common');
const { ApiCode } = require('../src/model/api-response.model');
const { JellyfinSubscription } = require('../src/model/jellyfin-subscription.entity');
const { JellyfinSubscriptionVersion } = require('../src/model/jellyfin-subscription-version.entity');
const { jellyfinSubscriptionConfigName } = require('../src/model/jellyfin-subscription.model');
const { JellyfinUser } = require('../src/model/jellyfin-user.entity');
const { formatJellyfinLibraryName, jellyfinAuthHeader, JellyfinClient } = require('../src/service/jellyfin.service');
const { JellyfinSubscriptionAdminService } = require('../src/service/jellyfin-subscription-admin.service');

/** 启动本地 HTTP 桩服务模拟 Jellyfin API，并在测试结束时关闭。 */
async function withMockServer(handler, run) {
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const rawBody = Buffer.concat(chunks).toString('utf8');
    const body = rawBody ? JSON.parse(rawBody) : null;
    await handler(req, body, res);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  try {
    return await run(`http://127.0.0.1:${port}`);
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
}

/** 构造内存仓储与事务桩，覆盖托管用户、订阅与版本历史读写。 */
function createMemoryHarness({ globalJellyfin = { baseUrl: 'http://jf.internal:8096', configured: true }, client = null } = {}) {
  const users = [];
  const subscriptions = [];
  const versions = [];
  const configStore = new Map();

  const matchesWhere = (row, where) => {
    if (!where) return true;
    return Object.entries(where).every(([key, expected]) => {
      if (expected && typeof expected === 'object' && '_type' in expected && expected._type === 'in') {
        return expected._value.includes(row[key]);
      }
      return row[key] === expected;
    });
  };

  const makeRepo = (list, defaults) => ({
    create: input => ({ ...defaults(), ...input }),
    find: async (opts = {}) => {
      let rows = list.filter(row => matchesWhere(row, opts.where));
      if (opts.order?.createdAt === 'ASC') rows = [...rows].sort((a, b) => a.createdAt - b.createdAt);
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
    createQueryBuilder: () => ({
      select() { return this; },
      addSelect() { return this; },
      groupBy() { return this; },
      async getRawMany() {
        const counts = new Map();
        for (const sub of subscriptions) counts.set(sub.userId, (counts.get(sub.userId) ?? 0) + 1);
        return Array.from(counts.entries()).map(([userId, total]) => ({ userId, total: String(total) }));
      },
    }),
  });

  const userRepo = makeRepo(users, () => ({ id: randomUUID() }));
  const subRepo = makeRepo(subscriptions, () => ({}));
  const verRepo = makeRepo(versions, () => ({ id: randomUUID() }));

  const getRepository = entity => {
    if (entity === JellyfinUser) return userRepo;
    if (entity === JellyfinSubscription) return subRepo;
    if (entity === JellyfinSubscriptionVersion) return verRepo;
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

  const jellyfin = {
    readConfig: async () => globalJellyfin,
    connect: async () => {
      if (!client) throw new Error('Jellyfin unavailable');
      return client;
    },
  };

  const service = new JellyfinSubscriptionAdminService(database, configs, jellyfin);
  return { service, users, subscriptions, versions, configStore };
}

test('JellyfinClient reads all libraries, validates user auth, resets password with fallback, and merges library Policy without clobbering other fields', async () => {
  const libMovies = '1'.repeat(32);
  const libMusic = '2'.repeat(32);
  const libAnime = '3'.repeat(32);
  const userId = 'a'.repeat(32);
  const calls = [];
  let savedPolicy = null;

  await withMockServer((req, body, res) => {
    calls.push({ method: req.method, url: req.url, headers: req.headers, body });
    res.setHeader('Content-Type', 'application/json');

    if (req.method === 'GET' && req.url === '/Library/VirtualFolders') {
      res.end(JSON.stringify([
        { ItemId: libMovies, Name: 'movie', CollectionType: 'movies', Locations: ['/MediasVol3/movies'] },
        { ItemId: libAnime, Name: '动漫', CollectionType: 'tvshows', Locations: ['/MediasVol3/anime'] },
        { ItemId: libMusic, Name: '音乐', CollectionType: 'music', Locations: ['/MediasVol3/music'] },
      ]));
      return;
    }
    if (req.method === 'GET' && req.url === '/Library/MediaFolders') {
      res.end(JSON.stringify({
        Items: [
          { Id: libMovies, Name: '电影', CollectionType: 'movies' },
          { Id: libAnime, Name: '动漫', CollectionType: 'tvshows' },
        ],
      }));
      return;
    }
    if (req.method === 'GET' && req.url === `/Users/${userId}`) {
      res.end(JSON.stringify({
        Id: userId,
        Name: 'mom',
        Policy: {
          IsAdministrator: false,
          IsDisabled: false,
          EnableAllFolders: true,
          EnabledFolders: [],
          EnableRemoteAccess: true,
          MaxParentalRating: 13,
          EnableVideoPlaybackTranscoding: false,
        },
      }));
      return;
    }
    if (req.method === 'POST' && req.url === `/Users/${userId}/Policy`) {
      savedPolicy = body;
      res.statusCode = 204;
      res.end();
      return;
    }
    if (req.method === 'POST' && req.url === '/Users/AuthenticateByName') {
      assert.equal(req.headers['x-emby-token'], undefined);
      assert.match(req.headers.authorization, /^MediaBrowser /);
      if (body.Username === 'mom' && body.Pw === 'good-pass') {
        res.end(JSON.stringify({ User: { Id: userId, Name: 'mom', Policy: { IsAdministrator: false } } }));
      } else {
        res.statusCode = 401;
        res.end();
      }
      return;
    }
    if (req.method === 'POST' && req.url === `/Users/Password?userId=${userId}`) {
      res.statusCode = 404;
      res.end();
      return;
    }
    if (req.method === 'POST' && req.url === `/Users/${userId}/Password`) {
      assert.equal(body.NewPw, 'new-pass-123');
      res.statusCode = 204;
      res.end();
      return;
    }
    res.statusCode = 404;
    res.end();
  }, async baseUrl => {
    const client = new JellyfinClient(baseUrl, 'admin-api-key');

    const libs = await client.allLibraries();
    assert.deepEqual(libs, [
      { id: libMovies, name: 'movie 电影', title: '电影', collectionType: 'movies' },
      { id: libAnime, name: '动漫', title: '动漫', collectionType: 'tvshows' },
      { id: libMusic, name: '音乐', title: null, collectionType: 'music' },
    ]);
    const mediaLibs = await client.libraries();
    assert.deepEqual(mediaLibs, [
      { id: libMovies, name: 'movie', title: '电影', mediaType: 'movie', locations: ['/MediasVol3/movies'] },
      { id: libAnime, name: '动漫', title: '动漫', mediaType: 'series', locations: ['/MediasVol3/anime'] },
    ]);
    assert.equal(formatJellyfinLibraryName('varietys', '综艺'), 'varietys 综艺');
    assert.equal(formatJellyfinLibraryName('动漫', '动漫'), '动漫');
    assert.equal(formatJellyfinLibraryName('音乐', null), '音乐');

    const updated = await client.updateUserLibraryPolicy(userId, false, [libMovies]);
    assert.equal(updated.enableAllFolders, false);
    assert.deepEqual(updated.enabledFolders, [libMovies]);
    // 验证未破坏原有其余 Policy 字段。
    assert.equal(savedPolicy.EnableRemoteAccess, true);
    assert.equal(savedPolicy.MaxParentalRating, 13);
    assert.equal(savedPolicy.EnableVideoPlaybackTranscoding, false);
    assert.equal(savedPolicy.EnableAllFolders, false);
    assert.deepEqual(savedPolicy.EnabledFolders, [libMovies]);

    const authOk = await client.authenticateUser('mom', 'good-pass');
    assert.deepEqual(authOk, { id: userId, name: 'mom' });
    for (const call of calls.filter(entry => entry.url !== '/Users/AuthenticateByName')) {
      assert.equal(call.headers['x-emby-token'], undefined);
      assert.equal(call.headers.authorization, jellyfinAuthHeader('admin-api-key'));
    }

    await assert.rejects(
      () => client.authenticateUser('mom', 'wrong-pass'),
      err => err instanceof UnauthorizedException && err.getResponse().code === ApiCode.InvalidCredentials,
    );

    await client.resetUserPassword(userId, 'new-pass-123');
    assert.ok(calls.some(call => call.url === `/Users/${userId}/Password`));
  });
});

test('global settings protect referenced proxy, return proxy password for backfill, overwrite on edit/clear, and auto-republish affected enabled subscriptions', async () => {
  const { service, users, subscriptions, versions, configStore } = createMemoryHarness();

  const initial = await service.getSettings();
  assert.equal(initial.jellyfinConfigured, true);
  assert.equal(initial.effectiveBaseUrl, 'http://jf.internal:8096');
  assert.equal(initial.proxy, null);

  const user = {
    id: randomUUID(),
    jellyfinUserId: 'b'.repeat(32),
    jellyfinUsername: 'alice',
    jellyfinPassword: 'pw1',
    note: null,
    createdAt: new Date(),
    updatedAt: new Date(),
  };
  users.push(user);

  // 保存初始代理，并校验管理端设置接口返回密码以供表单密文回填。
  const savedProxy = await service.saveSettings({
    clientBaseUrl: '',
    proxy: { host: 'proxy1.example.com', port: 8080, username: 'puser', password: 'secret-proxy-password' },
  });
  assert.equal(savedProxy.proxy.hasPassword, true);
  assert.equal(savedProxy.proxy.password, 'secret-proxy-password');
  assert.equal((await service.getSettings()).proxy.password, 'secret-proxy-password');

  const serverInstanceId = configStore.get(jellyfinSubscriptionConfigName).serverInstanceId;
  // 构造 3 条订阅：启用代理、启用直连、停用代理。
  subscriptions.push(
    {
      id: '1'.repeat(32), label: '代理手机', userId: user.id, useProxy: true,
      resolution: '1080p', totalBitrateBps: 4_000_000, refreshIntervalSeconds: 900, minClientVersionCode: 72,
      enabled: true, currentRevision: 1, token: 'token-proxy-enabled-01', createdAt: new Date(), updatedAt: new Date(),
    },
    {
      id: '2'.repeat(32), label: '直连电视', userId: user.id, useProxy: false,
      resolution: '4k', totalBitrateBps: 0, refreshIntervalSeconds: 900, minClientVersionCode: 72,
      enabled: true, currentRevision: 1, token: 'token-direct-enabled-02', createdAt: new Date(), updatedAt: new Date(),
    },
    {
      id: '3'.repeat(32), label: '停用代理', userId: user.id, useProxy: true,
      resolution: '720p', totalBitrateBps: 3_000_000, refreshIntervalSeconds: 900, minClientVersionCode: 72,
      enabled: false, currentRevision: 1, token: 'token-proxy-disabled-03', createdAt: new Date(), updatedAt: new Date(),
    },
  );

  // 代理仍被启用订阅引用，清空代理须拒绝并返回冲突。
  await assert.rejects(
    () => service.saveSettings({ clientBaseUrl: null, proxy: null }),
    ConflictException,
  );

  // 修改代理端口并提交回填的原密码：应保留原密码，并仅自动同步“启用且使用代理”的 1 条订阅。
  const proxyUpdated = await service.saveSettings({
    clientBaseUrl: null,
    proxy: { host: 'proxy1.example.com', port: 9090, username: 'puser', password: 'secret-proxy-password' },
  });
  assert.equal(proxyUpdated.syncedSubscriptions, 1);
  assert.equal(proxyUpdated.proxy.password, 'secret-proxy-password');
  assert.equal(configStore.get(jellyfinSubscriptionConfigName).proxy.password, 'secret-proxy-password');
  assert.equal(subscriptions[0].currentRevision, 2);
  assert.equal(subscriptions[1].currentRevision, 1);
  assert.equal(subscriptions[2].currentRevision, 1);
  assert.equal(versions.length, 1);
  const proxySnapshot = JSON.parse(versions[0].snapshotJson);
  assert.equal(proxySnapshot.serverInstanceId, serverInstanceId);
  assert.equal(proxySnapshot.connection.proxy.port, 9090);
  assert.equal(proxySnapshot.connection.proxy.password, 'secret-proxy-password');

  // 代理和地址均未变动再次保存：不应误触发订阅同步。
  const noChange = await service.saveSettings({
    clientBaseUrl: null,
    proxy: { host: 'proxy1.example.com', port: 9090, username: 'puser', password: 'secret-proxy-password' },
  });
  assert.equal(noChange.syncedSubscriptions, 0);
  assert.equal(subscriptions[0].currentRevision, 2);

  // 配置客户端覆盖地址：所有启用订阅（代理 + 直连共 2 条）均自动递增版本，停用订阅不变。
  const urlUpdated = await service.saveSettings({
    clientBaseUrl: 'https://jf.public.example.com/',
    proxy: { host: 'proxy1.example.com', port: 9090, username: 'puser', password: 'secret-proxy-password' },
  });
  assert.equal(urlUpdated.effectiveBaseUrl, 'https://jf.public.example.com');
  assert.equal(urlUpdated.syncedSubscriptions, 2);
  assert.equal(subscriptions[0].currentRevision, 3);
  assert.equal(subscriptions[1].currentRevision, 2);
  assert.equal(subscriptions[2].currentRevision, 1);

  // 仅填密码不填账号必须报错。
  await assert.rejects(
    () => service.saveSettings({
      clientBaseUrl: 'https://jf.public.example.com',
      proxy: { host: 'proxy1.example.com', port: 9090, username: '', password: 'secret-proxy-password' },
    }),
    BadRequestException,
  );

  // 保留账号但清空密码：直接清空原密码并同步受影响代理订阅。
  const clearedPasswordOnly = await service.saveSettings({
    clientBaseUrl: 'https://jf.public.example.com',
    proxy: { host: 'proxy1.example.com', port: 9090, username: 'puser', password: '' },
  });
  assert.equal(clearedPasswordOnly.proxy.username, 'puser');
  assert.equal(clearedPasswordOnly.proxy.password, '');
  assert.equal(clearedPasswordOnly.proxy.hasPassword, false);
  assert.equal(clearedPasswordOnly.syncedSubscriptions, 1);

  // 直接清空账号与密码：切换为无认证代理并同步受影响代理订阅。
  const clearedAuth = await service.saveSettings({
    clientBaseUrl: 'https://jf.public.example.com',
    proxy: { host: 'proxy1.example.com', port: 9090, username: '', password: '' },
  });
  assert.equal(clearedAuth.proxy.username, '');
  assert.equal(clearedAuth.proxy.password, '');
  assert.equal(clearedAuth.proxy.hasPassword, false);
  assert.equal(clearedAuth.syncedSubscriptions, 1);
});

test('managed users support creation, adoption (verify & reset), library updates, password reset sync, and reference-protected deletion', async () => {
  const libA = 'a'.repeat(32);
  const libB = 'b'.repeat(32);
  const remoteAdminId = '9'.repeat(32);
  const remoteExistingId = '8'.repeat(32);
  const remoteCreatedId = '7'.repeat(32);
  const resetCalls = [];
  const policyCalls = [];
  let deletedRemote = false;

  const remoteUsers = new Map([
    [remoteAdminId, {
      id: remoteAdminId, name: 'admin', isAdministrator: true, isDisabled: false,
      enableAllFolders: true, enabledFolders: [], policy: { IsAdministrator: true },
    }],
    [remoteExistingId, {
      id: remoteExistingId, name: 'dad', isAdministrator: false, isDisabled: false,
      enableAllFolders: true, enabledFolders: [], policy: { IsAdministrator: false, EnableRemoteAccess: true },
    }],
  ]);

  const fakeClient = {
    allLibraries: async () => [
      { id: libA, name: '电影', collectionType: 'movies' },
      { id: libB, name: '剧集', collectionType: 'tvshows' },
    ],
    users: async () => Array.from(remoteUsers.values()),
    user: async id => remoteUsers.get(id) ?? null,
    createUser: async name => {
      const created = {
        id: remoteCreatedId, name, isAdministrator: false, isDisabled: false,
        enableAllFolders: true, enabledFolders: [], policy: { IsAdministrator: false, EnableRemoteAccess: true },
      };
      remoteUsers.set(created.id, created);
      return created;
    },
    authenticateUser: async (username, password) => {
      if (username === 'dad' && password === 'dad-old-pass') return { id: remoteExistingId, name: 'dad' };
      throw new UnauthorizedException({ code: ApiCode.InvalidCredentials, message: 'Jellyfin 用户名或密码错误' });
    },
    resetUserPassword: async (id, pw) => {
      resetCalls.push({ id, pw });
    },
    updateUserLibraryPolicy: async (id, enableAllFolders, enabledFolders) => {
      policyCalls.push({ id, enableAllFolders, enabledFolders });
      const user = remoteUsers.get(id);
      if (!user) throw new NotFoundException('Jellyfin 中不存在该用户');
      user.enableAllFolders = enableAllFolders;
      user.enabledFolders = enabledFolders;
      return user;
    },
    deleteUser: async () => { deletedRemote = true; },
  };

  const { service, users, subscriptions, versions } = createMemoryHarness({ client: fakeClient });

  // 未纳管列表仅含普通用户 dad，过滤管理员 admin。
  const unmanaged = await service.listUnmanagedUsers();
  assert.deepEqual(unmanaged.map(item => item.username), ['dad']);

  // 新建用户：重名拒绝、合法创建并写入权限且不回传明文密码。
  await assert.rejects(
    () => service.createManagedUser({ username: 'DAD', password: 'p1', enableAllFolders: true, enabledFolders: [] }),
    ConflictException,
  );
  const created = await service.createManagedUser({
    username: 'kid', password: 'kid-password', note: '儿童房', enableAllFolders: false, enabledFolders: [libA],
  });
  assert.equal(created.username, 'kid');
  assert.equal('jellyfinPassword' in created, false);
  assert.deepEqual(created.enabledFolders, [libA]);
  assert.equal(users.find(u => u.id === created.id).jellyfinPassword, 'kid-password');

  // 纳管已有用户：拒绝管理员、拒绝错误密码（2401）、支持校验通过与管理员重置两种模式。
  await assert.rejects(
    () => service.adoptManagedUser({ jellyfinUserId: remoteAdminId, password: 'x' }),
    BadRequestException,
  );
  await assert.rejects(
    () => service.adoptManagedUser({ jellyfinUserId: remoteExistingId, password: 'wrong' }),
    err => err instanceof UnauthorizedException && err.getResponse().code === ApiCode.InvalidCredentials,
  );
  const adopted = await service.adoptManagedUser({
    jellyfinUserId: remoteExistingId, password: 'dad-old-pass', note: '爸爸',
  });
  assert.equal(adopted.username, 'dad');
  assert.equal(users.find(u => u.id === adopted.id).jellyfinPassword, 'dad-old-pass');

  // 纳管已有用户（勾选重置密码）：不校验旧密码，直接走管理员重置密码并入表。
  const remoteResetAdoptId = '6'.repeat(32);
  remoteUsers.set(remoteResetAdoptId, {
    id: remoteResetAdoptId, name: 'uncle', isAdministrator: false, isDisabled: false,
    enableAllFolders: true, enabledFolders: [], policy: { IsAdministrator: false },
  });
  const adoptedByReset = await service.adoptManagedUser({
    jellyfinUserId: remoteResetAdoptId, password: 'uncle-reset-pass', resetPassword: true, note: '叔叔',
  });
  assert.equal(adoptedByReset.username, 'uncle');
  assert.equal(users.find(u => u.id === adoptedByReset.id).jellyfinPassword, 'uncle-reset-pass');
  assert.ok(resetCalls.some(call => call.id === remoteResetAdoptId && call.pw === 'uncle-reset-pass'));
  await service.deleteManagedUser(adoptedByReset.id);
  remoteUsers.delete(remoteResetAdoptId);

  // 更新媒体库权限校验合法性并透传调用。
  await assert.rejects(
    () => service.updateManagedUserLibraries(adopted.id, { enableAllFolders: false, enabledFolders: ['f'.repeat(32)] }),
    BadRequestException,
  );
  const updatedLibs = await service.updateManagedUserLibraries(adopted.id, {
    enableAllFolders: false, enabledFolders: [libA, libB],
  });
  assert.deepEqual(updatedLibs.enabledFolders, [libA, libB]);
  assert.equal(policyCalls.length, 2);

  // 关联 1 条启用订阅与 1 条停用订阅，重置密码应同步启用订阅并保留停用订阅不动。
  subscriptions.push(
    {
      id: '4'.repeat(32), label: '爸爸手机', userId: adopted.id, useProxy: false,
      resolution: '1080p', totalBitrateBps: 4_000_000, refreshIntervalSeconds: 900, minClientVersionCode: 72,
      enabled: true, currentRevision: 1, token: 'dad-token-enabled-01', createdAt: new Date(), updatedAt: new Date(),
    },
    {
      id: '5'.repeat(32), label: '爸爸旧机', userId: adopted.id, useProxy: false,
      resolution: '720p', totalBitrateBps: 3_000_000, refreshIntervalSeconds: 900, minClientVersionCode: 72,
      enabled: false, currentRevision: 1, token: 'dad-token-disabled-02', createdAt: new Date(), updatedAt: new Date(),
    },
  );
  const resetResult = await service.resetManagedUserPassword(adopted.id, { password: 'dad-new-pass' });
  assert.equal(resetResult.syncedSubscriptions, 1);
  assert.equal(resetCalls.length, 2);
  assert.deepEqual(resetCalls[1], { id: remoteExistingId, pw: 'dad-new-pass' });
  assert.equal(users.find(u => u.id === adopted.id).jellyfinPassword, 'dad-new-pass');
  assert.equal(subscriptions[0].currentRevision, 2);
  assert.equal(subscriptions[1].currentRevision, 1);
  assert.equal(JSON.parse(versions[0].snapshotJson).connection.jellyfin.password, 'dad-new-pass');

  // 被订阅引用的托管用户禁止删除；无引用托管用户删除时仅删本地记录，不删 Jellyfin 账号。
  await assert.rejects(() => service.deleteManagedUser(adopted.id), ConflictException);
  await service.deleteManagedUser(created.id);
  assert.equal(users.some(u => u.id === created.id), false);
  assert.equal(deletedRemote, false);

  // 模拟远程 Jellyfin 删掉了 dad，列表应标明 existsInJellyfin: false。
  remoteUsers.delete(remoteExistingId);
  const listAfterRemoteDelete = await service.listManagedUsers();
  assert.equal(listAfterRemoteDelete.jellyfinAvailable, true);
  assert.equal(listAfterRemoteDelete.items.length, 1);
  assert.equal(listAfterRemoteDelete.items[0].existsInJellyfin, false);
  assert.equal(listAfterRemoteDelete.items[0].linkedSubscriptionCount, 2);
});
