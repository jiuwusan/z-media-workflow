const assert = require('node:assert/strict');
const { createServer } = require('node:http');
const { test } = require('node:test');
const { SystemConfigController } = require('../src/controller/system-config.controller.ts');
const { SystemConfigService } = require('../src/service/system-config.service.ts');
const { MessageNotificationService } = require('../src/service/message-notification.service.ts');
const { SystemConfigServiceName } = require('../src/model/system-config.entity.ts');

test('仅配置和投递 z-webhook，已有旧配置不参与路由', async context => {
  const apiKey = 'zwh_' + 'a'.repeat(43);
  const received = [];
  let upstream = 'success';
  const server = createServer(async (request, response) => {
    const bytes = [];
    for await (const chunk of request) bytes.push(chunk);
    received.push({ path: request.url, authorization: request.headers.authorization, body: JSON.parse(Buffer.concat(bytes)) });
    if (request.url !== '/gateway/api/v1/notify') {
      response.setHeader('Content-Type', 'application/json');
      response.end(JSON.stringify({ code: 0 }));
      return;
    }
    if (upstream === 'redirect') {
      response.writeHead(307, { Location: '/redirected' });
      response.end();
      return;
    }
    if (upstream === 'unauthorized') {
      response.end(JSON.stringify({ code: 1401, message: apiKey }));
      return;
    }
    const results = upstream === 'empty' ? [] : [
      { channel: '媒体群', type: 'feishu', ok: true },
      { channel: '备用群', type: 'dingtalk', ok: false, reason: '业务码 310000 ' + apiKey },
    ];
    response.end(JSON.stringify({ code: 200, data: { attempted: results.length, succeeded: results.length ? 1 : 0, results } }));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  context.after(() => new Promise(resolve => server.close(resolve)));
  const origin = 'http://127.0.0.1:' + server.address().port;

  const legacy = { webhookUrl: origin + '/legacy', secret: 'existing-secret' };
  const rows = new Map([['integration.feishu', { name: 'integration.feishu', value: legacy }]]);
  const repository = {
    findOneBy: async ({ name }) => structuredClone(rows.get(name) ?? null),
    findOne: async ({ where }) => structuredClone(rows.get(where.name) ?? null),
    save: async row => rows.set(row.name, structuredClone(row)),
  };
  const manager = {
    getRepository: () => repository,
    query: async (_sql, [name, value]) => {
      if (!rows.has(name)) rows.set(name, { name, value: JSON.parse(value) });
    },
  };
  const configs = new SystemConfigService({
    getRepository: async () => repository,
    transaction: async action => action(manager),
  }, { evaluate: async () => null, delete: async () => {} });
  const notifications = new MessageNotificationService(configs);
  const controller = new SystemConfigController(configs, notifications);
  const target = SystemConfigServiceName.Webhook;
  const baseUrl = origin + '/gateway';
  const save = (body) => controller.save(target, 'application/json', body);
  const sendTest = () => controller.testWebhook('application/json');
  const message = { content: '业务通知', format: 'text' };

  assert.equal((await sendTest()).ok, false);
  assert.deepEqual((await controller.list()).find(row => row.service === target),
    { service: 'webhook', baseUrl: null, hasApiKey: false });
  assert.ok(!(await controller.list()).some(row => row.service === 'feishu' || row.service === 'dingtalk'));
  assert.throws(() => controller.status('feishu'), { status: 404 });
  assert.throws(() => controller.save('dingtalk', 'application/json', {}), { status: 404 });
  assert.equal((await notifications.notify(message)).attempted, 0);
  assert.deepEqual(received, []);

  assert.deepEqual(await save({ baseUrl: baseUrl + '/', apiKey }),
    { service: 'webhook', baseUrl, hasApiKey: true });
  assert.doesNotMatch(JSON.stringify(await controller.list()), new RegExp(apiKey));
  await assert.rejects(async () => save({ baseUrl: 'http://localhost:' + server.address().port }), /重新填写 API Key/);
  const tested = await sendTest();
  assert.deepEqual(tested.results.map(item => item.channel), ['媒体群', '备用群']);
  assert.equal(tested.ok, false);
  assert.match(tested.results[1].reason, /310000/);
  assert.doesNotMatch(JSON.stringify(tested), new RegExp(apiKey));
  const request = received.pop();
  assert.equal(request.path, '/gateway/api/v1/notify');
  assert.equal(request.authorization, 'Bearer ' + apiKey);
  assert.deepEqual(Object.keys(request.body).sort(), ['content', 'format', 'title']);

  await save({ baseUrl });
  assert.equal((await notifications.notify(message)).attempted, 2);
  assert.deepEqual(received.map(item => item.path), ['/gateway/api/v1/notify']);
  received.length = 0;

  upstream = 'redirect';
  assert.equal((await notifications.notify(message)).attempted, 0);
  assert.deepEqual(received.map(item => item.path), ['/gateway/api/v1/notify']);
  upstream = 'unauthorized';
  assert.match((await sendTest()).reason, /Key 无效/);
  upstream = 'empty';
  assert.match((await sendTest()).reason, /没有可用/);
  received.length = 0;

  await save({ baseUrl: '' });
  assert.equal((await notifications.notify(message)).attempted, 0);
  assert.deepEqual(received, []);
  assert.deepEqual(rows.get('integration.feishu').value, legacy);
  assert.equal(rows.get('integration.webhook').value.apiKey, null);
});
