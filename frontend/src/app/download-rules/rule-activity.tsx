'use client';

import { Alert, Button, Empty, Form, Input, InputNumber, Modal, Spin, Tabs, Tag } from 'antd';
import { useEffect, useState } from 'react';
import { activityError, errorText, jsonRequest, request, type Activity, type Confirmation, type Job } from './download-rules-data';
import { parseEpisodes } from './fields';
import { jobReviewActions, type JobReviewAction } from './job-review-actions';

const dateFormat = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'medium', timeStyle: 'short', timeZone: 'Asia/Shanghai' });
const jobStates: Record<string, { label: string; color?: string }> = {
  queued: { label: '排队中', color: 'processing' },
  submitting: { label: '提交中', color: 'processing' },
  reconciling: { label: '等待核对', color: 'processing' },
  selecting: { label: '选集中', color: 'processing' },
  starting: { label: '启动中', color: 'processing' },
  active: { label: '下载中', color: 'processing' },
  completed: { label: '已完成', color: 'success' },
  review: { label: '待确认', color: 'warning' },
  failed: { label: '失败', color: 'error' },
  cancelled: { label: '已取消' },
  skipped: { label: '已跳过' },
  running: { label: '执行中', color: 'processing' },
};

const actionLabels: Record<JobReviewAction, string> = {
  confirm: '确认剧集',
  'resume-source': '恢复来源',
  'release-removed': '核对并释放占位',
  recheck: '重新核对提交结果',
};

const recoveryActions = {
  'resume-source': {
    description: '确认后，该订阅源可以继续向下载队列提交任务。',
    success: '来源已恢复。',
  },
  'release-removed': {
    description: '请先在 qBittorrent 移除此停止任务。系统会按任务哈希和标签核对，确认任务已移除后才释放分集占位。释放后，这些分集可由后续扫描重新安排。',
    success: '已核对任务移除结果并释放分集占位。',
  },
  recheck: {
    description: '系统将重新向 qBittorrent 查询任务，核对之前的提交结果。',
    success: '已安排重新核对提交结果。',
  },
};

type JobSelection = { job: Job; action: JobReviewAction };

export function ActivityStatus({ state }: { state: string }) {
  const status = jobStates[state];
  return <Tag color={status?.color}>{status?.label ?? state}</Tag>;
}

function JobList({ items, sourceLabel, onAction }: {
  items: Job[];
  sourceLabel: (source: string) => string;
  onAction?: (selection: JobSelection) => void;
}) {
  if (!items.length) return <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description={onAction ? '暂无待确认任务' : '暂无下载任务'} />;
  return (
    <ul className="download-rule-items">
      {items.map((job) => (
        <li key={job.id}>
          <div className="download-rule-item-heading">
            <strong>{job.title}</strong>
            <ActivityStatus state={job.state} />
            {job.sourcePaused && <Tag color="warning">来源已暂停</Tag>}
          </div>
          <p className="subscription-secondary">{sourceLabel(job.source)} · {job.ruleName} · {dateFormat.format(job.updatedAt)}</p>
          {(job.work || job.season || job.episodes.length > 0) && (
            <p className="subscription-secondary">
              {[job.displayName ?? job.work, job.season && `第 ${job.season} 季`, job.episodes.length > 0 && `第 ${job.episodes.join('、')} 集`].filter(Boolean).join(' · ')}
            </p>
          )}
          {job.reason && <p className="subscription-secondary">{job.reason}</p>}
          {onAction && (
            <div className="configuration-actions download-rule-confirm">
              {jobReviewActions(job).map((action) => (
                <Button key={action} danger={action === 'release-removed'} size="small" onClick={() => onAction({ job, action })}>
                  {actionLabels[action]}
                </Button>
              ))}
            </div>
          )}
        </li>
      ))}
    </ul>
  );
}

type ConfirmationFields = Omit<Confirmation, 'episodes'> & { episodes: string };

function ConfirmJob({ job, sourceLabel, onClose, onSaved }: {
  job: Job;
  sourceLabel: (source: string) => string;
  onClose: () => void;
  onSaved: () => void;
}) {
  const [form] = Form.useForm<ConfirmationFields>();
  const [error, setError] = useState<string>();
  const [saving, setSaving] = useState(false);

  async function confirm(values: ConfirmationFields) {
    const episodes = parseEpisodes(values.episodes);
    if (saving || !episodes) return;
    setSaving(true);
    setError(undefined);
    const fallback = '暂时无法确认剧集，请重试。';
    try {
      const response = await request(`/jobs/${encodeURIComponent(job.id)}/confirm`, fallback, jsonRequest('POST', {
        work: values.work.trim(), season: values.season, episodes, ...(values.year ? { year: values.year } : {}),
      }));
      if (response) onSaved();
    } catch (error) {
      setError(errorText(error, fallback));
    } finally {
      setSaving(false);
    }
  }

  return (
    <Modal open title="确认剧集" okText="确认并继续" cancelText="取消" onOk={() => form.submit()} onCancel={onClose}
      confirmLoading={saving} closable={!saving} mask={{ closable: !saving }} keyboard={!saving} cancelButtonProps={{ disabled: saving }}>
      <p className="download-rule-dialog-copy"><strong>{job.title}</strong></p>
      <p className="subscription-secondary">{sourceLabel(job.source)}{job.reason ? ` · ${job.reason}` : ''}</p>
      {error && <Alert className="setup-error" title={error} type="error" showIcon />}
      <Form form={form} layout="vertical" disabled={saving} onFinish={(values) => void confirm(values)} initialValues={{
        work: job.work, season: job.season ?? 1, episodes: job.episodes.join(', '),
      }}>
        <Form.Item name="work" label="作品名称" rules={[{ required: true, whitespace: true, message: '请输入作品名称。' }]}>
          <Input />
        </Form.Item>
        <div className="download-rule-form-columns">
          <Form.Item name="year" label="年份" rules={[{ type: 'integer', min: 1000, max: 9999, message: '请输入四位年份。' }]}>
            <InputNumber min={1000} max={9999} precision={0} placeholder="可留空" />
          </Form.Item>
          <Form.Item name="season" label="季号" rules={[{ required: true, type: 'integer', min: 1, max: 999, message: '请输入 1–999 的整数季号。' }]}>
            <InputNumber min={1} max={999} precision={0} />
          </Form.Item>
        </div>
        <Form.Item name="episodes" label="集号" extra="用逗号、顿号或空格分隔。" rules={[{
          required: true,
          validator: (_, value: string | undefined) => value && parseEpisodes(value) ? Promise.resolve() : Promise.reject(new Error('请输入互不重复的 1–9999 整数集号。')),
        }]}>
          <Input placeholder="例如 4, 5, 6" />
        </Form.Item>
      </Form>
    </Modal>
  );
}

function RecoverJob({ job, action, sourceLabel, onClose, onSaved }: {
  job: Job;
  action: Exclude<JobReviewAction, 'confirm'>;
  sourceLabel: (source: string) => string;
  onClose: () => void;
  onSaved: (message: string) => void;
}) {
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string>();
  const label = actionLabels[action];
  const { description, success } = recoveryActions[action];

  async function recover() {
    if (saving) return;
    setSaving(true);
    setError(undefined);
    const fallback = `暂时无法${label}，请重试。`;
    try {
      const response = await request(`/jobs/${encodeURIComponent(job.id)}/${action}`, fallback, jsonRequest('POST', {}));
      if (response) onSaved(success);
    } catch (error) {
      setError(errorText(error, fallback));
    } finally {
      setSaving(false);
    }
  }

  return (
    <Modal open title={label} okText={label} cancelText="取消" onOk={() => void recover()} onCancel={onClose}
      confirmLoading={saving} closable={!saving} mask={{ closable: !saving }} keyboard={!saving}
      okButtonProps={{ danger: action === 'release-removed' }} cancelButtonProps={{ disabled: saving }}>
      <p className="download-rule-dialog-copy"><strong>{job.title}</strong></p>
      <p className="subscription-secondary">{sourceLabel(job.source)}{job.reason ? ` · ${job.reason}` : ''}</p>
      <p>{description}</p>
      {error && <Alert className="setup-error" title={error} type="error" showIcon />}
    </Modal>
  );
}

export function RuleActivity({ refresh, sourceLabel }: { refresh: number; sourceLabel: (source: string) => string }) {
  const [activity, setActivity] = useState<Activity>();
  const [error, setError] = useState<string>();
  const [selection, setSelection] = useState<JobSelection>();
  const [notice, setNotice] = useState<string>();
  const [reload, setReload] = useState(0);

  useEffect(() => {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;

    async function poll() {
      try {
        const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(7000)]);
        const response = await request('/activity', activityError, { signal });
        if (!response) return;
        const current = await response.json() as Activity;
        if (controller.signal.aborted) return;
        setActivity(current);
        setError(undefined);
      } catch {
        if (!controller.signal.aborted) setError(activityError);
      }
      if (!controller.signal.aborted) timer = setTimeout(() => void poll(), 5000);
    }

    void poll();
    return () => {
      controller.abort();
      if (timer) clearTimeout(timer);
    };
  }, [refresh, reload]);

  const pending = activity?.jobs.filter((item) => item.state === 'review' || jobReviewActions(item).length > 0) ?? [];

  function actionSaved(message: string) {
    setSelection(undefined);
    setNotice(message);
    setReload((current) => current + 1);
  }

  return (
    <section className="setup-panel" aria-labelledby="download-activity-heading">
      <div className="download-rule-heading">
        <h2 id="download-activity-heading">执行记录</h2>
        <Button onClick={() => setReload((current) => current + 1)}>刷新记录</Button>
      </div>
      {error && <Alert className="setup-error" title={error} type="error" showIcon />}
      {notice && <Alert className="setup-error" title={notice} type="success" showIcon closable onClose={() => setNotice(undefined)} />}
      {!activity && !error && <div className="download-rule-loading" role="status"><Spin size="small" /> 正在读取执行记录…</div>}
      {activity && (
        <Tabs items={[
          { key: 'jobs', label: '下载任务', children: <JobList items={activity.jobs.filter((item) => item.state !== 'review')} sourceLabel={sourceLabel} /> },
          { key: 'review', label: `待确认${pending.length ? `（${pending.length}）` : ''}`, children: <JobList items={pending} sourceLabel={sourceLabel} onAction={setSelection} /> },
          { key: 'runs', label: '执行轮次', children: activity.runs.length ? (
            <ul className="download-rule-items">
              {activity.runs.map((run) => (
                <li key={run.id}>
                  <div className="download-rule-item-heading">
                    <strong>{dateFormat.format(run.startedAt)}</strong>
                    <ActivityStatus state={run.state} />
                  </div>
                  <p className="subscription-secondary">匹配 {run.matched} 条 · 入队 {run.queued} 项{run.finishedAt ? ` · 结束于 ${dateFormat.format(run.finishedAt)}` : ''}</p>
                  {run.reason && <p className="subscription-secondary">{run.reason}</p>}
                </li>
              ))}
            </ul>
          ) : <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="暂无执行轮次" /> },
        ]} />
      )}
      {selection && (selection.action === 'confirm' ? (
        <ConfirmJob job={selection.job} sourceLabel={sourceLabel} onClose={() => setSelection(undefined)}
          onSaved={() => actionSaved('已提交人工确认。')} />
      ) : (
        <RecoverJob job={selection.job} action={selection.action} sourceLabel={sourceLabel}
          onClose={() => setSelection(undefined)} onSaved={actionSaved} />
      ))}
    </section>
  );
}
