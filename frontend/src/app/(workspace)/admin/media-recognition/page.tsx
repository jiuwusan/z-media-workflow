'use client';

import { AppstoreOutlined, ClockCircleOutlined, DeleteOutlined, HistoryOutlined, MoreOutlined, PictureOutlined, PlaySquareOutlined, ReloadOutlined, SearchOutlined, SettingOutlined, UnorderedListOutlined, UploadOutlined, VideoCameraOutlined } from '@ant-design/icons';
import { Alert, Button, Descriptions, Drawer, Dropdown, Empty, Form, Image, Input, InputNumber, Modal, Pagination, Popconfirm, Segmented, Select, Skeleton, Space, Spin, Tag } from 'antd';
import type { MenuProps } from 'antd';
import Link from 'next/link';
import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import type { ChangeEvent, ReactNode } from 'react';
import { failureText, fetchRecognitionPoster, posterUploadAccept, recognitionPosterUrl, recognitionRequest, recognitionTime, uploadRecognitionPoster } from './media-recognition-api';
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
  nameOnly: '单候选，片名完全匹配', yearOnly: '单候选，年份完全匹配', manual: '手动确认', rss_desc: 'RSS 简介兜底', av_code: '番号精确匹配',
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
const recordRibbonClass: Record<RecognitionRecord['status'], string> = {
  recognized: styles.wallRibbonRecognized,
  retry: styles.wallRibbonRetry,
  confirming: styles.wallRibbonConfirming,
  processing: styles.wallRibbonProcessing,
  pending: styles.wallRibbonPending,
  removed: styles.wallRibbonRemoved,
};

const completionStatus = { completed: '已完成', skipped: '已跳过', failed: '处理失败' };
type RecordViewMode = 'poster' | 'list';
const viewModeStorageKey = 'z-media-workflow:recognition-view';
const viewModeListeners = new Set<() => void>();

/** 读取持久化在 localStorage 中的识别记录视图偏好，默认展示海报墙。 */
function readRecognitionViewMode(): RecordViewMode {
  if (typeof window === 'undefined') return 'poster';
  try {
    return window.localStorage.getItem(viewModeStorageKey) === 'list' ? 'list' : 'poster';
  } catch {
    return 'poster';
  }
}

/** 订阅视图偏好变更，同时响应当前页切换与其他标签页的 storage 同步。 */
function subscribeRecognitionViewMode(listener: () => void): () => void {
  viewModeListeners.add(listener);
  if (typeof window === 'undefined') return () => { viewModeListeners.delete(listener); };
  const onStorage = (event: StorageEvent) => {
    if (event.key === null || event.key === viewModeStorageKey) listener();
  };
  window.addEventListener('storage', onStorage);
  return () => {
    viewModeListeners.delete(listener);
    window.removeEventListener('storage', onStorage);
  };
}

/** 更新并持久化识别记录视图模式。 */
function setRecognitionViewMode(mode: RecordViewMode) {
  if (typeof window !== 'undefined') {
    try {
      window.localStorage.setItem(viewModeStorageKey, mode);
    } catch { /* 隐私模式或存储受限时仍允许当前会话内切换视图 */ }
  }
  for (const listener of viewModeListeners) listener();
}

/** 从已有识别结果优先取得作品的显示名称。 */
function mediaName(record: RecognitionRecord): string {
  return record.selectedCandidate?.name || record.parsedName || record.sourceName || '名称未知';
}

/** 拆分媒体库主名称（VirtualFolders）与补充显示标题（MediaFolders），两者相同或标题缺失时自动去重。 */
function libraryLabelParts(item: MediaLibrary): { primary: string; secondary: string | null } {
  const primary = item.name.trim() || item.name;
  const secondary = item.title?.trim() || '';
  return {
    primary,
    secondary: secondary && secondary !== primary ? secondary : null,
  };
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

  const useSegmented = Boolean(libraries && libraries.length > 0 && libraries.length <= 5);
  const selectOptions = libraries?.map(item => {
    const { primary, secondary } = libraryLabelParts(item);
    return {
      value: item.id,
      label: secondary ? `${primary} ${secondary}` : primary,
    };
  });
  const selectControl = <Select aria-label="媒体库"
    className={useSegmented ? `${styles.librarySelect} ${styles.librarySelectMobileOnly}` : styles.librarySelect}
    value={libraryId} onChange={setLibraryId} loading={!libraries && !error} placeholder="选择媒体库"
    disabled={!libraries?.length} options={selectOptions} />;
  const selector = useSegmented && libraries ? (
    <div className={styles.librarySwitcher}>
      <Segmented<string>
        aria-label="媒体库"
        className={styles.librarySegmented}
        value={libraryId}
        onChange={setLibraryId}
        options={libraries.map(item => {
          const { primary, secondary } = libraryLabelParts(item);
          return {
            value: item.id,
            icon: item.mediaType === 'movie'
              ? <VideoCameraOutlined aria-hidden="true" />
              : <PlaySquareOutlined aria-hidden="true" />,
            label: secondary ? (
              <span className={styles.libraryOption}>
                <span>{primary}</span>
                <span className={styles.libraryOptionType}>{secondary}</span>
              </span>
            ) : primary,
          };
        })}
      />
      {selectControl}
    </div>
  ) : selectControl;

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
        <div className={styles.controls}>
          {selector}
          <Space className={styles.controlActions} wrap>
            <Button type="primary" icon={<SearchOutlined />} disabled>主动检查</Button>
          </Space>
        </div>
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
  const viewMode = useSyncExternalStore<RecordViewMode>(
    subscribeRecognitionViewMode,
    readRecognitionViewMode,
    () => 'poster',
  );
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
        <Space className={styles.controlActions} wrap>
          <Button type="primary" icon={<SearchOutlined />} onClick={() => void startCheck()} disabled={busy} loading={starting}>主动检查</Button>
          <Button icon={<ReloadOutlined />} onClick={() => setReload(value => value + 1)}>刷新</Button>
        </Space>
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
        <Segmented<RecordViewMode>
          aria-label="识别记录视图"
          className={styles.viewSwitcher}
          value={viewMode}
          onChange={setRecognitionViewMode}
          options={[
            { value: 'poster', icon: <AppstoreOutlined aria-hidden="true" />, label: '海报墙' },
            { value: 'list', icon: <UnorderedListOutlined aria-hidden="true" />, label: '列表' },
          ]}
        />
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
        {recordResult.items.length ? (
          viewMode === 'poster' ? <RecordsPosterGrid
            libraryId={libraryId}
            items={recordResult.items}
            mediaType={mediaType}
            busy={busy}
            repairingItemId={repairingItemId}
            deletingItemId={deletingItemId}
            onOpen={record => { setPosterFeedback(null); setDetail(record); }}
            onIdentify={setManualRecord}
            onRepairEpisodes={record => { void repairSeriesEpisodes(record); }}
            onDelete={record => { void deleteRecord(record); }}
          /> : <RecordsTable
            items={recordResult.items}
            mediaType={mediaType}
            busy={busy}
            repairingItemId={repairingItemId}
            deletingItemId={deletingItemId}
            onOpen={record => { setPosterFeedback(null); setDetail(record); }}
            onIdentify={setManualRecord}
            onRepairEpisodes={record => { void repairSeriesEpisodes(record); }}
            onDelete={record => { void deleteRecord(record); }}
          />
        ) :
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

/** 桌面表格在窄屏按记录折叠成单列卡片，纯文字展示且不请求海报。 */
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

/** 识别记录紧凑海报墙视图：按屏幕宽度自适应列数，仅已识别且非已知海报失败的卡片懒加载缩略图。 */
function RecordsPosterGrid({ libraryId, items, mediaType, busy, repairingItemId, deletingItemId, onOpen, onIdentify, onRepairEpisodes, onDelete }: {
  libraryId: string;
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
  const [confirmDelete, setConfirmDelete] = useState<RecognitionRecord | null>(null);
  const confirmTitle = confirmDelete ? mediaName(confirmDelete) : '';
  const confirmDeleting = Boolean(confirmDelete && deletingItemId === confirmDelete.jellyfinItemId);

  return <>
    <div className={styles.wallGrid}>
      {items.map(record => (
        <RecordPosterCard
          key={record.jellyfinItemId}
          libraryId={libraryId}
          record={record}
          mediaType={mediaType}
          busy={busy}
          repairingItemId={repairingItemId}
          deletingItemId={deletingItemId}
          onOpen={onOpen}
          onIdentify={onIdentify}
          onRepairEpisodes={onRepairEpisodes}
          onRequestDelete={setConfirmDelete}
        />
      ))}
    </div>
    <Modal
      open={Boolean(confirmDelete)}
      title={confirmDelete?.status === 'removed' ? `确认删除《${confirmTitle}》的历史记录？` : `确认删除《${confirmTitle}》？`}
      okText="确认删除"
      okButtonProps={{ danger: true }}
      cancelText="取消"
      confirmLoading={confirmDeleting}
      onCancel={() => { if (!confirmDeleting) setConfirmDelete(null); }}
      onOk={() => {
        if (!confirmDelete) return;
        const target = confirmDelete;
        setConfirmDelete(null);
        onDelete(target);
      }}
    >
      <p className={styles.muted}>
        {confirmDelete?.status === 'removed'
          ? '仅物理删除本条已移除的识别记录，不影响媒体文件。'
          : '将联动删除关联的 qBittorrent 种子及本地文件、Jellyfin 媒体条目，并移除本条识别记录，操作不可恢复。'}
      </p>
    </Modal>
  </>;
}

/** 单张紧凑海报墙卡片：已识别正常条目懒加载缩略图并支持放大预览高清图，缺图/失败占位点击直达详情抽屉。 */
function RecordPosterCard({ libraryId, record, mediaType, busy, repairingItemId, deletingItemId, onOpen, onIdentify, onRepairEpisodes, onRequestDelete }: {
  libraryId: string;
  record: RecognitionRecord;
  mediaType: MediaLibrary['mediaType'];
  busy: boolean;
  repairingItemId: string | null;
  deletingItemId: string | null;
  onOpen: (record: RecognitionRecord) => void;
  onIdentify: (record: RecognitionRecord) => void;
  onRepairEpisodes: (record: RecognitionRecord) => void;
  onRequestDelete: (record: RecognitionRecord) => void;
}) {
  const title = mediaName(record);
  const year = record.selectedCandidate?.year ?? record.parsedYear;
  const version = record.lastAttemptAt ?? record.recognizedAt;
  const posterKey = `${record.jellyfinItemId}:${version ?? ''}`;
  const [failedPosterKey, setFailedPosterKey] = useState<string | null>(null);

  const isRecognized = record.status === 'recognized';
  const fallbackFailed = isRecognized && record.extra?.metadata?.posterStatus === 'failed';
  const canLoadPoster = isRecognized && !fallbackFailed && failedPosterKey !== posterKey;
  const thumbUrl = canLoadPoster ? recognitionPosterUrl(libraryId, record.jellyfinItemId, version, 'thumb') : '';
  const detailUrl = canLoadPoster ? recognitionPosterUrl(libraryId, record.jellyfinItemId, version, 'detail') : '';

  const subtitle = record.sourceName && record.sourceName !== title
    ? record.sourceName
    : (record.message || record.sourceName || '-');

  const inProgress = record.status === 'processing' || record.status === 'confirming';
  const canIdentify = record.status === 'retry' || record.status === 'recognized';
  const canRepair = mediaType === 'series' && record.status !== 'removed';
  const canDelete = !inProgress;
  const repairing = repairingItemId === record.jellyfinItemId;
  const deleting = deletingItemId === record.jellyfinItemId;
  const repairDisabled = busy || deletingItemId !== null || (repairingItemId !== null && !repairing);
  const deleteDisabled = busy || inProgress || (deletingItemId !== null && !deleting) || repairingItemId !== null;

  const menuItems: MenuProps['items'] = [
    ...(canRepair ? [{
      key: 'repair',
      label: repairing ? '正在纠正集号…' : '纠正集号',
      disabled: repairDisabled,
      onClick: () => onRepairEpisodes(record),
    }] : []),
    ...(canDelete ? [{
      key: 'delete',
      label: deleting ? '正在删除…' : '删除',
      danger: true,
      disabled: deleteDisabled,
      onClick: () => onRequestDelete(record),
    }] : []),
  ];

  return (
    <article className={styles.wallCard}>
      <div className={styles.wallPosterBox}>
        {canLoadPoster ? (
          <Image
            key={posterKey}
            className={styles.wallPosterImage}
            src={thumbUrl}
            alt={`${title} 海报`}
            width="100%"
            height="100%"
            loading="lazy"
            preview={{ src: detailUrl }}
            onError={() => setFailedPosterKey(posterKey)}
          />
        ) : (
          <button
            type="button"
            className={fallbackFailed ? styles.wallPosterFailed : styles.wallPosterPlaceholder}
            onClick={() => onOpen(record)}
            title={isRecognized ? '点击打开详情上传海报' : '点击查看识别详情'}
          >
            <PictureOutlined aria-hidden="true" />
            <span>
              {fallbackFailed
                ? '海报写入失败'
                : isRecognized
                  ? '暂无海报'
                  : recordStatus[record.status]}
            </span>
            {isRecognized && <small>点击上传海报</small>}
          </button>
        )}
        <span className={`${styles.wallRibbon} ${recordRibbonClass[record.status]}`}>
          {recordStatus[record.status]}
        </span>
        {year && <span className={styles.wallYearBadge}>{year}</span>}
      </div>

      <div className={styles.wallBody}>
        <button type="button" className={styles.wallTitleButton} title={title} onClick={() => onOpen(record)}>
          {title}
        </button>
        <p className={styles.wallSub} title={subtitle}>{subtitle}</p>
      </div>

      <div className={styles.wallFooter}>
        <div className={styles.wallFooterMain}>
          <Button type="link" size="small" className={styles.wallActionButton} onClick={() => onOpen(record)}>详情</Button>
          {canIdentify && (
            <Button type="link" size="small" className={styles.wallActionButton} onClick={() => onIdentify(record)}>识别</Button>
          )}
        </div>
        {menuItems.length > 0 && (
          <Dropdown menu={{ items: menuItems }} trigger={['click']} placement="bottomRight">
            <Button
              type="text"
              size="small"
              className={styles.wallMoreButton}
              icon={<MoreOutlined />}
              loading={repairing || deleting}
              aria-label={`更多操作：${title}`}
            />
          </Dropdown>
        )}
      </div>
    </article>
  );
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
