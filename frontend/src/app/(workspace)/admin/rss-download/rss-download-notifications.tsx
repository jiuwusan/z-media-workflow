'use client';

import { ReloadOutlined, SaveOutlined } from '@ant-design/icons';
import { Alert, Button, Descriptions, Form, Input, Space, Spin, Switch, Tag } from 'antd';
import { useEffect, useState } from 'react';
import { ApiCode } from '../../../api-response';
import { appBasePath } from '../../../base-path';
import { DownloadRequestError, downloadRequest } from './rss-download-api';
import type { DownloadNotifications, SaveDownloadNotifications } from './rss-download-api';
import styles from './rss-downloads.module.css';

const events = [
  ['added', '新增通知'],
  ['completed', '完成通知'],
] as const;

const sources = { unset: '未配置命令', managed: '本系统配置', external: '外部配置' };
type ManualDraft = { manualOrigin: string; addedEnabled: boolean; completedEnabled: boolean };
type Conflict = { input: SaveDownloadNotifications; revision: string; labels: string[] };

const rssCallbackPath = '/api/rss/download/callback';

/** 从回调地址中提取包含子路径前缀的基准地址。 */
function extractCallbackOrigin(address: string): string {
  const url = new URL(address);
  const pathname = url.pathname.endsWith(rssCallbackPath)
    ? url.pathname.slice(0, -rssCallbackPath.length)
    : '';
  return `${url.origin}${pathname}`;
}

/** 优先回填保存过的手动地址，其次使用现有受管地址或识别到的候选地址。 */
function manualDefaults(result: DownloadNotifications): ManualDraft {
  const address = result.qbittorrent?.added.callbackUrl ?? result.qbittorrent?.completed.callbackUrl ?? result.host.callbackUrl;
  return {
    manualOrigin: result.manualOrigin ?? (address ? extractCallbackOrigin(address) : ''),
    addedEnabled: result.qbittorrent?.added.enabled ?? false,
    completedEnabled: result.qbittorrent?.completed.enabled ?? false,
  };
}

/** 仅对后端明确标识的外部程序冲突提供替换确认。 */
function replacementConflict(error: unknown, input: SaveDownloadNotifications): Conflict | null {
  if (!(error instanceof DownloadRequestError) || error.code !== ApiCode.Conflict || input.replaceExternal) return null;
  const data = error.data as { revision?: unknown; events?: unknown } | undefined;
  if (typeof data?.revision !== 'string' || !Array.isArray(data.events)) return null;
  const labels = events.filter(([event]) => (data.events as unknown[]).includes(event)).map(([, label]) => label);
  return labels.length ? { input, revision: data.revision, labels } : null;
}

/** 配置 qBittorrent 通知，并以回读结果展示实际状态和接收时间。 */
export function RssDownloadNotifications() {
  const [result, setResult] = useState<DownloadNotifications>();
  const [readError, setReadError] = useState('');
  const [feedback, setFeedback] = useState<{ type: 'error' | 'success' | 'warning'; title: string; description?: string }>();
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [draft, setDraft] = useState<ManualDraft>();
  const [conflict, setConflict] = useState<Conflict | null>(null);
  const [reloadRequired, setReloadRequired] = useState(false);
  const [refreshCount, setRefreshCount] = useState(0);

  useEffect(() => {
    let active = true;
    void downloadRequest<DownloadNotifications>('/notifications').then(next => {
      if (!active || !next) return;
      setResult(previous => ({ ...next, qbittorrent: next.qbittorrent ?? previous?.qbittorrent ?? null }));
      setReadError(next.readError ?? '');
      if (!next.readError) setReloadRequired(false);
    }, (failure: unknown) => {
      if (active) setReadError(failure instanceof DownloadRequestError ? failure.message : '无法读取通知配置，请刷新重试');
    }).finally(() => {
      if (active) setLoading(false);
    });
    return () => { active = false; };
  }, [refreshCount]);

  /** 主动刷新时保留现有回显，直至请求完成。 */
  function refresh() {
    setLoading(true);
    setReadError('');
    setConflict(null);
    setFeedback(undefined);
    setRefreshCount(count => count + 1);
  }

  /** 写入期间保留回显，只有收到有效回读才显示配置成功。 */
  async function save(input: SaveDownloadNotifications) {
    setSaving(true);
    setFeedback(undefined);
    setConflict(null);
    try {
      const next = await downloadRequest<DownloadNotifications>('/notifications', 'PUT', input);
      if (!next) return;
      setResult(previous => ({ ...next, qbittorrent: next.qbittorrent ?? previous?.qbittorrent ?? null }));
      setReadError(next.readError ?? '');
      if (next.readError) return;
      setDraft(undefined);
      const modeOnly = !input.autoConfigure && input.addedEnabled === undefined;
      setFeedback(next.addressWarning
        ? { type: 'warning', title: '通知配置已保存', description: next.addressWarning }
        : { type: 'success', title: modeOnly ? '已关闭自动配置，现有通知继续生效' : '通知配置已保存' });
    } catch (error) {
      const replacement = replacementConflict(error, input);
      if (replacement) {
        setConflict(replacement);
      } else {
        const title = error instanceof DownloadRequestError ? error.message : '无法确认保存结果，请刷新状态后重试';
        setFeedback({ type: 'error', title });
        if (!(error instanceof DownloadRequestError) || error.code === ApiCode.Conflict || error.code >= 1500) {
          setReloadRequired(true);
        }
      }
    } finally {
      setSaving(false);
    }
  }

  const hooks = result?.qbittorrent;
  const manual = draft ?? (result && manualDefaults(result));
  const busy = loading || saving || Boolean(conflict);
  const canWrite = Boolean(result?.revision) && !readError && !reloadRequired;

  return <section className={'surface ' + styles.panel + ' ' + styles.configPanel} aria-label="通知">
    <div className={styles.heading}>
      <h3>qBittorrent 通知</h3>
      <Button icon={<ReloadOutlined />} onClick={refresh} loading={loading} disabled={saving}>刷新状态</Button>
    </div>
    {readError && <Alert className={styles.sourcesAlert} type="error" showIcon title={readError}
      description={result?.qbittorrent ? '下方保留上次读取的 qBittorrent 状态。' : undefined} />}
    {feedback && <Alert className={styles.sourcesAlert} showIcon {...feedback} />}
    {conflict && <Alert className={styles.sourcesAlert} type="warning" showIcon title="qBittorrent 已有外部程序"
      description={`${conflict.labels.join('、')}已有外部程序。请确认是否应用新设置。`}
      action={<Space wrap>
        <Button size="small" onClick={() => setConflict(null)}>取消</Button>
        <Button size="small" type="primary" onClick={() => void save({
          ...conflict.input, replaceExternal: true, expectedRevision: conflict.revision,
        })}>确认替换</Button>
      </Space>} />}
    {result && manual ? <Space orientation="vertical" size="middle" style={{ width: '100%' }}>
      <div className={styles.notificationSetting}>
        <div>
          <strong>自动配置</strong>
          <p>开启后识别本系统地址并配置两项通知。关闭后保留当前通知。</p>
        </div>
        <Switch aria-label="自动配置" checked={result.autoConfigure} loading={saving}
          disabled={busy || (!result.autoConfigure && (!canWrite || !result.host.callbackUrl))}
          onChange={autoConfigure => void save({
            autoConfigure, ...(autoConfigure && result.revision ? { expectedRevision: result.revision } : {}),
          })} />
      </div>
      <Descriptions size="small" column={1} items={[
        { key: 'host', label: '本系统主机 IP', children: result.host.ip ?? '未识别' },
        { key: 'candidate', label: '候选回调地址', children: <span className={styles.nameCell}>{result.host.callbackUrl ?? '—'}</span> },
        { key: 'token', label: '回调令牌', children: result.tokenConfigured ? '已配置' : '未配置' },
      ]} />
      {result.host.reason && <Alert type="info" showIcon title={result.host.reason}
        description={!result.host.callbackUrl ? '可在下方手动填写 qBittorrent 能访问的系统地址。' : undefined} />}
      {hooks && <div className={styles.notificationEvents}>
        {events.map(([event, label]) => {
          const status = hooks[event];
          const receivedAt = result.lastReceivedAt[event];
          return <div className={styles.notificationEvent} key={event}>
            <Descriptions size="small" title={label} column={1} items={[
            { key: 'enabled', label: '实际状态', children: <Tag color={status.enabled ? 'green' : undefined}>
              {status.enabled ? status.owner === 'managed' ? '已配置' : '已开启' : '已关闭'}
            </Tag> },
            { key: 'owner', label: '来源', children: sources[status.owner] },
            ...(status.callbackUrl ? [{ key: 'url', label: '回调地址', children: <span className={styles.nameCell}>
              {status.callbackUrl}
            </span> }] : []),
            { key: 'received', label: '最近接收', children: receivedAt
              ? <time dateTime={receivedAt}>{new Date(receivedAt).toLocaleString('zh-CN', { hour12: false })}</time>
              : status.enabled && status.owner === 'managed' ? '等待首次接收' : '—' },
            ]} />
            <div className={styles.notificationCommand}>
              <strong>回调命令</strong>
              {status.command ? <pre aria-label={label + '回调命令'}><code>{status.command}</code></pre> : <p>未配置命令</p>}
            </div>
          </div>;
        })}
      </div>}
      {(hooks?.added.enabled || hooks?.completed.enabled) &&
        <p className={styles.scope}>触发 qBittorrent 的新增和完成事件后，刷新状态并核对各自的最近接收时间。</p>}
      {!result.autoConfigure && <Form layout="vertical" className={styles.notificationForm} disabled={busy}
        onFinish={() => void save({ autoConfigure: false, ...manual, manualOrigin: manual.manualOrigin.trim(),
          expectedRevision: result.revision ?? undefined })}>
        <Form.Item label="本系统访问地址" htmlFor="rss-notification-origin">
          <Input id="rss-notification-origin" aria-label="本系统访问地址" placeholder={`http://192.168.1.20:3000${appBasePath}`}
            value={manual.manualOrigin} onChange={event => setDraft({ ...manual, manualOrigin: event.target.value })} />
        </Form.Item>
        <div className={styles.notificationEvents}>
          {events.map(([event, label]) => {
            const key = event === 'added' ? 'addedEnabled' : 'completedEnabled';
            const id = 'rss-notification-' + event;
            return <Form.Item key={event} label={label} htmlFor={id}>
              <Switch id={id} aria-label={label} checked={manual[key]}
                onChange={checked => setDraft({ ...manual, [key]: checked })} />
            </Form.Item>;
          })}
        </div>
        <Button type="primary" htmlType="submit" icon={<SaveOutlined />} disabled={!canWrite} loading={saving}>
          保存通知
        </Button>
      </Form>}
    </Space> : !readError && <Spin aria-label="读取通知配置" />}
  </section>;
}
