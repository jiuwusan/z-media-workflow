'use client';

import { ClockCircleOutlined, HistoryOutlined, PlayCircleOutlined, ReloadOutlined, SettingOutlined } from '@ant-design/icons';
import { Alert, Button, Drawer, Empty, Form, Input, Modal, Pagination, Select, Skeleton, Space, Spin, Switch, Tag } from 'antd';
import Link from 'next/link';
import { useCallback, useEffect, useRef, useState } from 'react';
import {
  cronPresets,
  describeCron,
  failureText,
  formatDuration,
  formatTaskTime,
  scheduledTasksRequest,
} from './scheduled-tasks-api';
import type {
  CronPreviewResult,
  ScheduledTaskItem,
  ScheduledTaskOverview,
  ScheduledTaskRunItem,
  ScheduledTaskRunStatus,
  TriggerRunResult,
} from './scheduled-tasks-api';
import styles from './scheduled-tasks.module.css';

type StatusFilter = 'all' | ScheduledTaskRunStatus;

const runStatusMeta: Record<ScheduledTaskRunStatus, { label: string; color: string }> = {
  running: { label: '运行中', color: 'processing' },
  succeeded: { label: '成功', color: 'success' },
  skipped: { label: '跳过', color: 'warning' },
  failed: { label: '失败', color: 'error' },
};

const runStatusOptions: Array<{ value: StatusFilter; label: string }> = [
  { value: 'all', label: '全部状态' },
  { value: 'succeeded', label: '成功' },
  { value: 'skipped', label: '跳过' },
  { value: 'failed', label: '失败' },
  { value: 'running', label: '运行中' },
];

const triggerLabels = {
  scheduled: '定时',
  manual: '手动',
} as const;

/** 渲染定时任务总览、启停开关、手动触发、Cron 配置弹窗与执行记录抽屉。 */
export default function ScheduledTasksPage() {
  const [overview, setOverview] = useState<ScheduledTaskOverview>();
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [autoRefresh, setAutoRefresh] = useState(true);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [togglingKey, setTogglingKey] = useState('');
  const [runningKey, setRunningKey] = useState('');
  const [editingTask, setEditingTask] = useState<ScheduledTaskItem>();
  const [historyTask, setHistoryTask] = useState<ScheduledTaskItem>();
  const requestSeq = useRef(0);
  const inFlight = useRef(false);

  /** 拉取定时任务列表；静默轮询不闪烁加载骨架并避免并发重叠请求。 */
  const loadTasks = useCallback(async (options?: { silent?: boolean }) => {
    if (options?.silent && inFlight.current) return;
    const seq = ++requestSeq.current;
    inFlight.current = true;
    if (!options?.silent) setRefreshing(true);
    try {
      const data = await scheduledTasksRequest<ScheduledTaskOverview>('');
      if (data && seq === requestSeq.current) {
        setOverview(data);
        setError('');
      }
    } catch (err) {
      if (seq === requestSeq.current) setError(failureText(err));
    } finally {
      if (seq === requestSeq.current) {
        inFlight.current = false;
        setLoading(false);
        setRefreshing(false);
      }
    }
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    const seq = ++requestSeq.current;
    inFlight.current = true;
    scheduledTasksRequest<ScheduledTaskOverview>('', { signal: controller.signal })
      .then(data => {
        if (data && !controller.signal.aborted && seq === requestSeq.current) {
          setOverview(data);
          setError('');
        }
      })
      .catch(err => {
        if (!controller.signal.aborted && seq === requestSeq.current) setError(failureText(err));
      })
      .finally(() => {
        if (!controller.signal.aborted && seq === requestSeq.current) {
          inFlight.current = false;
          setLoading(false);
        }
      });
    return () => {
      controller.abort();
      inFlight.current = false;
    };
  }, []);

  const hasRunning = (overview?.summary.running ?? 0) > 0;

  useEffect(() => {
    if (!autoRefresh) return;
    const delayMs = hasRunning ? 3_000 : 15_000;
    const timer = window.setInterval(() => {
      if (document.visibilityState === 'visible') void loadTasks({ silent: true });
    }, delayMs);
    const onVisibilityChange = () => {
      if (document.visibilityState === 'visible') void loadTasks({ silent: true });
    };
    document.addEventListener('visibilitychange', onVisibilityChange);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', onVisibilityChange);
    };
  }, [autoRefresh, hasRunning, loadTasks]);

  /** 行内开关快速启停，保留当前 Cron 表达式并即时重排。 */
  async function toggleTask(task: ScheduledTaskItem, enabled: boolean) {
    setTogglingKey(task.taskKey);
    setError('');
    setNotice('');
    try {
      const updated = await scheduledTasksRequest<ScheduledTaskItem>(encodeURIComponent(task.taskKey), {
        method: 'PUT',
        body: { enabled, cron: task.cron },
      });
      if (updated) {
        setNotice(`${task.name}已${updated.enabled ? '启用' : '关闭'}`);
        await loadTasks({ silent: true });
      }
    } catch (err) {
      setError(failureText(err));
    } finally {
      setTogglingKey('');
    }
  }

  /** 手动立即执行一次指定任务，允许在关闭状态下按需触发。 */
  async function triggerTask(task: ScheduledTaskItem) {
    setRunningKey(task.taskKey);
    setError('');
    setNotice('');
    try {
      const result = await scheduledTasksRequest<TriggerRunResult>(encodeURIComponent(task.taskKey) + '/run', {
        method: 'POST',
        body: {},
      });
      if (result) {
        setNotice(`已触发「${task.name}」立即执行`);
        await loadTasks({ silent: true });
      }
    } catch (err) {
      setError(failureText(err));
    } finally {
      setRunningKey('');
    }
  }

  const tasks = overview?.tasks ?? [];
  const summary = overview?.summary;

  return (
    <main className={'workspace ' + styles.page}>
      <header className={styles.header}>
        <div className={styles.titleGroup}>
          <h1>定时任务</h1>
          {summary && (
            <>
              <Tag color={summary.enabled > 0 ? 'green' : undefined}>
                已启用 {summary.enabled} / {summary.total}
              </Tag>
              {summary.running > 0 && <Tag color="processing">运行中 {summary.running}</Tag>}
              <Tag color={summary.failedLast24h > 0 ? 'error' : undefined}>
                近 24h 异常 {summary.failedLast24h}
              </Tag>
            </>
          )}
        </div>
        <div className={styles.headerControls}>
          <label className={styles.autoRefreshLabel}>
            <span>自动刷新</span>
            <Switch size="small" checked={autoRefresh} onChange={setAutoRefresh} aria-label="自动刷新定时任务状态" />
          </label>
          <Button icon={<ReloadOutlined />} loading={refreshing} onClick={() => void loadTasks()}>
            刷新
          </Button>
        </div>
      </header>

      {error && <Alert type="error" showIcon title={error} />}
      {notice && <Alert type="success" showIcon closable title={notice} onClose={() => setNotice('')} />}

      <section className={'surface ' + styles.panel} aria-label="业务定时任务列表">
        {loading && !overview ? (
          <Skeleton active paragraph={{ rows: 4 }} title={false} />
        ) : tasks.length === 0 ? (
          <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="暂无已注册的业务定时任务" />
        ) : (
          <>
            <div className={styles.tableWrap}>
              <table className={styles.taskTable}>
                <thead>
                  <tr>
                    <th scope="col">任务</th>
                    <th scope="col">Cron 计划</th>
                    <th scope="col">启用</th>
                    <th scope="col">最近执行</th>
                    <th scope="col">下次预计执行</th>
                    <th scope="col">操作</th>
                  </tr>
                </thead>
                <tbody>
                  {tasks.map(task => {
                    const busy = task.running || runningKey === task.taskKey;
                    return (
                      <tr key={task.taskKey}>
                        <td>
                          <div className={styles.taskTitleRow}>
                            <span className={styles.taskName}>{task.name}</span>
                            <Link href={task.modulePath} className={styles.moduleLink}>
                              <Tag>{task.moduleName}</Tag>
                            </Link>
                          </div>
                          <div className={styles.taskDesc}>{task.description}</div>
                        </td>
                        <td>
                          <code className={styles.cronCode}>{task.cron}</code>
                          <div className={styles.cronSub}>{describeCron(task.cron)}</div>
                        </td>
                        <td>
                          <Switch
                            checked={task.enabled}
                            loading={togglingKey === task.taskKey}
                            aria-label={`切换${task.name}启用状态`}
                            onChange={checked => void toggleTask(task, checked)}
                          />
                        </td>
                        <td>
                          <LastRunCell task={task} />
                        </td>
                        <td className={styles.nextRun}>
                          {task.enabled ? formatTaskTime(task.nextRunAt) : '-'}
                        </td>
                        <td className={styles.actionsCell}>
                          <div className={styles.actionRow}>
                            <Button
                              type="link"
                              size="small"
                              icon={<PlayCircleOutlined />}
                              loading={busy}
                              disabled={busy}
                              onClick={() => void triggerTask(task)}
                            >
                              {task.running ? '运行中' : '立即执行'}
                            </Button>
                            <Button
                              type="link"
                              size="small"
                              icon={<SettingOutlined />}
                              onClick={() => setEditingTask(task)}
                            >
                              配置
                            </Button>
                            <Button
                              type="link"
                              size="small"
                              icon={<HistoryOutlined />}
                              onClick={() => setHistoryTask(task)}
                            >
                              记录
                            </Button>
                          </div>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>

            <div className={styles.mobileList}>
              {tasks.map(task => {
                const busy = task.running || runningKey === task.taskKey;
                return (
                  <article key={task.taskKey} className={styles.mobileCard}>
                    <div className={styles.mobileCardHead}>
                      <div>
                        <div className={styles.taskTitleRow}>
                          <span className={styles.taskName}>{task.name}</span>
                          <Link href={task.modulePath} className={styles.moduleLink}>
                            <Tag>{task.moduleName}</Tag>
                          </Link>
                        </div>
                        <div className={styles.taskDesc}>{task.description}</div>
                      </div>
                      <Switch
                        checked={task.enabled}
                        loading={togglingKey === task.taskKey}
                        aria-label={`切换${task.name}启用状态`}
                        onChange={checked => void toggleTask(task, checked)}
                      />
                    </div>
                    <div className={styles.mobileMeta}>
                      <code className={styles.cronCode}>{task.cron}</code>
                      <span>{describeCron(task.cron)}</span>
                      <span>下次：{task.enabled ? formatTaskTime(task.nextRunAt) : '-'}</span>
                    </div>
                    <LastRunCell task={task} />
                    <div className={styles.mobileFooter}>
                      <Space size={4} wrap>
                        <Button
                          size="small"
                          icon={<PlayCircleOutlined />}
                          loading={busy}
                          disabled={busy}
                          onClick={() => void triggerTask(task)}
                        >
                          {task.running ? '运行中' : '立即执行'}
                        </Button>
                        <Button size="small" icon={<SettingOutlined />} onClick={() => setEditingTask(task)}>
                          配置
                        </Button>
                        <Button size="small" icon={<HistoryOutlined />} onClick={() => setHistoryTask(task)}>
                          记录
                        </Button>
                      </Space>
                    </div>
                  </article>
                );
              })}
            </div>
          </>
        )}
      </section>

      {editingTask && (
        <TaskConfigModal
          task={editingTask}
          onClose={() => setEditingTask(undefined)}
          onSaved={async saved => {
            setEditingTask(undefined);
            setNotice(`已更新「${saved.name}」的定时配置`);
            await loadTasks({ silent: true });
          }}
        />
      )}

      {historyTask && (
        <TaskRunsDrawer
          task={historyTask}
          onClose={() => setHistoryTask(undefined)}
        />
      )}
    </main>
  );
}

/** 展示单个任务最近一次运行的状态、来源、耗时与结果摘要。 */
function LastRunCell({ task }: { task: ScheduledTaskItem }) {
  const run = task.lastRun;
  if (!run) return <Tag>暂无记录</Tag>;
  const meta = runStatusMeta[run.status];
  return (
    <div className={styles.runCell}>
      <div className={styles.runHead}>
        <Tag color={meta.color}>{meta.label}</Tag>
        <Tag>{triggerLabels[run.trigger]}</Tag>
        <span className={styles.runMeta}>
          {formatTaskTime(run.startedAt)}
          {run.durationMs !== null ? ` · ${formatDuration(run.durationMs)}` : ''}
        </span>
      </div>
      {run.status === 'failed' && run.errorMessage ? (
        <div className={styles.runError}>{run.errorMessage}</div>
      ) : run.summary ? (
        <div className={styles.runSummary}>{run.summary}</div>
      ) : null}
    </div>
  );
}

/** 编辑单个任务的启用开关与标准 5 位 Cron，提供常用预设及未来 5 次执行时间实时预览。 */
function TaskConfigModal({
  task,
  onClose,
  onSaved,
}: {
  task: ScheduledTaskItem;
  onClose: () => void;
  onSaved: (saved: ScheduledTaskItem) => Promise<void> | void;
}) {
  const [form] = Form.useForm<{ enabled: boolean; cron: string }>();
  const cronValue = Form.useWatch('cron', form) ?? task.cron;
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState('');
  const [preview, setPreview] = useState<{
    loading: boolean;
    nextRuns: string[];
    error: string;
    normalized: string;
  }>({ loading: true, nextRuns: [], error: '', normalized: task.cron });

  useEffect(() => {
    form.setFieldsValue({ enabled: task.enabled, cron: task.cron });
  }, [form, task.cron, task.enabled]);

  const trimmedCron = cronValue.trim();

  useEffect(() => {
    if (!trimmedCron) return;
    const controller = new AbortController();
    const timer = window.setTimeout(async () => {
      setPreview(current => ({ ...current, loading: true, error: '' }));
      try {
        const result = await scheduledTasksRequest<CronPreviewResult>('cron/preview', {
          method: 'POST',
          body: { cron: trimmedCron, count: 5 },
          signal: controller.signal,
        });
        if (!result || controller.signal.aborted) return;
        setPreview({ loading: false, nextRuns: result.nextRuns, error: '', normalized: result.cron });
      } catch (err) {
        if (!controller.signal.aborted) {
          setPreview({ loading: false, nextRuns: [], error: failureText(err), normalized: '' });
        }
      }
    }, 250);
    return () => {
      controller.abort();
      window.clearTimeout(timer);
    };
  }, [trimmedCron]);

  const activePreview = !trimmedCron
    ? { loading: false, nextRuns: [] as string[], error: '请输入标准 5 位 Cron 表达式（分 时 日 月 周）', normalized: '' }
    : preview;

  /** 保存 Cron 与开关配置，保存失败保留表单输入。 */
  async function handleFinish(values: { enabled: boolean; cron: string }) {
    setSaving(true);
    setSaveError('');
    try {
      const saved = await scheduledTasksRequest<ScheduledTaskItem>(encodeURIComponent(task.taskKey), {
        method: 'PUT',
        body: { enabled: Boolean(values.enabled), cron: values.cron.trim() },
      });
      if (saved) await onSaved(saved);
    } catch (err) {
      setSaveError(failureText(err));
    } finally {
      setSaving(false);
    }
  }

  const canSave = !saving && !activePreview.loading && !activePreview.error && activePreview.nextRuns.length > 0;

  return (
    <Modal
      open
      title={`配置定时任务 · ${task.name}`}
      okText="保存"
      cancelText="取消"
      confirmLoading={saving}
      okButtonProps={{ disabled: !canSave }}
      onOk={() => form.submit()}
      onCancel={onClose}
    >
      {saveError && <Alert className={styles.modalAlert} type="error" showIcon title={saveError} />}
      <Form form={form} layout="vertical" disabled={saving} onFinish={values => void handleFinish(values)}>
        <Form.Item
          name="enabled"
          label="启用定时调度"
          valuePropName="checked"
          extra="关闭后停止自动触发，仍可在列表手动点击「立即执行」。"
        >
          <Switch checkedChildren="开启" unCheckedChildren="关闭" />
        </Form.Item>
        <Form.Item
          label="Cron 表达式（分 时 日 月 周）"
          extra="按服务器本地时区计算，支持 *、*/n、a-b、a,b 等标准 5 位语法。"
        >
          <div className={styles.cronInputRow}>
            <Form.Item name="cron" noStyle rules={[{ required: true, message: '请输入标准 5 位 Cron 表达式' }]}>
              <Input placeholder="例如 */15 * * * *" />
            </Form.Item>
            <Button onClick={() => form.setFieldValue('cron', task.defaultCron)}>恢复默认</Button>
          </div>
          <div className={styles.presetList} role="group" aria-label="常用 Cron 预设">
            {cronPresets.map(preset => (
              <button
                key={preset.cron}
                type="button"
                className={styles.presetButton}
                onClick={() => form.setFieldValue('cron', preset.cron)}
              >
                <Tag color={cronValue.trim() === preset.cron ? 'processing' : undefined}>
                  {preset.label}
                </Tag>
              </button>
            ))}
          </div>
        </Form.Item>

        <div className={styles.previewBox} aria-live="polite">
          <div className={styles.previewTitle}>
            <span>
              <ClockCircleOutlined aria-hidden="true" /> 未来 5 次预计执行时间
            </span>
            {activePreview.loading && <Spin size="small" />}
          </div>
          {activePreview.error ? (
            <div className={styles.previewError}>{activePreview.error}</div>
          ) : activePreview.nextRuns.length > 0 ? (
            <ol className={styles.previewTimes}>
              {activePreview.nextRuns.map(item => (
                <li key={item}>{formatTaskTime(item)}</li>
              ))}
            </ol>
          ) : null}
        </div>

        <div className={styles.moduleHint}>
          <span>其余业务参数请前往对应模块维护。</span>
          <Link href={task.modulePath} onClick={onClose}>前往「{task.moduleName}」</Link>
        </div>
      </Form>
    </Modal>
  );
}

/** 分页展示指定定时任务最近 7 天（最多 200 条）执行历史。 */
function TaskRunsDrawer({ task, onClose }: { task: ScheduledTaskItem; onClose: () => void }) {
  const pageSize = 20;
  const [status, setStatus] = useState<StatusFilter>('all');
  const [page, setPage] = useState(1);
  const [reload, setReload] = useState(0);
  const [error, setError] = useState('');
  const [result, setResult] = useState<{ requestKey: string; items: ScheduledTaskRunItem[]; total: number }>();
  const query = `${encodeURIComponent(task.taskKey)}/runs?offset=${(page - 1) * pageSize}&limit=${pageSize}${status === 'all' ? '' : `&status=${status}`}`;
  const requestKey = `${query}#${reload}`;

  useEffect(() => {
    const controller = new AbortController();
    scheduledTasksRequest<{ items: ScheduledTaskRunItem[]; total: number }>(query, { signal: controller.signal })
      .then(data => {
        if (!data || controller.signal.aborted) return;
        setResult({ requestKey, items: data.items, total: data.total });
        setError('');
      })
      .catch(err => {
        if (!controller.signal.aborted) setError(failureText(err));
      });
    return () => controller.abort();
  }, [query, requestKey]);

  const loading = result?.requestKey !== requestKey && !error;
  const items = result?.items ?? [];
  const total = result?.total ?? 0;

  return (
    <Drawer
      open
      title={`执行记录 · ${task.name}`}
      size="min(580px, 100vw)"
      onClose={onClose}
      focusable={{ trap: true, focusTriggerAfterClose: true }}
    >
      <div className={styles.drawerToolbar}>
        <Space wrap>
          <Select<StatusFilter>
            aria-label="执行状态筛选"
            className={styles.statusSelect}
            value={status}
            options={runStatusOptions}
            onChange={next => {
              setStatus(next);
              setPage(1);
              setError('');
            }}
          />
          <span className={styles.muted}>保留最近 7 天（最多 200 条）</span>
        </Space>
        <Button size="small" icon={<ReloadOutlined />} loading={loading} onClick={() => { setError(''); setReload(v => v + 1); }}>
          刷新
        </Button>
      </div>

      {error && <Alert className={styles.modalAlert} type="error" showIcon title={error} />}

      {loading && items.length === 0 ? (
        <Skeleton active paragraph={{ rows: 4 }} title={false} />
      ) : items.length === 0 ? (
        <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="暂无符合条件的执行记录" />
      ) : (
        <>
          <ul className={styles.runList}>
            {items.map(run => {
              const meta = runStatusMeta[run.status];
              return (
                <li key={run.id} className={styles.runItem}>
                  <div className={styles.runItemHeader}>
                    <div className={styles.runHead}>
                      <Tag color={meta.color}>{meta.label}</Tag>
                      <Tag>{triggerLabels[run.trigger]}</Tag>
                    </div>
                    <span className={styles.runMeta}>
                      {formatTaskTime(run.startedAt)}
                      {run.durationMs !== null ? ` · ${formatDuration(run.durationMs)}` : ''}
                    </span>
                  </div>
                  {run.summary && <div className={styles.runSummary}>{run.summary}</div>}
                  {run.errorMessage && <div className={styles.runError}>{run.errorMessage}</div>}
                </li>
              );
            })}
          </ul>
          {total > pageSize && (
            <Pagination
              className={styles.pagination}
              current={page}
              pageSize={pageSize}
              total={total}
              responsive
              showSizeChanger={false}
              onChange={setPage}
            />
          )}
        </>
      )}
    </Drawer>
  );
}
