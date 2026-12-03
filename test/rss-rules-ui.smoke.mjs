import assert from 'node:assert/strict';
import { access, readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import test from 'node:test';
import { chromium } from 'playwright';

test('RSS rules save ordered feeds and show preview and review outcomes', { timeout: 45000 }, async t => {
  const edge = 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe';
  let executablePath = process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE;
  if (!executablePath && process.platform === 'win32') {
    executablePath = await access(edge).then(() => edge, () => undefined);
  }
  const browser = await chromium.launch({ headless: true, executablePath });
  t.after(() => browser.close());
  const types = { css: 'text/css', js: 'text/javascript' };
  const server = createServer(async (req, res) => {
    const pathname = new URL(req.url, 'http://localhost').pathname;
    const file = /^\/assets\/[\w.-]+$/.test(pathname) ? pathname.slice(1) : 'index.html';
    try {
      const content = await readFile(new URL(`../web/dist/${file}`, import.meta.url));
      res.writeHead(200, { 'Content-Type': types[file.split('.').at(-1)] ?? 'text/html' });
      res.end(content);
    } catch {
      res.writeHead(404).end();
    }
  }).listen(0, '127.0.0.1');
  t.after(() => new Promise(resolve => server.close(resolve)));
  await new Promise(resolve => server.once('listening', resolve));
  const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  const first = 'https://example.com/one', second = 'https://example.com/two';
  const pending = { id: 'review1', ruleName: '示例规则', title: '示例剧 全集', feed: '来源乙', status: 'review', reason: '集号不明确', needsEpisodes: true };
  const pendingAdd = { id: 'add1', intentId: 'add1', ruleName: '示例规则', title: '示例剧.E08', feed: '来源乙', status: 'awaiting_add', reason: '等待按标签确认', tag: 'zmw-rss-test-intent' };
  const retry = { id: 'retry1', ruleName: '示例规则', title: '示例剧.E07', feed: '来源甲', status: 'retry', reason: '未取得文件清单' };
  const item = { id: 'candidate1', ruleName: '示例规则', title: '示例剧.E05', feed: '来源乙', status: 'matched', episodes: ['S01E05'], skippedEpisodes: ['S01E04'], recognition: 'template' };
  let rules = [], runs = [], reviews = [pending, retry, pendingAdd], saved, reviewed, rechecked, runBody, reorderBody;
  let intervalMinutes = 15;
  let pollPackCompletion = false;
  let jobs = 0;
  const pollCalls = new Map();
  await page.route('**/api/**', async route => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    let data;
    if (path === '/api/setup/status') data = { initialized: true };
    if (path === '/api/auth/session') data = { csrfToken: 'mock' };
    if (path === '/api/qbittorrent/rss') data = { 来源甲: { url: first }, 来源乙: { url: second } };
    if (path === '/api/qbittorrent/categories') data = { series: { name: 'series' }, packs: { name: 'packs' } };
    if (path === '/api/download-rules') {
      if (request.method() === 'POST') {
        saved = request.postDataJSON();
        rules = [
          { ...saved, id: 'rule1', enabled: false, priority: 0, fullScan: true },
          { ...saved, id: 'rule2', name: '备用规则', enabled: false, priority: 0, fullScan: true },
        ];
      }
      data = { rules, intervalMinutes, pollPackCompletion, busy: false };
    }
    if (path === '/api/download-rules/rule1' && request.method() === 'PATCH') {
      data = Object.assign(rules.find(rule => rule.id === 'rule1'), request.postDataJSON());
    }
    if (path === '/api/download-rules/reorder') {
      reorderBody = request.postDataJSON();
      const previous = rules.findIndex(rule => rule.id === reorderBody.id);
      const next = previous + (reorderBody.direction === 'up' ? -1 : 1);
      [rules[previous], rules[next]] = [rules[next], rules[previous]];
      data = { ok: true };
    }
    if (path === '/api/download-rules/settings') {
      ({ intervalMinutes, pollPackCompletion = pollPackCompletion } = request.postDataJSON());
      data = { intervalMinutes, pollPackCompletion };
    }
    if (path === '/api/download-rules/history') data = { runs, pending: reviews };
    if (path === '/api/download-rules/run') {
      runBody = request.postDataJSON();
      data = { jobId: String(++jobs) };
    }
    if (path.startsWith('/api/download-rules/runs/')) {
      const id = path.split('/').at(-1);
      const calls = (pollCalls.get(id) ?? 0) + 1;
      pollCalls.set(id, calls);
      if (id === '1') data = calls === 1 ? { status: 'running' } : {
        status: 'complete', result: { id: 'run1', preview: true, items: [item], createdAt: '2026-12-02T08:00:00Z' },
      };
      if (id === '2') {
        reviews = [];
        const result = { id: 'run3', preview: false, items: [{ ...retry, status: 'submitted', reason: '下载已提交', episodes: ['S01E07'] }], createdAt: '2026-12-02T08:00:00Z' };
        runs = [result, ...runs];
        data = { status: 'complete', result };
      }
      if (id === '3') data = { status: 'failed', reason: '后台任务失败原因' };
      if (id === '4') data = { status: 'running' };
    }
    if (path === '/api/download-rules/reviews/review1') {
      reviewed = request.postDataJSON();
      reviews = [retry, pendingAdd];
      data = { id: 'run2', preview: false, items: [{ ...pending, status: 'submitted', reason: '下载已提交', episodes: ['S02E06'], recognition: 'manual' }], createdAt: '2026-12-02T08:00:00Z' };
      runs = [data, ...runs];
    }
    if (path === '/api/download-rules/reviews/add1') {
      rechecked = request.postDataJSON();
      reviews = [retry];
      data = { id: 'run4', preview: false, items: [{ ...pendingAdd, status: 'submitted', episodes: ['S01E08'] }], createdAt: '2026-12-02T08:00:00Z' };
    }
    if (data === undefined) await route.fulfill({ status: 404, json: { error: { message: '未配置的 API' } } });
    else await route.fulfill({ json: { data } });
  });
  await page.goto(`http://127.0.0.1:${server.address().port}/download-rules`);
  const refresh = page.getByRole('button', { name: '刷新', exact: true });
  await refresh.locator('svg').waitFor({ timeout: 4000 });
  const refreshed = page.waitForResponse(response => new URL(response.url()).pathname === '/api/download-rules' && response.request().method() === 'GET');
  await refresh.click();
  assert.equal((await refreshed).ok(), true);
  await page.getByRole('button', { name: '新建规则', exact: true }).click({ timeout: 8000 });
  const dialog = page.getByRole('dialog', { name: '新建下载规则' });
  await dialog.getByLabel('规则名称').fill('示例规则');
  await dialog.getByLabel('包含条件').fill('示例剧\n[');
  await dialog.getByRole('button', { name: '保存规则' }).click();
  await dialog.getByText(/包含条件第 2 行/).waitFor({ timeout: 4000 });
  assert.equal(saved, undefined);
  await dialog.getByLabel('包含条件').fill('示例剧');
  await dialog.getByLabel('分集分类').click();
  await page.getByRole('option', { name: 'series', exact: true }).click();
  await page.getByRole('option', { name: 'packs', exact: true }).waitFor({ state: 'hidden' });
  await dialog.getByLabel('全集分类').click();
  await page.getByRole('option', { name: 'packs', exact: true }).click();
  await dialog.getByRole('checkbox', { name: '来源甲', exact: true }).locator('..').click();
  await dialog.getByRole('checkbox', { name: '来源乙', exact: true }).locator('..').click();
  const sourceRows = dialog.locator('.rule-feed-row');
  const secondRow = sourceRows.filter({ has: page.getByRole('checkbox', { name: '来源乙', exact: true }) });
  await secondRow.getByRole('button', { name: '将来源乙上移' }).click({ timeout: 4000 });
  assert.deepEqual(await sourceRows.locator('.el-checkbox__label').allTextContents(), ['来源乙', '来源甲']);
  await secondRow.getByRole('checkbox').locator('..').click();
  assert.equal(await secondRow.getByRole('button').count(), 0);
  await secondRow.getByRole('checkbox').locator('..').click();
  assert.deepEqual(await sourceRows.locator('.el-checkbox__label').allTextContents(), ['来源甲', '来源乙']);
  await secondRow.getByRole('button', { name: '将来源乙上移' }).click();
  await dialog.getByRole('button', { name: '保存规则' }).click();
  await dialog.waitFor({ state: 'hidden' });
  assert.deepEqual(saved, { name: '示例规则', include: '示例剧', exclude: '', regex: true, category: 'series', packCategory: 'packs', feeds: [second, first] });
  await page.getByRole('button', { name: '将规则备用规则上移' }).click();
  await page.waitForFunction(() => document.querySelector('.rule-order button')?.getAttribute('aria-label') === '将规则备用规则上移');
  assert.deepEqual(reorderBody, { id: 'rule2', direction: 'up' });
  await page.getByRole('button', { name: '将规则备用规则下移' }).click();
  await page.waitForFunction(() => document.querySelector('.rule-order button')?.getAttribute('aria-label') === '将规则示例规则上移');
  assert.deepEqual(reorderBody, { id: 'rule2', direction: 'down' });
  const row = page.getByRole('row').filter({ hasText: '示例规则' }).filter({ has: page.getByRole('button', { name: '编辑', exact: true }) });
  await row.getByRole('button', { name: '预览', exact: true }).click();
  const preview = page.getByRole('dialog', { name: '规则预览结果' });
  await preview.getByText(item.title, { exact: true }).waitFor({ timeout: 4000 });
  await preview.getByText('来源乙', { exact: true }).waitFor();
  await preview.getByText('模板缓存', { exact: true }).waitFor();
  await preview.getByText('S01E05', { exact: true }).waitFor();
  await preview.getByText('S01E04', { exact: true }).waitFor();
  assert.deepEqual(runBody, { preview: true, ruleId: 'rule1', background: true });
  assert.equal(pollCalls.get('1'), 2);
  await preview.getByRole('button', { name: '关闭', exact: true }).last().click();
  await page.getByRole('button', { name: '确认分集', exact: true }).click();
  const review = page.getByRole('dialog', { name: '确认 RSS 作品' });
  await review.getByText('集号不明确').waitFor();
  await review.getByLabel('作品名称').fill('示例剧');
  await review.getByLabel('季号').fill('2');
  await review.getByLabel('分集号').fill('06');
  await review.getByRole('button', { name: '确认并继续' }).click();
  await review.waitFor({ state: 'hidden' });
  assert.deepEqual(reviewed, { name: '示例剧', season: 2, episodes: [6] });
  const result = page.getByRole('dialog', { name: '规则执行结果' });
  await result.getByText('S02E06', { exact: true }).waitFor();
  await result.getByRole('button', { name: '关闭', exact: true }).last().click();
  await page.getByText('待添加确认', { exact: true }).waitFor();
  await page.getByRole('button', { name: '回查任务', exact: true }).click();
  await result.getByText('S01E08', { exact: true }).waitFor();
  assert.deepEqual(rechecked, { action: 'recheck' });
  await result.getByRole('button', { name: '关闭', exact: true }).last().click();
  const switchName = '示例规则启用状态';
  await row.getByRole('switch', { name: switchName, checked: false }).locator('..').click({ timeout: 4000 });
  await row.getByRole('switch', { name: switchName, checked: true }).waitFor({ state: 'attached' });
  await page.getByRole('button', { name: '执行一轮以重试', exact: true }).click();
  await page.getByRole('button', { name: '立即执行', exact: true }).click();
  await result.getByText('S01E07', { exact: true }).waitFor();
  assert.deepEqual(runBody, { preview: false, background: true });
  await result.getByRole('button', { name: '关闭', exact: true }).last().click();
  const history = page.locator('section').filter({ has: page.getByRole('heading', { name: '执行记录', exact: true }) });
  await history.getByRole('button', { name: '详情', exact: true }).first().click();
  await result.getByText('S01E07', { exact: true }).waitFor();
  await result.getByRole('button', { name: '关闭', exact: true }).last().click();
  await page.getByLabel('执行间隔').fill('21');
  await page.getByRole('button', { name: '保存间隔', exact: true }).click();
  await page.getByText('执行间隔已保存', { exact: true }).waitFor();
  assert.equal(intervalMinutes, 21);
  await page.getByRole('switch', { name: '定时补查全集完成状态', checked: false }).locator('..').click();
  await page.getByRole('switch', { name: '定时补查全集完成状态', checked: true }).waitFor({ state: 'attached' });
  assert.equal(pollPackCompletion, true);
  await row.getByRole('button', { name: '预览', exact: true }).click();
  await page.getByText('后台任务失败原因', { exact: true }).waitFor();
  assert.equal(await preview.count(), 0);
  const nextPoll = page.waitForResponse(response => response.url().endsWith('/api/download-rules/runs/4'));
  await row.getByRole('button', { name: '预览', exact: true }).click();
  await nextPoll;
  await page.getByRole('link', { name: '订阅管理', exact: true }).click();
  await page.getByRole('heading', { name: 'RSS 订阅', exact: true }).waitFor();
  await new Promise(resolve => setTimeout(resolve, 1250));
  assert.equal(pollCalls.get('4'), 1);
  assert.deepEqual(errors, []);
});
