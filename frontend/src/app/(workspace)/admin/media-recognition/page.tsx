'use client';

import { ClockCircleOutlined, DeleteOutlined, HistoryOutlined, PictureOutlined, ReloadOutlined, SearchOutlined, SettingOutlined, UploadOutlined } from '@ant-design/icons';
import { Alert, Button, Descriptions, Drawer, Empty, Form, Image, Input, InputNumber, Modal, Pagination, Popconfirm, Select, Skeleton, Space, Spin, Tag } from 'antd';
import Link from 'next/link';
import { useEffect, useRef, useState } from 'react';
import type { ChangeEvent, ReactNode } from 'react';
import { failureText, fetchRecognitionPoster, posterUploadAccept, recognitionRequest, recognitionTime, uploadRecognitionPoster } from './media-recognition-api';
import type { CompletionRecord, DeleteRecognitionRecordResult, MediaLibrary, RecognitionRecord, RecognitionSettings, RecognitionTask, RepairEpisodesResult, RetryPosterResult } from './media-recognition-api';
import { ManualRecognitionDrawer } from './media-recognition-manual-drawer';
import styles from './media-recognition.module.css';

const pageSize = 20;
const submissionRefreshWindowMs = 50_000;
const confirmationHint = '已向 Jellyfin 提交识别，等待下次检查确认';
const recordStatus: Record<RecognitionRecord['status'], string> = {
  pending: '待处理', processing: '识别中', confirming: '待确认', retry: '待重试', recognized: '已识别', removed: '已移除',
};
const matchMethods: Record<NonNullable<RecognitionRecord['matchMethod']>, string> = {
  exact: '片名与年份完全匹配', title: '片名或原名唯一匹配', ai: 'AI 判定',
  nameOnly: '单候选，片名完全匹配', yearOnly: '单候选，年份完全匹配', manual: '手动确认', rss_desc: 'RSS 简介兜底',
};
type RecordStatusFilter = 'all' | RecognitionRecord['status'];
const recordStatusOptions = [
  { value: 'all', label: '全部' },
  ...Object.entries(recordStatus).map(([value, label]) => ({ value, label })),
];
const taskStatus = { waiting: '等待检查', checking: '检查中', completed: '检查完成', failed: '检查失败' };
const taskTriggers: Record<RecognitionTask['trigger'], string> = {
  manual: '主动检查',
  completed: '下载完成通知',
  scheduled: '定时检查',
};
const completionStatus = { completed: '已完成', skipped: '已跳过', failed: '处理失败' };

/** 从已有识别结果优先取得作品的显示名称。 */
function mediaName(record: RecognitionRecord): string {
  return record.selectedCandidate?.name || record.parsedName || record.sourceName || '名称未知';
}

/** 渲染媒体识别入口和可选库。 */
export default function MediaRecognitionPage() {
  const [libraryId, setLibraryId] = useState<string>();
  const [libraries, setLibraries] = useState<MediaLibrary[]>();
  const [error, setError] = useState('');
  const [reload, setReload] = useState(0);
  const [settings, setSettings] = useState(false);
  const [recognitionSettings, setRecognitionSettings] = useState<RecognitionSettings>();
  const [history, setHistory] = useState(false);

  useEffect(() => {
    const controller = new AbortController();
    recognitionRequest<{ items: MediaLibrary[] }>('libraries', { signal: controller.signal })
      .then(result => {
        if (!result || controller.signal.aborted) return;
        setLibraries(result.items);
        setLibraryId(current => result.items.some(item => item.id === current) ? current : result.items[0]?.id);
        setError('');
      })
      .catch(error => { if (!controller.signal.aborted) setError(failureText(error)); });
    return () => controller.abort();
  }, [reload]);

  useEffect(() => {
    const controller = new AbortController();
    recognitionRequest<RecognitionSettings>('settings', { signal: controller.signal })
      .then(result => {
        if (result && !controller.signal.aborted) setRecognitionSettings(result);
      })
      .catch(() => { /* 页头状态读取失败不阻塞主视图，打开设置弹窗时会单独提示错误 */ });
    return () => controller.abort();
  }, [reload]);

  /** 重新读取媒体库，让连接修复后可直接继续。 */
  function reloadLibraries() {
    setError('');
    setReload(value => value + 1);
  }

  const selector = <Select aria-label="媒体库" className={styles.librarySelect} value={libraryId}
    onChange={setLibraryId} loading={!libraries && !error} placeholder="选择媒体库" disabled={!libraries?.length}
    options={libraries?.map(item => ({ value: item.id, label: `${item.name} · ${item.mediaType === 'movie' ? '电影' : '剧集'}` }))} />;

  const selectedLibrary = libraries?.find(item => item.id === libraryId);

  return <main className={'workspace ' + styles.page}>
    <header className={styles.header}>
      <div className={styles.titleGroup}>
        <h1>媒体识别</h1>
        {recognitionSettings && (
          <Link
            href="/admin/scheduled-tasks"
            className={styles.scheduleBadgeLink}
            aria-label="前往定时任务管理"
          >
            <Tag
              icon={<ClockCircleOutlined />}
              color={recognitionSettings.scheduledCheckEnabled ? 'green' : undefined}
            >
              {recognitionSettings.scheduledCheckEnabled
                ? `定时检查已开启 · ${recognitionSettings.scheduledCheckCron ?? `每 ${recognitionSettings.scheduledCheckIntervalMinutes} 分钟`}`
                : '定时检查已关闭'}
            </Tag>
          </Link>
        )}
      </div>
      <Space wrap>
        <Button icon={<HistoryOutlined />} onClick={() => setHistory(true)}>完成通知记录</Button>
        <Button icon={<SettingOutlined />} onClick={() => setSettings(true)}>设置</Button>
      </Space>
    </header>
    {error && <Alert type="error" showIcon title={error}
      action={<Button size="small" onClick={reloadLibraries}>重新读取</Button>} />}
    {libraryId && selectedLibrary ? <LibraryCheck key={libraryId} libraryId={libraryId} mediaType={selectedLibrary.mediaType} selector={selector} /> :
      <section className={'surface ' + styles.panel} aria-label="媒体库检查">
        <div className={styles.controls}>{selector}<Button type="primary" icon={<SearchOutlined />} disabled>主动检查</Button></div>
        {libraries?.length === 0 && <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="Jellyfin 暂无电影库或剧集库" />}
      </section>}
    {settings && (
      <SettingsDialog
        onClose={() => setSettings(false)}
        onSaved={saved => {
          setRecognitionSettings(saved);
          setSettings(false);
        }}
      />
    )}
    {history && <CompletionDialog onClose={() => setHistory(false)} />}
  </main>;
}

/** 展示所选库的检查状态和识别记录，检查期间按需更新。 */
function LibraryCheck({ libraryId, mediaType, selector }: { libraryId: string; mediaType: MediaLibrary['mediaType']; selector: ReactNode }) {
  const route = 'libraries/' + encodeURIComponent(libraryId);
  const [page, setPage] = useState(1);
  const [status, setStatus] = useState<RecordStatusFilter>('all');
  const [searchInput, setSearchInput] = useState('');
  const [keyword, setKeyword] = useState('');
  const [reload, setReload] = useState(0);
  const [task, setTask] = useState<RecognitionTask | null>();
  const [taskError, setTaskError] = useState('');
  const [starting, setStarting] = useState(false);
  const [recordResult, setRecordResult] = useState<{ query: string; items: RecognitionRecord[]; total: number; removedTotal: number }>();
  const [recordsError, setRecordsError] = useState('');
  const [recordsNotice, setRecordsNotice] = useState<{ type: 'success' | 'warning'; text: string } | null>(null);
  const [clearingRemoved, setClearingRemoved] = useState(false);
  const [detail, setDetail] = useState<RecognitionRecord>();
  const [retryingPoster, setRetryingPoster] = useState(false);
  const [uploadingPoster, setUploadingPoster] = useState(false);
  const [posterFeedback, setPosterFeedback] = useState<{ type: 'success' | 'error'; text: string } | null>(null);
  const posterFileInputRef = useRef<HTMLInputElement | null>(null);
  const [repairingItemId, setRepairingItemId] = useState<string | null>(null);
  const [deletingItemId, setDeletingItemId] = useState<string | null>(null);
  const [manualRecord, setManualRecord] = useState<RecognitionRecord>();
  const taskVersion = task && [task.id, task.status, task.registered, task.recognized, task.retry, task.removed, task.repairedEpisodes ?? 0].join(':');
  const busy = task?.status === 'checking' || task?.status === 'waiting';
  const recordsQuery = `${route}/records?offset=${(page - 1) * pageSize}&limit=${pageSize}${status === 'all' ? '' : `&status=${status}`}${keyword ? `&keyword=${encodeURIComponent(keyword)}` : ''}`;

  useEffect(() => {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    /** 检查中加快轮询，空闲时也能看到来自完成通知的新任务。 */
    async function refreshTask() {
      let interval = 8000;
      try {
        const result = await recognitionRequest<{ task: RecognitionTask | null }>(route + '/check', { signal: controller.signal });
        if (!result || controller.signal.aborted) return;
        setTask(result.task);
        setTaskError('');
        if (result.task?.status === 'checking' || result.task?.status === 'waiting') interval = 2500;
      } catch (error) {
        if (!controller.signal.aborted) setTaskError(failureText(error));
      } finally {
        if (!controller.signal.aborted) timer = setTimeout(() => void refreshTask(), interval);
      }
    }
    void refreshTask();
    return () => { controller.abort(); clearTimeout(timer); };
  }, [route, reload]);

  useEffect(() => {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    let refreshSoon = false;
    /** 短暂刷新刚提交的记录，及时展示 Jellyfin 的明确拒绝。 */
    async function refreshRecords() {
      try {
        const result = await recognitionRequest<{ items: RecognitionRecord[]; total: number; removedTotal?: number }>(
          recordsQuery, { signal: controller.signal });
        if (!result || controller.signal.aborted) return;
        setRecordsError('');
        const lastPage = Math.max(1, Math.ceil(result.total / pageSize));
        if (page > lastPage) {
          setPage(lastPage);
          return;
        }
        setRecordResult({ query: recordsQuery, items: result.items, total: result.total, removedTotal: result.removedTotal ?? 0 });
        setDetail(current => current ? result.items.find(item => item.jellyfinItemId === current.jellyfinItemId) ?? current : current);
        const recentSubmission = Date.now() - submissionRefreshWindowMs;
        refreshSoon = result.items.some(item => item.status === 'processing' ||
          (item.status === 'confirming' && item.lastAttemptAt !== null && new Date(item.lastAttemptAt).getTime() > recentSubmission));
      } catch (error) {
        if (!controller.signal.aborted) setRecordsError(failureText(error));
      } finally {
        if (refreshSoon && !controller.signal.aborted) timer = setTimeout(() => void refreshRecords(), 2500);
      }
    }
    void refreshRecords();
    return () => { controller.abort(); clearTimeout(timer); };
  }, [recordsQuery, page, reload, taskVersion]);

  /** 更换筛选条件后从第一页读取。 */
  function filterRecords(value: RecordStatusFilter) {
    setStatus(value);
    setPage(1);
    setRecordsError('');
    setRecordsNotice(null);
  }

  /** 提交搜索关键词后从第一页读取，清空时恢复全部记录。 */
  function searchRecords(value: string) {
    const trimmed = value.trim();
    setSearchInput(value);
    setKeyword(trimmed);
    setPage(1);
    setRecordsError('');
    setRecordsNotice(null);
  }

  /** 物理删除当前媒体库全部已移除状态的识别记录并刷新列表。 */
  async function clearRemovedRecords() {
    if (clearingRemoved || busy) return;
    setClearingRemoved(true);
    setRecordsError('');
    setRecordsNotice(null);
    try {
      const result = await recognitionRequest<{ deleted: number }>(route + '/records/removed', { method: 'DELETE' });
      if (result) {
        setRecordsNotice({
          type: 'success',
          text: result.deleted > 0 ? `已清理 ${result.deleted} 条已移除识别记录` : '当前媒体库没有可清理的已移除记录',
        });
        setReload(value => value + 1);
      }
    } catch (error) {
      setRecordsError(failureText(error));
    } finally {
      setClearingRemoved(false);
    }
  }

  /** 关闭已接收任务的抽屉，并切换到能看到识别进度的列表。 */
  function manualQueued() {
    setManualRecord(undefined);
    if (status === 'retry' || status === 'recognized') filterRecords('all');
    setReload(value => value + 1);
  }

  /** 对剧集记录手动纠正缺失季号/集号的实体分集，并在列表顶部提示结果。 */
  async function repairSeriesEpisodes(target: RecognitionRecord) {
    if (repairingItemId || deletingItemId || busy) return;
    setRepairingItemId(target.jellyfinItemId);
    setRecordsError('');
    setRecordsNotice(null);
    const title = mediaName(target);
    try {
      const result = await recognitionRequest<RepairEpisodesResult>(
        `${route}/records/${encodeURIComponent(target.jellyfinItemId)}/repair-episodes`,
        { method: 'POST', body: {} },
      );
      if (result) {
        const extraParts: string[] = [];
        if (result.skipped > 0) extraParts.push(`跳过 ${result.skipped} 集无标准编号`);
        if (result.failed > 0) extraParts.push(`失败 ${result.failed} 集`);
        const suffix = extraParts.length ? `（${extraParts.join('，')}）` : '';
        if (result.repaired > 0) {
          setRecordsNotice({ type: 'success', text: `已纠正《${title}》${result.repaired} 集集号${suffix}` });
        } else if (result.failed > 0) {
          setRecordsError(`《${title}》有 ${result.failed} 集集号回填失败，请稍后重试`);
        } else {
          setRecordsNotice({ type: 'success', text: `《${title}》共检查 ${result.checked} 集，全部集号正常，无需纠正${suffix}` });
        }
      }
    } catch (error) {
      setRecordsError(failureText(error));
    } finally {
      setRepairingItemId(null);
    }
  }

  /** 单条删除识别记录，联动删除 Jellyfin 媒体条目与关联 qBittorrent 任务后刷新列表。 */
  async function deleteRecord(target: RecognitionRecord) {
    if (deletingItemId || repairingItemId || busy) return;
    setDeletingItemId(target.jellyfinItemId);
    setRecordsError('');
    setRecordsNotice(null);
    const title = mediaName(target);
    try {
      const result = await recognitionRequest<DeleteRecognitionRecordResult>(
        `${route}/records/${encodeURIComponent(target.jellyfinItemId)}`,
        { method: 'DELETE' },
      );
      if (result) {
        if (detail?.jellyfinItemId === target.jellyfinItemId) {
          setDetail(undefined);
          setPosterFeedback(null);
        }
        const details: string[] = [];
        if (result.deletedJellyfin) details.push('已删除 Jellyfin 媒体');
        if (result.deletedTorrents > 0) details.push(`同步清理 ${result.deletedTorrents} 个 qBittorrent 任务`);
        const suffix = details.length ? `（${details.join('，')}）` : '';
        const baseText = `已删除《${title}》${suffix}`;
        setRecordsNotice(result.note
          ? { type: 'warning', text: `${baseText}；提示：${result.note}` }
          : { type: 'success', text: baseText });
        setReload(value => value + 1);
      }
    } catch (error) {
      setRecordsError(failureText(error));
    } finally {
      setDeletingItemId(null);
    }
  }

  /** 将海报重试或手动上传后的最新记录字段同步到详情抽屉与列表。 */
  function applyPosterUpdate(updated: RetryPosterResult) {
    const patch = (item: RecognitionRecord): RecognitionRecord => item.jellyfinItemId === updated.jellyfinItemId
      ? {
          ...item,
          status: updated.status,
          matchMethod: updated.matchMethod,
          extra: updated.extra,
          message: updated.message,
          lastAttemptAt: updated.lastAttemptAt,
          recognizedAt: updated.recognizedAt,
        }
      : item;
    setDetail(current => current ? patch(current) : current);
    setRecordResult(current => current ? { ...current, items: current.items.map(patch) } : current);
    setReload(value => value + 1);
  }

  /** 对详情抽屉中海报写入失败的 RSS 简介兜底条目重试下载并上传主海报。 */
  async function retryDetailPoster(target: RecognitionRecord) {
    if (retryingPoster || uploadingPoster) return;
    setRetryingPoster(true);
    setPosterFeedback(null);
    try {
      const updated = await recognitionRequest<RetryPosterResult>(
        `${route}/records/${encodeURIComponent(target.jellyfinItemId)}/retry-poster`,
        { method: 'POST', body: {} },
      );
      if (updated) {
        applyPosterUpdate(updated);
        setPosterFeedback({ type: 'success', text: '海报已重新写入并同步至 Jellyfin' });
      }
    } catch (error) {
      setPosterFeedback({ type: 'error', text: failureText(error) });
      setReload(value => value + 1);
    } finally {
      setRetryingPoster(false);
    }
  }

  /** 打开原生文件选择器，选择本地海报图片。 */
  function openPosterPicker() {
    if (uploadingPoster || retryingPoster || busy) return;
    posterFileInputRef.current?.click();
  }

  /** 将管理员选择的本地图片直接上传为 Jellyfin 主海报。 */
  async function uploadDetailPoster(target: RecognitionRecord, file: File) {
    if (uploadingPoster || retryingPoster || busy) return;
    setUploadingPoster(true);
    setPosterFeedback(null);
    try {
      const updated = await uploadRecognitionPoster(libraryId, target.jellyfinItemId, file);
      if (updated) {
        applyPosterUpdate(updated);
        setPosterFeedback({ type: 'success', text: '海报已上传并同步至 Jellyfin' });
      }
    } catch (error) {
      setPosterFeedback({ type: 'error', text: failureText(error) });
      setReload(value => value + 1);
    } finally {
      setUploadingPoster(false);
    }
  }

  /** 接收文件选择结果并立即清空输入框值，允许修正后重复选择同名文件。 */
  function handlePosterFileChange(event: ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0];
    event.target.value = '';
    if (!file || !detail || detail.status !== 'recognized') return;
    void uploadDetailPoster(detail, file);
  }

  /** 提交主动检查并刷新任务视图。 */
  async function startCheck() {
    if (starting || busy) return;
    setStarting(true);
    setTaskError('');
    try {
      const result = await recognitionRequest<RecognitionTask>(route + '/check', { method: 'POST' });
      if (result) {
        setTask(result);
        setReload(value => value + 1);
      }
    } catch (error) {
      setTaskError(failureText(error));
    } finally {
      setStarting(false);
    }
  }

  return <>
    <section className={'surface ' + styles.panel} aria-label="媒体库检查">
      <div className={styles.controls}>
        {selector}
        <Button type="primary" icon={<SearchOutlined />} onClick={() => void startCheck()} disabled={busy} loading={starting}>主动检查</Button>
        <Button icon={<ReloadOutlined />} onClick={() => setReload(value => value + 1)}>刷新</Button>
      </div>
      {taskError && <Alert type="error" showIcon title={taskError} />}
      {task && <div className={styles.task} aria-live="polite">
        <div className={styles.taskHeading}>
          <strong>最近检查</strong>
          <Tag color={task.status === 'failed' ? 'error' : task.status === 'completed' ? 'success' : 'processing'}>{taskStatus[task.status]}</Tag>
          <span>{taskTriggers[task.trigger]} · {recognitionTime(task.startedAt)}</span>
        </div>
        <p>新登记 {task.registered} · 已识别 {task.recognized} · 待重试 {task.retry} · 已移除 {task.removed}{task.repairedEpisodes ? ` · 纠正集号 ${task.repairedEpisodes}` : ''}</p>
        {task.status === 'waiting' && task.checkAfter && <p>开始时间 {recognitionTime(task.checkAfter)}</p>}
        {task.message && <p className={styles.taskMessage}>{task.message}</p>}
      </div>}
      {task === null && !taskError && <p className={styles.muted}>该媒体库暂无检查记录。</p>}
    </section>

    <section className={'surface ' + styles.panel} aria-label="识别记录">
      <div className={styles.recordsHeader}>
        <h2>识别记录</h2>
        <div className={styles.recordsToolbar}>
          <Input.Search
            allowClear
            aria-label="搜索识别记录"
            placeholder="搜索片名或原始名称"
            value={searchInput}
            onChange={event => {
              const next = event.target.value;
              setSearchInput(next);
              if (!next.trim() && keyword) searchRecords('');
            }}
            onSearch={searchRecords}
            className={styles.searchInput}
          />
          <label>
            状态
            <Select<RecordStatusFilter> aria-label="识别记录状态" value={status} options={recordStatusOptions}
              onChange={filterRecords} className={styles.statusSelect} />
          </label>
          <Popconfirm
            title={`确认清理当前媒体库的 ${recordResult?.removedTotal ?? 0} 条已移除记录？`}
            description="清理后将永久物理删除这些历史识别记录，无法恢复。"
            okText="确认清理"
            okButtonProps={{ danger: true }}
            cancelText="取消"
            disabled={busy || clearingRemoved || !(recordResult?.removedTotal)}
            onConfirm={() => void clearRemovedRecords()}
          >
            <Button
              danger
              icon={<DeleteOutlined />}
              loading={clearingRemoved}
              disabled={busy || clearingRemoved || !(recordResult?.removedTotal)}
            >
              清理已移除{recordResult?.removedTotal ? ` (${recordResult.removedTotal})` : ''}
            </Button>
          </Popconfirm>
        </div>
      </div>
      {recordsError && <Alert type="error" showIcon title={recordsError} />}
      {recordsNotice && <Alert type={recordsNotice.type} showIcon closable title={recordsNotice.text} onClose={() => setRecordsNotice(null)} />}
      {recordResult?.query === recordsQuery ? <>
        {recordResult.items.length ? <RecordsTable
          items={recordResult.items}
          mediaType={mediaType}
          busy={busy}
          repairingItemId={repairingItemId}
          deletingItemId={deletingItemId}
          onOpen={record => { setPosterFeedback(null); setDetail(record); }}
          onIdentify={setManualRecord}
          onRepairEpisodes={record => { void repairSeriesEpisodes(record); }}
          onDelete={record => { void deleteRecord(record); }}
        /> :
          <Empty image={Empty.PRESENTED_IMAGE_SIMPLE}
            description={status === 'all' && !keyword ? '该媒体库暂无识别记录' : '没有符合条件的识别记录'} />}
        {recordResult.total > pageSize && <Pagination className={styles.pagination} current={page} pageSize={pageSize}
          total={recordResult.total} responsive showSizeChanger={false} onChange={setPage} />}
      </> : !recordsError && <Skeleton active paragraph={{ rows: 3 }} title={false} />}
    </section>

    <Drawer title={detail ? mediaName(detail) : '识别详情'} open={Boolean(detail)} onClose={() => { setDetail(undefined); setPosterFeedback(null); }}
      size="min(520px, 100vw)" focusable={{ trap: true, focusTriggerAfterClose: true }}>
      {detail && <>
        {detail.status === 'recognized' && (
          <>
            <input
              ref={posterFileInputRef}
              type="file"
              accept={posterUploadAccept}
              className={styles.hiddenFileInput}
              aria-hidden="true"
              tabIndex={-1}
              onChange={handlePosterFileChange}
            />
            <RecognizedDetailHero
              key={`${detail.jellyfinItemId}:${detail.lastAttemptAt ?? detail.recognizedAt ?? ''}:${detail.extra?.metadata?.posterStatus ?? ''}`}
              libraryId={libraryId}
              mediaType={mediaType}
              record={detail}
              uploading={uploadingPoster}
              disabled={uploadingPoster || retryingPoster || busy}
              onUploadPoster={openPosterPicker}
            />
          </>
        )}
        {posterFeedback && (
          <Alert
            className={styles.posterRetryAlert}
            type={posterFeedback.type}
            showIcon
            closable
            title={posterFeedback.text}
            onClose={() => setPosterFeedback(null)}
          />
        )}
        {detail.status === 'recognized' && detail.extra?.metadata?.posterStatus === 'failed' && (
          <Alert
            className={styles.posterRetryAlert}
            type="warning"
            showIcon
            title={`海报写入失败：${detail.extra.metadata.posterError ?? '可上传本地海报或重试'}`}
            action={
              <Space size={6} wrap>
                <Button
                  type="primary"
                  size="small"
                  icon={<UploadOutlined />}
                  loading={uploadingPoster}
                  disabled={uploadingPoster || retryingPoster || busy}
                  onClick={openPosterPicker}
                >
                  上传本地海报
                </Button>
                {detail.extra.metadata.posterUrl && (
                  <Button
                    size="small"
                    icon={<ReloadOutlined />}
                    loading={retryingPoster}
                    disabled={uploadingPoster || retryingPoster || busy}
                    onClick={() => void retryDetailPoster(detail)}
                  >
                    重试写入海报
                  </Button>
                )}
              </Space>
            }
          />
        )}
        <Descriptions className={styles.details} column={1} size="small" items={[
          ...(detail.status === 'recognized' ? [] : [{ key: 'status', label: '状态', children: <RecordStatus record={detail} /> }]),
          { key: 'source', label: '原始名称', children: detail.sourceName ?? '-' },
          { key: 'parsed', label: '查询片名', children: detail.parsedName
            ? [detail.parsedName, detail.parsedYear].filter(Boolean).join(' · ') : '-' },
          { key: 'result', label: '选中候选', children: detail.selectedCandidate
            ? [detail.selectedCandidate.name, detail.selectedCandidate.year].filter(Boolean).join(' · ') : '-' },
          ...(detail.status === 'recognized' ? [] : [
            { key: 'method', label: '判定方式', children: detail.matchMethod ? matchMethods[detail.matchMethod] : '-' },
            { key: 'ids', label: '外部标识', children: detail.selectedCandidate
              ? Object.entries(detail.selectedCandidate.providerIds).map(([provider, id]) => `${provider} ${id}`).join(' · ') : '-' },
          ]),
          { key: 'reason', label: '说明', children: detail.status === 'confirming'
            ? <Space orientation="vertical" size={4}>
              <span>{confirmationHint}</span>
              {detail.message && detail.message !== confirmationHint && <span>{detail.message}</span>}
            </Space> : detail.message ?? '-' },
          { key: 'last', label: detail.status === 'confirming' ? '提交时间' : '最近尝试', children: recognitionTime(detail.lastAttemptAt) },
          { key: 'done', label: '识别时间', children: recognitionTime(detail.recognizedAt) },
          { key: 'task', label: '最近处理任务', children: detail.lastTaskId ?? '-' },
        ]} />
      </>}
    </Drawer>
    {manualRecord && <ManualRecognitionDrawer
      route={route + '/records/' + encodeURIComponent(manualRecord.jellyfinItemId) + '/identify'}
      sourceName={manualRecord.sourceName} onClose={() => setManualRecord(undefined)}
      onQueued={manualQueued} />}
  </>;
}

/** 已识别条目的详情顶部海报与核心摘要区，支持点击放大预览、手动上传/更换海报与降级占位。 */
function RecognizedDetailHero({ libraryId, mediaType, record, uploading, disabled, onUploadPoster }: {
  libraryId: string;
  mediaType: MediaLibrary['mediaType'];
  record: RecognitionRecord;
  uploading: boolean;
  disabled: boolean;
  onUploadPoster: () => void;
}) {
  const [poster, setPoster] = useState<{ status: 'loading' } | { status: 'loaded'; url: string } | { status: 'missing' } | { status: 'error' }>({
    status: 'loading',
  });
  const version = record.lastAttemptAt ?? record.recognizedAt;
  const fallbackFailed = record.extra?.metadata?.posterStatus === 'failed';

  useEffect(() => {
    const controller = new AbortController();
    let objectUrl: string | null = null;
    fetchRecognitionPoster(libraryId, record.jellyfinItemId, version, controller.signal)
      .then(result => {
        if (controller.signal.aborted || result.status === 'redirecting') return;
        if (result.status === 'loaded') {
          objectUrl = URL.createObjectURL(result.blob);
          setPoster({ status: 'loaded', url: objectUrl });
        } else {
          setPoster({ status: result.status });
        }
      })
      .catch(() => {
        if (!controller.signal.aborted) setPoster({ status: 'error' });
      });
    return () => {
      controller.abort();
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [libraryId, record.jellyfinItemId, version]);

  const title = mediaName(record);
  const year = record.selectedCandidate?.year ?? record.parsedYear;
  const typeText = mediaType === 'movie' ? '电影' : '剧集';
  const metaLine = [year, typeText].filter(Boolean).join(' · ');
  const providerText = record.selectedCandidate
    ? Object.entries(record.selectedCandidate.providerIds).map(([provider, id]) => `${provider} ${id}`).join(' · ')
    : '';
  const methodText = record.matchMethod ? matchMethods[record.matchMethod] : '';

  return (
    <div className={styles.detailHero}>
      <div className={styles.detailPosterBox}>
        {poster.status === 'loading' && (
          <div className={styles.detailPosterLoading} aria-label="正在加载海报">
            <Spin size="small" />
          </div>
        )}
        {poster.status === 'loaded' && (
          <Image
            className={styles.detailPosterImage}
            src={poster.url}
            alt={`${title} 海报`}
            width="100%"
            height="100%"
            preview
          />
        )}
        {(poster.status === 'missing' || poster.status === 'error') && (
          <span className={fallbackFailed ? styles.detailPosterFailed : styles.detailPosterFallback} aria-hidden="true">
            <PictureOutlined />
            <span>{fallbackFailed ? '海报写入失败' : poster.status === 'missing' ? '暂无海报' : '海报加载失败'}</span>
          </span>
        )}
      </div>
      <div className={styles.detailHeroMeta}>
        <div className={styles.detailHeroTitle}>
          <strong>{title}</strong>
          <RecordStatus record={record} />
        </div>
        {metaLine && <span className={styles.detailHeroSub}>{metaLine}</span>}
        {providerText && <span className={styles.detailHeroSub}>外部标识：{providerText}</span>}
        {methodText && <span className={styles.detailHeroSub}>判定方式：{methodText}</span>}
        <div className={styles.detailHeroActions}>
          <Button
            size="small"
            icon={<UploadOutlined />}
            loading={uploading}
            disabled={disabled}
            onClick={onUploadPoster}
          >
            {poster.status === 'loaded' ? '更换海报' : '上传海报'}
          </Button>
        </div>
      </div>
    </div>
  );
}

/** 展示识别状态的统一标签。 */
function RecordStatus({ record }: { record: RecognitionRecord }) {
  return <Tag color={record.status === 'recognized' ? 'success' : record.status === 'retry' ? 'warning' :
    record.status === 'confirming' ? 'purple' : record.status === 'processing' ? 'processing' : undefined}>{recordStatus[record.status]}</Tag>;
}

/** 桌面表格在窄屏按记录折叠成单列卡片。 */
function RecordsTable({ items, mediaType, busy, repairingItemId, deletingItemId, onOpen, onIdentify, onRepairEpisodes, onDelete }: {
  items: RecognitionRecord[];
  mediaType: MediaLibrary['mediaType'];
  busy: boolean;
  repairingItemId: string | null;
  deletingItemId: string | null;
  onOpen: (record: RecognitionRecord) => void;
  onIdentify: (record: RecognitionRecord) => void;
  onRepairEpisodes: (record: RecognitionRecord) => void;
  onDelete: (record: RecognitionRecord) => void;
}) {
  return <table className={styles.records}>
    <thead><tr><th scope="col">媒体</th><th scope="col">匹配结果</th><th scope="col">状态</th><th scope="col">操作</th></tr></thead>
    <tbody>{items.map(record => {
      const inProgress = record.status === 'processing' || record.status === 'confirming';
      const title = mediaName(record);
      const deleting = deletingItemId === record.jellyfinItemId;
      const deleteDisabled = busy || inProgress || (deletingItemId !== null && !deleting) || repairingItemId !== null;
      return <tr key={record.jellyfinItemId}>
        <th scope="row">{record.sourceName || title}</th>
        <td>{record.selectedCandidate ? [record.selectedCandidate.name, record.selectedCandidate.year].filter(Boolean).join(' · ') :
          record.message || (record.parsedName ? [record.parsedName, record.parsedYear].filter(Boolean).join(' · ') : '-')}</td>
        <td><RecordStatus record={record} /></td>
        <td className={styles.recordAction}>
          {(record.status === 'retry' || record.status === 'recognized') &&
            <Button type="link" size="small" onClick={() => onIdentify(record)}>识别</Button>}
          {mediaType === 'series' && record.status !== 'removed' &&
            <Button
              type="link"
              size="small"
              loading={repairingItemId === record.jellyfinItemId}
              disabled={busy || deletingItemId !== null || (repairingItemId !== null && repairingItemId !== record.jellyfinItemId)}
              onClick={() => onRepairEpisodes(record)}
            >
              纠正集号
            </Button>}
          <Button type="link" size="small" onClick={() => onOpen(record)}>查看详情</Button>
          {!inProgress && (
            <Popconfirm
              title={record.status === 'removed' ? `确认删除《${title}》的历史记录？` : `确认删除《${title}》？`}
              description={record.status === 'removed'
                ? '仅物理删除本条已移除的识别记录，不影响媒体文件。'
                : '将联动删除关联的 qBittorrent 种子及本地文件、Jellyfin 媒体条目，并移除本条识别记录，操作不可恢复。'}
              okText="确认删除"
              okButtonProps={{ danger: true }}
              cancelText="取消"
              disabled={deleteDisabled}
              onConfirm={() => onDelete(record)}
            >
              <Button type="link" size="small" danger loading={deleting} disabled={deleteDisabled}>删除</Button>
            </Popconfirm>
          )}
        </td>
      </tr>;
    })}</tbody>
  </table>;
}

/** 编辑媒体识别业务参数（刷新等待秒数），定时检查调度统一收口至「定时任务」管理。 */
function SettingsDialog({ onClose, onSaved }: { onClose: () => void; onSaved: (settings: RecognitionSettings) => void }) {
  const [form] = Form.useForm<{ refreshWaitSeconds: number }>();
  const [loaded, setLoaded] = useState<RecognitionSettings>();
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    const controller = new AbortController();
    recognitionRequest<RecognitionSettings>('settings', { signal: controller.signal }).then(result => {
      if (!result || controller.signal.aborted) return;
      form.setFieldsValue({ refreshWaitSeconds: result.refreshWaitSeconds });
      setLoaded(result);
    }).catch(error => { if (!controller.signal.aborted) setError(failureText(error)); });
    return () => controller.abort();
  }, [form]);

  /** 保存设置，校验失败时在当前对话框保留输入。 */
  async function save(values: { refreshWaitSeconds: number }) {
    setSaving(true);
    setError('');
    try {
      const saved = await recognitionRequest<RecognitionSettings>('settings', {
        method: 'PUT',
        body: { refreshWaitSeconds: values.refreshWaitSeconds },
      });
      if (saved) {
        onSaved({
          ...saved,
          scheduledCheckEnabled: loaded?.scheduledCheckEnabled ?? saved.scheduledCheckEnabled,
          scheduledCheckCron: loaded?.scheduledCheckCron ?? saved.scheduledCheckCron,
        });
      }
    } catch (error) { setError(failureText(error)); }
    finally { setSaving(false); }
  }

  const ready = Boolean(loaded);

  return <Modal open title="媒体识别设置" okText="保存" cancelText="取消" confirmLoading={saving}
    okButtonProps={{ disabled: !ready }} onOk={() => form.submit()} onCancel={onClose}>
    {error && <Alert className={styles.modalAlert} type="error" showIcon title={error} />}
    {!ready && !error && <Spin aria-label="读取媒体识别设置" />}
    <Form form={form} layout="vertical" disabled={!ready || saving} onFinish={save} hidden={!ready}>
      <Form.Item name="refreshWaitSeconds" label="刷新后等待时间（秒）" extra="用于下载完成通知触发的媒体库刷新，默认 30 秒。"
        rules={[{ type: 'integer', min: 0, max: 3600, required: true, message: '请输入 0 至 3600 秒的整数' }]}>
        <InputNumber min={0} max={3600} precision={0} />
      </Form.Item>
      {loaded && (
        <div className={styles.scheduleNoticeBox}>
          <div className={styles.scheduleNoticeHeader}>
            <strong>后台定时检查</strong>
            <Tag color={loaded.scheduledCheckEnabled ? 'green' : undefined}>
              {loaded.scheduledCheckEnabled
                ? `已开启 · ${loaded.scheduledCheckCron ?? `每 ${loaded.scheduledCheckIntervalMinutes} 分钟`}`
                : '已关闭'}
            </Tag>
          </div>
          <p className={styles.scheduleNoticeDesc}>定时检查开关与 Cron 计划已统一收口至「定时任务」管理。</p>
          <Link href="/admin/scheduled-tasks" onClick={onClose}>前往定时任务管理</Link>
        </div>
      )}
    </Form>
  </Modal>;
}

/** 展示完成通知结果，包含保存目录未命中媒体库等原因。 */
function CompletionDialog({ onClose }: { onClose: () => void }) {
  const [items, setItems] = useState<CompletionRecord[]>();
  const [error, setError] = useState('');
  const [page, setPage] = useState(1);
  const historyPageSize = 8;
  useEffect(() => {
    const controller = new AbortController();
    recognitionRequest<{ items: CompletionRecord[] }>('completions', { signal: controller.signal }).then(result => {
      if (result && !controller.signal.aborted) setItems(result.items);
    }).catch(error => { if (!controller.signal.aborted) setError(failureText(error)); });
    return () => controller.abort();
  }, []);

  return <Modal open title="完成通知记录" width={680} footer={null} onCancel={onClose}>
    {error && <Alert className={styles.modalAlert} type="error" showIcon title={error} />}
    {items?.length ? <>
      <ul className={styles.history}>
        {items.slice((page - 1) * historyPageSize, page * historyPageSize).map(item =>
          <li key={item.id} className={styles.historyItem}>
            <div>
              <strong>{item.contentPath || item.savePath || item.torrentHash}</strong>
              <p>{recognitionTime(item.finishedAt)}</p>
              {item.message && <p>{item.message}</p>}
            </div>
            <Tag color={item.status === 'completed' ? 'success' : item.status === 'failed' ? 'error' : 'warning'}>{completionStatus[item.status]}</Tag>
          </li>)}
      </ul>
      {items.length > historyPageSize && <Pagination className={styles.pagination} current={page} pageSize={historyPageSize}
        total={items.length} responsive showSizeChanger={false} onChange={setPage} />}
    </> : items ? <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="暂无完成通知记录" /> :
      !error && <Spin aria-label="读取完成通知记录" />}
  </Modal>;
}
