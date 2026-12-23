import assert from 'node:assert/strict';
import { setTimeout } from 'node:timers/promises';

const entry = new URL(process.argv[2] ?? 'http://127.0.0.1:3000');
const attempts = Number(process.argv[3] ?? 30);
const origin = entry.origin;
const basePath = entry.pathname.replace(/\/+$/u, '');

async function check() {
  if (basePath) {
    const root = await fetch(new URL('/', origin), { redirect: 'manual', signal: AbortSignal.timeout(3000) });
    assert.ok([301, 302, 307, 308].includes(root.status), `Expected redirect from / to ${basePath}, got ${root.status}`);
    const location = root.headers.get('location') ?? '';
    assert.equal(new URL(location, origin).pathname, basePath);
  }

  const page = await fetch(new URL(basePath || '/', origin), { signal: AbortSignal.timeout(3000) });
  assert.equal(page.status, 200);
  assert.match(await page.text(), /Z Media Workflow/);

  const api = await fetch(new URL(`${basePath}/api/health`, origin), { signal: AbortSignal.timeout(3000) });
  assert.equal(api.status, 200);
  assert.deepEqual(await api.json(), { code: 200, message: '成功', data: { status: 'ok' } });

  const anonymous = await fetch(new URL(`${basePath}/api/auth/me`, origin), { signal: AbortSignal.timeout(3000) });
  assert.equal(anonymous.status, 200);
  assert.deepEqual(await anonymous.json(), { code: 1401, message: '请先登录' });

  const invalid = await fetch(new URL(`${basePath}/api/auth/login`, origin), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: '{}',
    signal: AbortSignal.timeout(3000),
  });
  assert.equal(invalid.status, 200);
  assert.deepEqual(await invalid.json(), { code: 1400, message: '请输入有效的账号和密码' });
}

for (let attempt = 1; ; attempt++) {
  try {
    await check();
    console.log('Frontend and API are reachable.');
    break;
  } catch (error) {
    if (attempt >= attempts) throw error;
    await setTimeout(1000);
  }
}
