const assert = require('node:assert/strict');
const { createHmac } = require('node:crypto');
const { createServer } = require('node:http');
const { test } = require('node:test');
const { SystemConfigController } = require('../src/controller/system-config.controller.ts');
const { SystemConfigServiceName } = require('../src/model/system-config.entity.ts');
const { MessageNotificationService } = require('../src/service/message-notification.service.ts');
const { SystemConfigService } = require('../src/service/system-config.service.ts');
const {
  buildDingTalkRequest,
  buildFeishuPayload,
  parseWebhookResponse,
  signDingTalkWebhook,
  signFeishuWebhook,
} = require('../src/util/message-notification.ts');

test('Feishu and DingTalk webhook signing follow official HMAC-SHA256 algorithms', () => {
  const nowMs = 1797487200123;
  const feishu = signFeishuWebhook('feishu-secret', nowMs);
  assert.equal(feishu.timestamp, '1797487200');
  assert.equal(feishu.sign, createHmac('sha256', '1797487200\nfeishu-secret').update('').digest('base64'));

  const ding = signDingTalkWebhook('SEC-ding-secret', nowMs);
  assert.equal(ding.timestamp, '1797487200123');
  assert.equal(ding.sign, createHmac('sha256', 'SEC-ding-secret').update('1797487200123\nSEC-ding-secret').digest('base64'));
});

test('payload builders support text/markdown formats and preserve DingTalk access_token query params', () => {
  const nowMs = 1797487200000;
  const feishuText = buildFeishuPayload({ title: '测试标题', content: '正文内容' }, 'sec-1', nowMs);
  assert.equal(feishuText.msg_type, 'text');
  assert.deepEqual(feishuText.content, { text: '测试标题\n正文内容' });
  assert.equal(feishuText.timestamp, '1797487200');
  assert.ok(typeof feishuText.sign === 'string' && feishuText.sign.length > 0);

  const feishuMd = buildFeishuPayload({ title: '卡片标题', content: '**加粗**', format: 'markdown' }, null, nowMs);
  assert.equal(feishuMd.msg_type, 'interactive');
  assert.equal(Object.hasOwn(feishuMd, 'sign'), false);
  assert.equal(feishuMd.card.header.title.content, '卡片标题');
  assert.equal(feishuMd.card.elements[0].content, '**加粗**');

  const ding = buildDingTalkRequest(
    'https://oapi.dingtalk.com/robot/send?access_token=tok123',
    { title: '测试标题', content: '正文内容', format: 'markdown' },
    'SEC999',
    nowMs,
  );
  const parsedUrl = new URL(ding.url);
  assert.equal(parsedUrl.searchParams.get('access_token'), 'tok123');
  assert.equal(parsedUrl.searchParams.get('timestamp'), String(nowMs));
  assert.equal(parsedUrl.searchParams.get('sign'), signDingTalkWebhook('SEC999', nowMs).sign);
  assert.deepEqual(ding.payload, {
    msgtype: 'markdown',
    markdown: { title: '测试标题', text: '### 测试标题\n\n正文内容' },
  });
});

test('parseWebhookResponse verifies upstream business codes for Feishu and DingTalk', () => {
  assert.deepEqual(parseWebhookResponse(SystemConfigServiceName.Feishu, '{"code":0,"msg":"success"}'), { ok: true });
  assert.deepEqual(parseWebhookResponse(SystemConfigServiceName.Feishu, '{"StatusCode":0,"StatusMessage":"success"}'), { ok: true });
  const feishuErr = parseWebhookResponse(SystemConfigServiceName.Feishu, '{"code":19021,"msg":"sign match fail"}');
  assert.equal(feishuErr.ok, false);
  assert.match(feishuErr.reason, /19021.*sign match fail/);

  assert.deepEqual(parseWebhookResponse(SystemConfigServiceName.DingTalk, '{"errcode":0,"errmsg":"ok"}'), { ok: true });
  const dingErr = parseWebhookResponse(SystemConfigServiceName.DingTalk, '{"errcode":310000,"errmsg":"sign not match"}');
  assert.equal(dingErr.ok, false);
  assert.match(dingErr.reason, /310000.*sign not match/);

  assert.equal(parseWebhookResponse(SystemConfigServiceName.Feishu, 'not json').ok, false);
});

test('MessageNotificationService aggregates 0, 1, or 2 configured channels and isolates single-channel failures', async t => {
  const received = [];
  let feishuReply = { status: 200, body: { code: 0, msg: 'success' } };
  let dingReply = { status: 200, body: { errcode: 0, errmsg: 'ok' } };

  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const url = new URL(req.url, 'http://127.0.0.1');
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    received.push({ path: url.pathname, search: Object.fromEntries(url.searchParams), body });
    const reply = url.pathname.startsWith('/feishu') ? feishuReply : dingReply;
    res.writeHead(reply.status, { 'Content-Type': 'application/json' }).end(JSON.stringify(reply.body));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));

  const base = `http://127.0.0.1:${server.address().port}`;
  const store = new Map();
  const service = new MessageNotificationService({ get: async name => store.get(name) ?? null });

  // 1. 两个渠道均未配置 -> 不发送任何请求
  const none = await service.notify({ title: '测试', content: '无渠道' });
  assert.deepEqual(none, { attempted: 0, succeeded: 0, results: [] });
  assert.equal(received.length, 0);

  // 2. 仅配置飞书 -> 只发飞书
  store.set('integration.feishu', { webhookUrl: `${base}/feishu/hook`, secret: 'f-sec' });
  const onlyFeishu = await service.notify({ title: '仅飞书', content: '内容 A' });
  assert.equal(onlyFeishu.attempted, 1);
  assert.equal(onlyFeishu.succeeded, 1);
  assert.deepEqual(onlyFeishu.results, [{ channel: 'feishu', ok: true }]);
  assert.equal(received.length, 1);
  assert.equal(received[0].path, '/feishu/hook');
  assert.ok(received[0].body.sign);

  // 3. 仅配置钉钉 -> 只发钉钉
  received.length = 0;
  store.set('integration.feishu', { webhookUrl: null, secret: null });
  store.set('integration.dingtalk', { webhookUrl: `${base}/ding/send?access_token=abc`, secret: 'd-sec' });
  const onlyDing = await service.notify({ title: '仅钉钉', content: '内容 B' });
  assert.equal(onlyDing.attempted, 1);
  assert.equal(onlyDing.succeeded, 1);
  assert.deepEqual(onlyDing.results, [{ channel: 'dingtalk', ok: true }]);
  assert.equal(received.length, 1);
  assert.equal(received[0].path, '/ding/send');
  assert.equal(received[0].search.access_token, 'abc');
  assert.ok(received[0].search.sign);

  // 4. 双渠道均配置 -> 两个都发送
  received.length = 0;
  store.set('integration.feishu', { webhookUrl: `${base}/feishu/hook`, secret: null });
  const both = await service.notify({ title: '双发', content: '内容 C', format: 'markdown' });
  assert.equal(both.attempted, 2);
  assert.equal(both.succeeded, 2);
  assert.equal(received.length, 2);

  // 5. 双渠道均配置，飞书异常失败不影响钉钉成功，且不抛异常
  received.length = 0;
  feishuReply = { status: 200, body: { code: 19021, msg: 'sign match fail' } };
  const partial = await service.notify({ title: '容错', content: '内容 D' });
  assert.equal(partial.attempted, 2);
  assert.equal(partial.succeeded, 1);
  assert.equal(partial.results.find(item => item.channel === 'feishu').ok, false);
  assert.equal(partial.results.find(item => item.channel === 'dingtalk').ok, true);

  // 6. 单渠道测试方法
  const testFail = await service.sendTest(SystemConfigServiceName.Feishu);
  assert.equal(testFail.ok, false);
  assert.match(testFail.reason, /19021/);
  const testOk = await service.sendTest(SystemConfigServiceName.DingTalk);
  assert.equal(testOk.ok, true);
  assert.ok(testOk.sentAt);
});

test('SystemConfigService and controller manage Feishu/DingTalk webhooks, secret clearing, and test endpoint safely', async () => {
  const rows = new Map([
    ['integration.jellyfin', { name: 'integration.jellyfin', value: { baseUrl: null, apiKey: null, defaultModel: null } }],
    ['integration.qbittorrent', { name: 'integration.qbittorrent', value: { baseUrl: null, apiKey: null, defaultModel: null } }],
    ['integration.deepseek', { name: 'integration.deepseek', value: { baseUrl: 'https://api.deepseek.com', apiKey: null, defaultModel: null } }],
    ['integration.feishu', { name: 'integration.feishu', value: { webhookUrl: null, secret: null } }],
    ['integration.dingtalk', { name: 'integration.dingtalk', value: { webhookUrl: null, secret: null } }],
  ]);
  const repo = {
    findOneBy: async ({ name }) => rows.get(name) ?? null,
    findOne: async ({ where }) => rows.get(where.name) ?? null,
    create: entity => entity,
    save: async entity => { rows.set(entity.name, structuredClone(entity)); return entity; },
  };
  const database = {
    getRepository: async () => repo,
    transaction: async work => work({ getRepository: () => repo }),
  };
  const redis = {
    evaluate: async () => null,
    delete: async () => {},
  };
  const testCalls = [];
  const configService = new SystemConfigService(database, redis);
  const controller = new SystemConfigController(configService, {
    sendTest: async channel => { testCalls.push(channel); return { channel, ok: true, sentAt: '2026-12-17T06:00:00.000Z' }; },
  });

  // 初始 5 项均返回，Webhook 渠道检测不发外部请求
  const initial = await controller.list();
  assert.deepEqual(initial.map(item => item.service), ['jellyfin', 'qbittorrent', 'deepseek', 'feishu', 'dingtalk']);
  assert.deepEqual(await controller.status(SystemConfigServiceName.Feishu), {
    service: 'feishu', state: 'unconfigured', checkedAt: null,
  });

  // 保存钉钉带 query 参数的 Webhook 与加签密钥
  const savedDing = await controller.save(SystemConfigServiceName.DingTalk, 'application/json', {
    webhookUrl: 'https://oapi.dingtalk.com/robot/send?access_token=abc123',
    secret: 'SEC-secret',
  });
  assert.deepEqual(savedDing, {
    service: 'dingtalk',
    webhookUrl: 'https://oapi.dingtalk.com/robot/send?access_token=abc123',
    hasSecret: true,
    secret: 'SEC-secret',
  });
  assert.deepEqual(await controller.status(SystemConfigServiceName.DingTalk), {
    service: 'dingtalk', state: 'configured', checkedAt: null,
  });

  // 同源修改路径时省略密钥保留原密钥；更换来源主机时要求重新提供或显式清空密钥
  const kept = await controller.save(SystemConfigServiceName.DingTalk, 'application/json', {
    webhookUrl: 'https://oapi.dingtalk.com/robot/send?access_token=xyz999',
  });
  assert.equal(kept.secret, 'SEC-secret');
  await assert.rejects(() => controller.save(SystemConfigServiceName.DingTalk, 'application/json', {
    webhookUrl: 'https://other.example.com/hook?access_token=xyz999',
  }), /协议、主机或端口变更/);

  // 显式清空密钥
  const clearedSecret = await controller.save(SystemConfigServiceName.DingTalk, 'application/json', {
    webhookUrl: 'https://other.example.com/hook?access_token=xyz999',
    clearSecret: true,
  });
  assert.equal(clearedSecret.hasSecret, false);
  assert.equal(clearedSecret.secret, null);

  // 清空 Webhook 地址同步清空密钥并停用渠道
  const disabled = await controller.save(SystemConfigServiceName.DingTalk, 'application/json', { webhookUrl: '' });
  assert.deepEqual(disabled, { service: 'dingtalk', webhookUrl: null, hasSecret: false, secret: null });

  // 非法地址拦截（片段、内嵌凭据）
  await assert.rejects(async () => controller.save(SystemConfigServiceName.Feishu, 'application/json', {
    webhookUrl: 'https://open.feishu.cn/hook#frag',
  }), /Webhook 地址/);
  await assert.rejects(async () => controller.save(SystemConfigServiceName.Feishu, 'application/json', {
    webhookUrl: 'https://user:pass@open.feishu.cn/hook',
  }), /凭据/);

  // 测试接口仅允许飞书和钉钉
  await assert.rejects(async () => controller.testWebhook(SystemConfigServiceName.Jellyfin, 'application/json'), /飞书和钉钉/);
  const tested = await controller.testWebhook(SystemConfigServiceName.Feishu, 'application/json');
  assert.equal(tested.ok, true);
  assert.deepEqual(testCalls, ['feishu']);
});
