<script setup>
import { computed, onMounted, onUnmounted, ref } from 'vue';
import { ElMessage, ElMessageBox } from 'element-plus';
import { Refresh } from '@element-plus/icons-vue';
import { api } from '../api/index.js';
import { flattenRssFeeds } from '../utils/rss.js';

const root = '/download-rules';
const rules = ref([]);
const feeds = ref([]);
const categories = ref({});
const runs = ref([]);
const pending = ref([]);
const intervalMinutes = ref(15);
const savedInterval = ref(15);
const pollPackCompletion = ref(false);
const busy = ref(false);
const loading = ref(false);
const ready = ref(false);
const action = ref('');
const loadErrors = ref([]);
const editorOpen = ref(false);
const editId = ref('');
const ruleForm = ref({ feeds: [] });
const formErrors = ref({});
const detailOpen = ref(false);
const detail = ref(null);
const reviewOpen = ref(false);
const reviewItem = ref(null);
const reviewForm = ref({});
const reviewError = ref('');
const feedMap = computed(() => new Map(feeds.value.map(feed => [feed.url, feed.path])));
const categoryNames = computed(() => Object.keys(categories.value));
const selectedFeeds = computed(() => ruleForm.value.feeds);
const feedRows = computed(() => {
  const selected = new Set(selectedFeeds.value);
  return [
    ...selectedFeeds.value.map((url, index) => ({ url, index })),
    ...feeds.value.filter(feed => !selected.has(feed.url)).map(({ url }) => ({ url, index: null })),
  ];
});
const canRun = computed(() => ready.value && !loading.value && !busy.value && !action.value);
const queued = computed(() => pending.value.some(item => item.status === 'retry'));
const statusNames = {
  matched: '计划下载', submitted: '已接受下载', completed: '已完成', skipped: '已跳过',
  retry: '待重试', review: '待确认', error: '失败',
  awaiting_add: '待添加确认', awaiting_files: '待文件清单', awaiting_selection: '待选集校验',
};
const statusTypes = { matched: 'primary', submitted: 'success', completed: 'success', skipped: 'info', retry: 'warning', review: 'warning', error: 'danger', awaiting_add: 'warning', awaiting_files: 'warning', awaiting_selection: 'warning' };
const recognitionNames = { article: '文章缓存', template: '模板缓存', ai: 'AI 识别', manual: '人工确认' };

let readRequest;
const pageRequests = new AbortController();
onUnmounted(() => {
  readRequest?.abort();
  pageRequests.abort();
});

function feedName(url) {
  return feedMap.value.get(url) || '已不可用的订阅源';
}

function resultFeed(feed) {
  return feedMap.value.get(feed) ?? feed ?? '—';
}

async function load() {
  readRequest?.abort();
  const request = new AbortController();
  readRequest = request;
  loading.value = true;
  const sources = [
    [root, '规则', data => {
      rules.value = data.rules ?? [];
      if (intervalMinutes.value === savedInterval.value) intervalMinutes.value = data.intervalMinutes;
      savedInterval.value = data.intervalMinutes;
      pollPackCompletion.value = data.pollPackCompletion === true;
      busy.value = Boolean(data.busy);
      ready.value = true;
    }],
    [root + '/history', '执行记录', data => {
      runs.value = data.runs ?? [];
      pending.value = data.pending ?? [];
    }],
    ['/qbittorrent/rss', 'RSS 订阅', data => {
      feeds.value = [...new Map(flattenRssFeeds(data).map(feed => [feed.url, feed])).values()];
    }],
    ['/qbittorrent/categories', '下载分类', data => { categories.value = data ?? {}; }],
  ];
  const responses = await Promise.allSettled(sources.map(([path]) => api(path, { quiet: true, signal: request.signal })));
  if (request.signal.aborted) return;
  const errors = [];
  responses.forEach((result, index) => {
    const [, label, apply] = sources[index];
    if (result.status === 'fulfilled') apply(result.value);
    else errors.push(`${label}读取失败：${result.reason.message}`);
  });
  loadErrors.value = errors;
  loading.value = false;
}

function openRule(row) {
  editId.value = row?.id ?? '';
  ruleForm.value = {
    name: row?.name ?? '',
    include: row?.include ?? '',
    exclude: row?.exclude ?? '',
    regex: row?.regex ?? true,
    category: row?.category ?? '',
    packCategory: row?.packCategory ?? '',
    feeds: [...(row?.feeds ?? [])],
  };
  formErrors.value = {};
  editorOpen.value = true;
}

function validateRule(form) {
  const errors = {};
  if (!form.name.trim()) errors.name = '请输入规则名称';
  if (!form.category || !categoryNames.value.includes(form.category)) errors.category = '请选择有效的分集分类';
  if (!form.packCategory || !categoryNames.value.includes(form.packCategory)) errors.packCategory = '请选择有效的全集分类';
  else if (form.packCategory === form.category) errors.packCategory = '全集和分集必须使用不同分类';
  if (!form.feeds.length) errors.feeds = '请至少选择一个订阅源';
  if (form.feeds.length > 100) errors.feeds = '最多选择 100 个订阅源';
  if (form.regex) {
    for (const [field, label] of [['include', '包含条件'], ['exclude', '排除条件']]) {
      const lines = form[field].split(/\r?\n/);
      for (const [index, line] of lines.entries()) {
        if (!line.trim()) continue;
        try {
          new RegExp(line.trim(), 'iu');
        } catch {
          errors[field] = `${label}第 ${index + 1} 行的正则表达式无效`;
          break;
        }
      }
    }
  }
  return errors;
}

function moveFeed(index, offset) {
  const next = index + offset;
  if (next < 0 || next >= selectedFeeds.value.length) return;
  const [url] = selectedFeeds.value.splice(index, 1);
  selectedFeeds.value.splice(next, 0, url);
}

async function mutate(key, path, options, onSuccess) {
  if (action.value) return;
  action.value = key;
  try {
    const result = await api(path, { ...options, quiet: true, signal: pageRequests.signal });
    pageRequests.signal.throwIfAborted();
    await onSuccess(result);
    pageRequests.signal.throwIfAborted();
    await load();
  } catch (error) {
    if (!pageRequests.signal.aborted) ElMessage.error(error.message);
  } finally {
    action.value = '';
  }
}

async function saveRule() {
  const form = ruleForm.value;
  formErrors.value = validateRule(form);
  if (Object.keys(formErrors.value).length) return;
  const path = editId.value ? `${root}/${encodeURIComponent(editId.value)}` : root;
  await mutate('save', path, {
    method: editId.value ? 'PUT' : 'POST',
    body: { ...form, name: form.name.trim() },
  }, () => {
    editorOpen.value = false;
    ElMessage.success('下载规则已保存');
  });
}

async function confirmAction(message, title, confirmButtonText) {
  try {
    await ElMessageBox.confirm(message, title, { type: 'warning', confirmButtonText, cancelButtonText: '取消' });
    return true;
  } catch {
    return false;
  }
}

async function removeRule(row) {
  if (!await confirmAction(`删除下载规则“${row.name}”？已安排的下载会继续执行。`, '删除规则', '删除')) return;
  await mutate('delete', `${root}/${encodeURIComponent(row.id)}`, { method: 'DELETE' }, () => {
    ElMessage.success('下载规则已删除');
  });
}

async function toggleRule(row, enabled) {
  await mutate(`toggle:${row.id}`, `${root}/${encodeURIComponent(row.id)}`, {
    method: 'PATCH', body: { enabled },
  }, () => ElMessage.success(enabled ? '规则已启用' : '规则已停用'));
}

async function moveRule(row, direction) {
  await mutate('reorder', `${root}/reorder`, { method: 'POST', body: { id: row.id, direction } }, () => {
    ElMessage.success('规则优先级已调整');
  });
}

async function saveSettings() {
  const value = intervalMinutes.value;
  if (!ready.value || loading.value || value === savedInterval.value) return;
  if (!Number.isInteger(value) || value < 1 || value > 1440) {
    ElMessage.error('执行间隔须为 1–1440 分钟');
    return;
  }
  await mutate('settings', root + '/settings', { method: 'PUT', body: { intervalMinutes: value } }, () => {
    savedInterval.value = value;
    ElMessage.success('执行间隔已保存');
  });
}

async function togglePackPolling(value) {
  await mutate('pack-polling', root + '/settings', {
    method: 'PUT', body: { intervalMinutes: savedInterval.value, pollPackCompletion: value },
  }, result => { pollPackCompletion.value = result.pollPackCompletion; });
}

function viewRun(run) {
  detail.value = run;
  detailOpen.value = true;
}

function waitForNextPoll(signal) {
  return new Promise((resolve, reject) => {
    signal.throwIfAborted();
    const timeout = setTimeout(() => {
      signal.removeEventListener('abort', abort);
      resolve();
    }, 1000);
    function abort() {
      clearTimeout(timeout);
      reject(signal.reason);
    }
    signal.addEventListener('abort', abort, { once: true });
  });
}

async function waitForRun({ jobId }) {
  if (!jobId) throw new Error('未收到下载规则任务 ID');
  const signal = pageRequests.signal;
  const path = `${root}/runs/${encodeURIComponent(jobId)}`;
  while (true) {
    const job = await api(path, { quiet: true, signal });
    signal.throwIfAborted();
    if (job.status === 'complete' && job.result) return job.result;
    if (job.status !== 'running') {
      const reason = typeof job.reason === 'string' ? job.reason.trim() : '';
      throw new Error(reason || '无法获取下载规则执行结果');
    }
    await waitForNextPoll(signal);
  }
}

async function runRules(preview, row) {
  if (!canRun.value) return;
  if (!preview && !await confirmAction(
    row ? `立即执行“${row.name}”？符合条件的剧集将提交到 qBittorrent。` : '立即执行全部启用的规则？符合条件的剧集将提交到 qBittorrent。',
    '执行下载规则',
    '立即执行',
  )) return;
  if (!canRun.value || pageRequests.signal.aborted) return;
  await mutate(preview ? 'preview' : 'run', root + '/run', {
    method: 'POST',
    body: { preview, background: true, ...(row ? { ruleId: row.id } : {}) },
  }, async job => viewRun(await waitForRun(job)));
}

function openReview(item) {
  reviewItem.value = item;
  reviewForm.value = { name: item.workName ?? '', year: undefined, season: item.season ?? undefined, episodes: '' };
  reviewError.value = '';
  reviewOpen.value = true;
}

async function confirmReview() {
  const item = reviewItem.value;
  const { name, year, season, episodes: text } = reviewForm.value;
  const trimmedName = name.trim();
  const hasYear = year != null;
  if (!trimmedName || !Number.isInteger(season) || season < 0 || season > 999 || (hasYear && (!Number.isInteger(year) || year < 1800 || year > 2200))) {
    reviewError.value = '请输入作品名称、0–999 的整数季号及 1800–2200 的年份（如填写）';
    return;
  }
  const episodeText = text.trim();
  const episodes = episodeText ? episodeText.split(/[,，\s]+/u).map(Number) : [];
  if (item.needsEpisodes && (!episodes.length || episodes.length > 201 || episodes.some(number => !Number.isInteger(number) || number < 1 || number > 9999))) {
    reviewError.value = '请输入分集号，用逗号或空格分隔';
    return;
  }
  reviewError.value = '';
  await mutate('review', `${root}/reviews/${encodeURIComponent(item.id)}`, {
    method: 'POST',
    body: { name: trimmedName, season, ...(hasYear ? { year } : {}), ...(item.needsEpisodes ? { episodes } : {}) },
  }, result => {
    reviewOpen.value = false;
    viewRun(result);
  });
}

async function reconcileItem(item, operation) {
  if (operation === 'release-removed' && !await confirmAction('确认已从 qBittorrent 移除该任务？结束对账后，其他候选可以补齐这些分集。', '结束对账', '核对并结束')) return;
  await mutate(operation, `${root}/reviews/${encodeURIComponent(item.intentId ?? item.id)}`, {
    method: 'POST', body: { action: operation },
  }, viewRun);
}

function formatDate(value) {
  if (!value) return '—';
  return new Date(value).toLocaleString('zh-CN', { hour12: false });
}

function runSummary(run) {
  const totals = new Map();
  for (const item of run.items ?? []) totals.set(item.status, (totals.get(item.status) ?? 0) + 1);
  return [...totals].map(([status, count]) => `${count} 条${statusNames[status] ?? status}`).join(' · ') || '无候选';
}

onMounted(load);
</script>

<template>
  <el-alert v-for="message in loadErrors" :key="message" :title="message" type="error" show-icon :closable="false" class="notice" />
  <section class="panel" v-loading="loading">
    <div class="panel-header">
      <div>
        <h2>电视剧下载规则</h2>
        <p class="muted">规则按列表从上到下匹配。</p>
      </div>
      <div class="button-group">
        <el-button :icon="Refresh" :disabled="loading || Boolean(action)" @click="load">刷新</el-button>
        <el-button type="primary" :disabled="!ready || loading || Boolean(action)" @click="openRule()">新建规则</el-button>
      </div>
    </div>
    <div class="panel-body execution-controls">
      <el-form inline class="interval-form" @submit.prevent="saveSettings">
        <el-form-item label="执行间隔">
          <el-input-number v-model="intervalMinutes" :min="1" :max="1440" :precision="0" controls-position="right" />
          <span class="muted interval-unit">分钟</span>
        </el-form-item>
        <el-form-item>
          <el-button native-type="submit" :loading="action === 'settings'" :disabled="!ready || loading || Boolean(action) || intervalMinutes === savedInterval">保存间隔</el-button>
        </el-form-item>
        <el-form-item label="定时补查全集完成状态">
          <el-switch :model-value="pollPackCompletion" aria-label="定时补查全集完成状态" :disabled="!ready || loading || Boolean(action)" @change="togglePackPolling" />
        </el-form-item>
      </el-form>
      <div class="button-group">
        <el-tag v-if="busy || action === 'run' || action === 'preview'" type="warning" role="status" round>引擎正在运行</el-tag>
        <el-button :disabled="!canRun || !rules.some(rule => rule.enabled)" :loading="action === 'preview'" @click="runRules(true)">预览全部</el-button>
        <el-button type="primary" plain :disabled="!canRun || !rules.some(rule => rule.enabled)" :loading="action === 'run'" @click="runRules(false)">执行全部</el-button>
      </div>
    </div>
    <div class="table-wrap">
      <el-table :data="rules" row-key="id" empty-text="暂无下载规则">
        <el-table-column prop="name" label="规则名称" min-width="148">
          <template #default="{ row }">
            <strong>{{ row.name }}</strong>
            <span v-if="row.fullScan" class="rule-note muted">等待全量扫描</span>
          </template>
        </el-table-column>
        <el-table-column label="优先级" width="168">
          <template #default="{ row, $index }">
            <div class="button-group rule-order">
              <span class="rule-rank">{{ $index + 1 }}</span>
              <el-button size="small" :aria-label="`将规则${row.name}上移`" :disabled="loading || Boolean(action) || $index === 0" @click="moveRule(row, 'up')">上移</el-button>
              <el-button size="small" :aria-label="`将规则${row.name}下移`" :disabled="loading || Boolean(action) || $index === rules.length - 1" @click="moveRule(row, 'down')">下移</el-button>
            </div>
          </template>
        </el-table-column>
        <el-table-column label="状态" width="86">
          <template #default="{ row }">
            <el-switch
              :model-value="row.enabled"
              :aria-label="`${row.name}启用状态`"
              :disabled="loading || Boolean(action)"
              :loading="action === `toggle:${row.id}`"
              :width="52"
              inline-prompt
              active-text="启用"
              inactive-text="停用"
              @change="toggleRule(row, $event)"
            />
          </template>
        </el-table-column>
        <el-table-column label="匹配条件" min-width="185">
          <template #default="{ row }">
            <span>{{ row.regex ? '正则表达式' : '关键词' }}</span>
            <span v-if="row.include" class="rule-note muted rule-condition">包含 · {{ row.include }}</span>
            <span v-if="row.exclude" class="rule-note muted rule-condition">排除 · {{ row.exclude }}</span>
            <span v-if="!row.include?.length && !row.exclude?.length" class="rule-note muted">匹配所选源的全部标题</span>
          </template>
        </el-table-column>
        <el-table-column label="指定分类" min-width="122">
          <template #default="{ row }">
            <span>{{ row.category }}</span>
            <span v-if="row.category && !categoryNames.includes(row.category)" class="rule-note warning">分类不可用</span>
            <span class="rule-note" :class="categoryNames.includes(row.packCategory) ? 'muted' : 'warning'">全集 · {{ row.packCategory || '未配置' }}</span>
          </template>
        </el-table-column>
        <el-table-column label="订阅源优先顺序" min-width="175">
          <template #default="{ row }">
            <ol class="source-summary">
              <li v-for="url in row.feeds" :key="url" :title="feedMap.has(url) ? undefined : url" :class="{ warning: !feedMap.has(url) }">{{ feedName(url) }}</li>
            </ol>
          </template>
        </el-table-column>
        <el-table-column label="操作" min-width="200">
          <template #default="{ row }">
            <div class="button-group row-actions">
              <el-button link type="primary" :disabled="loading || Boolean(action)" @click="openRule(row)">编辑</el-button>
              <el-button link type="primary" :disabled="!canRun" @click="runRules(true, row)">预览</el-button>
              <el-button link type="primary" :disabled="!canRun || !row.enabled" @click="runRules(false, row)">执行</el-button>
              <el-button link type="danger" :disabled="loading || Boolean(action)" @click="removeRule(row)">删除</el-button>
            </div>
          </template>
        </el-table-column>
      </el-table>
    </div>
  </section>

  <section class="panel">
    <div class="panel-header">
      <div>
        <h2>待确认与重试</h2>
        <p v-if="queued" class="muted">待重试的候选会在下一轮执行时重新处理。</p>
      </div>
      <el-button v-if="queued" :disabled="!canRun || !rules.some(rule => rule.enabled)" @click="runRules(false)">执行一轮以重试</el-button>
    </div>
    <div class="table-wrap">
      <el-table :data="pending" row-key="id" empty-text="没有待确认或待重试的候选">
        <el-table-column prop="title" label="文章标题" min-width="215" />
        <el-table-column prop="ruleName" label="规则" min-width="114" />
        <el-table-column label="订阅源" min-width="125">
          <template #default="{ row }">{{ resultFeed(row.feed) }}</template>
        </el-table-column>
        <el-table-column label="状态" width="120">
          <template #default="{ row }"><el-tag :type="statusTypes[row.status]" round>{{ statusNames[row.status] ?? row.status }}</el-tag></template>
        </el-table-column>
        <el-table-column prop="reason" label="原因" min-width="180" />
        <el-table-column label="qBittorrent 任务" min-width="150">
          <template #default="{ row }"><span :title="row.hash ?? row.tag">{{ row.hash ?? row.tag ?? '—' }}</span></template>
        </el-table-column>
        <el-table-column label="操作" width="156">
          <template #default="{ row }">
            <el-button v-if="row.intentId" link type="primary" :disabled="!canRun" @click="reconcileItem(row, 'recheck')">回查任务</el-button>
            <el-button v-if="row.sourceBlocked" link type="primary" :disabled="!canRun" @click="reconcileItem(row, 'resume-source')">解除暂停</el-button>
            <el-button v-if="row.canRelease && !row.sourceBlocked" link :disabled="!canRun" @click="reconcileItem(row, 'release-removed')">结束对账</el-button>
            <el-button v-if="!row.intentId && !row.sourceBlocked && row.status === 'review'" link type="primary" :disabled="!canRun" @click="openReview(row)">{{ row.needsEpisodes ? '确认分集' : '确认作品' }}</el-button>
          </template>
        </el-table-column>
      </el-table>
    </div>
  </section>

  <section class="panel">
    <div class="panel-header"><h2>执行记录</h2></div>
    <div class="table-wrap">
      <el-table :data="runs" row-key="id" empty-text="暂无执行记录">
        <el-table-column label="时间" min-width="174">
          <template #default="{ row }">{{ formatDate(row.createdAt) }}</template>
        </el-table-column>
        <el-table-column label="类型" min-width="105">
          <template #default="{ row }">{{ row.preview ? '预览' : '正式执行' }}</template>
        </el-table-column>
        <el-table-column label="处理结果" min-width="170">
          <template #default="{ row }">{{ runSummary(row) }}</template>
        </el-table-column>
        <el-table-column label="操作" width="100">
          <template #default="{ row }"><el-button link type="primary" @click="viewRun(row)">详情</el-button></template>
        </el-table-column>
      </el-table>
    </div>
  </section>

  <el-dialog v-model="editorOpen" :title="editId ? '编辑下载规则' : '新建下载规则'" width="min(690px, 94vw)" :close-on-click-modal="false" :show-close="action !== 'save'" :close-on-press-escape="action !== 'save'">
    <el-form label-position="top" @submit.prevent="saveRule">
      <el-form-item label="规则名称" :error="formErrors.name"><el-input v-model="ruleForm.name" maxlength="200" /></el-form-item>
      <el-form-item><el-checkbox v-model="ruleForm.regex">使用正则表达式</el-checkbox></el-form-item>
      <el-form-item label="包含条件" :error="formErrors.include">
        <el-input v-model="ruleForm.include" type="textarea" :autosize="{ minRows: 2, maxRows: 8 }" maxlength="4000" placeholder="每行一项，留空时不限制包含条件" />
      </el-form-item>
      <el-form-item label="排除条件" :error="formErrors.exclude">
        <el-input v-model="ruleForm.exclude" type="textarea" :autosize="{ minRows: 2, maxRows: 8 }" maxlength="4000" placeholder="每行一项，命中任一项即跳过" />
      </el-form-item>
      <el-form-item v-for="[field, label] in [['category', '分集分类'], ['packCategory', '全集分类']]" :key="field" :label="label" :error="formErrors[field]">
        <el-select v-model="ruleForm[field]" filterable placeholder="请选择 qBittorrent 分类">
          <el-option v-if="ruleForm[field] && !categoryNames.includes(ruleForm[field])" :label="`${ruleForm[field]}（不可用）`" :value="ruleForm[field]" disabled />
          <el-option v-for="category in categoryNames" :key="category" :label="category" :value="category" />
        </el-select>
      </el-form-item>
      <el-form-item label="对以下订阅源应用规则" :error="formErrors.feeds">
        <template v-if="feedRows.length">
          <p class="muted feed-order-hint">已勾选的订阅源按从上到下的顺序优先。</p>
          <el-checkbox-group v-model="ruleForm.feeds" class="rule-feed-list" aria-label="对以下订阅源应用规则">
            <div v-for="{ url, index } in feedRows" :key="url" class="rule-feed-row">
              <span class="feed-rank" :aria-label="index === null ? undefined : `优先顺位 ${index + 1}`">{{ index === null ? '' : index + 1 }}</span>
              <el-checkbox :value="url">
                {{ feedName(url) }}<small v-if="!feedMap.has(url)" class="path">{{ url }}</small>
              </el-checkbox>
              <div v-if="index !== null" class="button-group">
                <el-button size="small" :aria-label="`将${feedName(url)}上移`" :disabled="index === 0" @click="moveFeed(index, -1)">上移</el-button>
                <el-button size="small" :aria-label="`将${feedName(url)}下移`" :disabled="index === selectedFeeds.length - 1" @click="moveFeed(index, 1)">下移</el-button>
              </div>
            </div>
          </el-checkbox-group>
        </template>
        <span v-if="!feeds.length" class="muted">暂无可用订阅源，请前往订阅管理添加。</span>
      </el-form-item>
      <p class="muted">保存后安排一次全量扫描。规则停用时，扫描会等到下次启用。</p>
      <div class="button-group button-group-end">
        <el-button :disabled="Boolean(action)" @click="editorOpen = false">取消</el-button>
        <el-button type="primary" native-type="submit" :loading="action === 'save'" :disabled="Boolean(action)">保存规则</el-button>
      </div>
    </el-form>
  </el-dialog>

  <el-dialog v-model="detailOpen" :title="detail?.preview ? '规则预览结果' : '规则执行结果'" width="min(1080px, 94vw)">
    <p class="muted" v-if="detail?.preview">预览只展示候选和选集结果。</p>
    <el-table :data="detail?.items ?? []" empty-text="本轮没有候选" row-key="id">
      <el-table-column prop="title" label="文章标题" min-width="186" />
      <el-table-column prop="ruleName" label="命中规则" min-width="110" />
      <el-table-column label="订阅源" min-width="124"><template #default="{ row }">{{ resultFeed(row.feed) }}</template></el-table-column>
      <el-table-column label="状态" width="98">
        <template #default="{ row }"><el-tag :type="statusTypes[row.status]" round>{{ statusNames[row.status] ?? row.status }}</el-tag></template>
      </el-table-column>
      <el-table-column label="选中分集" min-width="110"><template #default="{ row }">{{ row.episodes?.join('、') || '—' }}</template></el-table-column>
      <el-table-column label="跳过分集" min-width="110"><template #default="{ row }">{{ row.skippedEpisodes?.join('、') || '—' }}</template></el-table-column>
      <el-table-column label="识别方式" min-width="108"><template #default="{ row }">{{ recognitionNames[row.recognition] ?? '—' }}</template></el-table-column>
      <el-table-column label="原因" prop="reason" min-width="168" />
    </el-table>
    <template #footer><el-button @click="detailOpen = false">关闭</el-button></template>
  </el-dialog>

  <el-dialog v-model="reviewOpen" title="确认 RSS 作品" width="min(560px, 94vw)" :close-on-click-modal="false" :show-close="action !== 'review'" :close-on-press-escape="action !== 'review'">
    <p class="review-title"><strong>{{ reviewItem?.title }}</strong></p>
    <p class="muted">{{ resultFeed(reviewItem?.feed) }} · {{ reviewItem?.ruleName }}</p>
    <el-alert v-if="reviewItem?.reason" :title="reviewItem.reason" type="warning" :closable="false" show-icon class="notice" />
    <el-form label-position="top" @submit.prevent="confirmReview">
      <el-form-item label="作品名称"><el-input v-model="reviewForm.name" maxlength="200" /></el-form-item>
      <div class="rule-form-row">
        <el-form-item label="年份（选填）"><el-input-number v-model="reviewForm.year" :min="1800" :max="2200" :precision="0" /></el-form-item>
        <el-form-item label="季号"><el-input-number v-model="reviewForm.season" :min="0" :max="999" :precision="0" /></el-form-item>
      </div>
      <el-form-item v-if="reviewItem?.needsEpisodes" label="分集号"><el-input v-model="reviewForm.episodes" placeholder="例如 03, 04, 05" maxlength="1200" /></el-form-item>
      <p v-if="reviewError" class="error" role="alert">{{ reviewError }}</p>
      <p class="muted">确认后会重新检查已安排的分集，并提交仍缺失的剧集。</p>
      <div class="button-group button-group-end">
        <el-button :disabled="Boolean(action)" @click="reviewOpen = false">取消</el-button>
        <el-button type="primary" native-type="submit" :loading="action === 'review'" :disabled="Boolean(action)">确认并继续</el-button>
      </div>
    </el-form>
  </el-dialog>
</template>

<style scoped>
.execution-controls { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 12px; }
.interval-form { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; }
.interval-form :deep(.el-form-item) { margin: 0; }
.interval-form :deep(.el-input-number) { width: 115px; }
.interval-unit { margin-inline-start: 8px; }
.rule-note { display: block; margin-block-start: 3px; }
.rule-condition { white-space: pre-line; overflow-wrap: anywhere; line-height: 1.6; }
.warning { color: var(--el-color-warning-dark-2); }
.source-summary { margin: 0; padding-inline-start: 20px; overflow-wrap: anywhere; }
.row-actions { gap: 10px; }
.rule-order { flex-wrap: nowrap; gap: 6px; }
.rule-rank { min-width: 2ch; text-align: center; font-variant-numeric: tabular-nums; }
.rule-form-row { display: flex; align-items: flex-start; flex-wrap: wrap; gap: 8px 24px; }
.feed-order-hint { margin: 0 0 6px; line-height: 1.5; }
.rule-feed-list { width: 100%; border: 1px solid var(--el-border-color); border-radius: var(--el-border-radius-base); }
.rule-feed-row { display: grid; grid-template-columns: 3ch minmax(0, 1fr) auto; align-items: center; gap: 8px; padding: 6px 10px; }
.rule-feed-row + .rule-feed-row { border-top: 1px solid var(--el-border-color); }
.feed-rank { color: var(--el-text-color-secondary); text-align: center; font-variant-numeric: tabular-nums; }
.rule-feed-list :deep(.el-checkbox) { margin-inline-end: 0; white-space: normal; height: auto; min-height: 28px; overflow-wrap: anywhere; }
.rule-feed-row .path { display: block; }
.rule-feed-row .button-group { flex-wrap: nowrap; }
.review-title { overflow-wrap: anywhere; }
</style>
