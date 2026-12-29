'use client';

import { EditOutlined, ExclamationCircleOutlined, EyeOutlined, ReloadOutlined, SaveOutlined, ScheduleOutlined, SearchOutlined } from '@ant-design/icons';
import { Alert, Button, Checkbox, Collapse, Descriptions, Drawer, Form, Input, InputNumber, List, Modal, Popconfirm, Progress, Segmented, Select, Space, Spin, Switch, Table, Tabs, Tag, Tooltip } from 'antd';
import Link from 'next/link';
import { useCallback, useEffect, useRef, useState } from 'react';
import { scheduledTasksRequest } from '../scheduled-tasks/scheduled-tasks-api';
import type { ScheduledTaskItem, ScheduledTaskOverview } from '../scheduled-tasks/scheduled-tasks-api';
import { downloadDate, downloadEpisodes, downloadRequest, downloadTime, estimatedCleanupDate, formatBlockedWords, formatDownloadPercent, formatReleaseYear, formatSeasons, isMovieCollectionYear, matchesReleaseYearKeyword, mediaTitleParts, normalizeBlockedWordList, parseBlockedWords } from './rss-download-api';
import type { ActiveDownloadItem, ActiveDownloadsResponse, BlockMediaResult, DeleteMediaResult, DownloadConfigForm, DownloadConfigFormValues, DownloadFile, DownloadMedia, DownloadMediaDetail, DownloadOption, DownloadPreferenceInput, DownloadPreferences, DownloadPreview, DownloadRecord, DownloadSources, FollowMediaResult, MediaRetentionResult, UnblockMediaResult } from './rss-download-api';
import { RssActiveDownloads } from './rss-active-downloads';
import { parameterKey, parameterPreferences, RssMediaParameters } from './rss-media-parameters';
import type { ParameterEdits } from './rss-media-parameters';
import { RssDownloadNotifications } from './rss-download-notifications';
import styles from './rss-downloads.module.css';

const previewStatus = {
  matched: '匹配', candidate: '待追更', filtered: '已过滤', blocked: '已屏蔽', needs_review: '待确认', duplicate: '重复',
  category_unavailable: '分类不可用', deferred: '等待整季', analysis_error: '识别失败',
};
const downloadStatus = { candidate: '待追更', pending: '待添加', submitting: '待确认添加', added: '已添加',
  downloading: '下载中', completed: '已下载完成', needs_review: '待核对', failed: '失败', skipped: '已跳过' };
const replacementStatus = { waiting: '待核对', review: '需人工核对', verified: '整季已核对', retained: '保留', deleting: '正在清理', removed: '任务已移除', failed: '清理失败' };
type MediaRecords = { media: DownloadMediaDetail; items: DownloadRecord[]; loading: boolean; error?: string };
type PendingImport = { torrentHash: string; category: string; type: 'episode' | 'season' | 'movie'; message?: string };
type MediaTypeFilter = 'all' | 'series' | 'variety' | 'movie';

/** 提取可展示的错误消息。 */
function failureMessage(error: unknown): string {
  return error instanceof Error ? error.message : '操作未完成，请重试';
}

/** 只读取配置页负责维护的字段，便于单独保存媒体参数。 */
function downloadConfig(settings: DownloadPreferences): DownloadConfigForm {
  const { blockedWords, episodeCategory, seasonCategory, scanIntervalMinutes, queueAddIntervalSeconds } = settings;
  return {
    blockedWords, episodeCategory, seasonCategory,
    movieCategory: settings.movieCategory ?? null,
    scanIntervalMinutes, queueAddIntervalSeconds,
    syncFallbackEnabled: settings.syncFallbackEnabled ?? false,
    excludeExtraVideos: settings.excludeExtraVideos ?? true,
    minReleaseYear: settings.minReleaseYear === undefined ? 1995 : settings.minReleaseYear,
    minReleaseYearApplyToMovies: settings.minReleaseYearApplyToMovies ?? false,
    varietyMode: settings.varietyMode ?? 'candidate',
    retentionCleanupEnabled: settings.retentionCleanupEnabled ?? false,
    retentionDays: settings.retentionDays ?? 60,
    retentionCheckTime: settings.retentionCheckTime ?? '03:00',
  };
}

/** 将配置转为配置页表单值，屏蔽词拆分为标签数组以便增删。 */
function downloadConfigFormValues(settings: DownloadPreferences): DownloadConfigFormValues {
  const { blockedWords, ...rest } = downloadConfig(settings);
  return { ...rest, blockedWords: parseBlockedWords(blockedWords) };
}

/** 标签式屏蔽词输入：回车、失焦或多行粘贴均自动拆分为去重标签，保留词内空格与大小写。 */
function BlockedWordsInput({
  id, value = [], onChange, disabled,
}: {
  id?: string;
  value?: string[];
  onChange?: (next: string[]) => void;
  disabled?: boolean;
}) {
  const [draft, setDraft] = useState('');

  const commit = (raw: string) => {
    const next = normalizeBlockedWordList([...value, raw]);
    setDraft('');
    if (next.length !== value.length || next.some((item, index) => item !== value[index])) {
      onChange?.(next);
    }
  };

  return (
    <Select<string[]>
      id={id}
      mode="tags"
      open={false}
      suffixIcon={null}
      allowClear
      disabled={disabled}
      value={value}
      searchValue={draft}
      tokenSeparators={['\r', '\n']}
      placeholder="输入屏蔽词后按回车添加，支持多行粘贴"
      onSearch={text => {
        if (/[\r\n]/u.test(text)) commit(text);
        else setDraft(text);
      }}
      onChange={next => {
        const normalized = normalizeBlockedWordList(next);
        setDraft('');
        onChange?.(normalized);
      }}
      onInputKeyDown={event => {
        // 避免中文输入法选词确认回车时误将拼音提交为屏蔽词。
        if (event.key === 'Enter' && !event.nativeEvent.isComposing) {
          event.preventDefault();
          if (draft.trim()) commit(draft);
        }
      }}
      onBlur={() => {
        if (draft.trim()) commit(draft);
      }}
    />
  );
}

/** 配置 RSS 下载，查看只读预览和后台队列。 */
export default function RssDownloadPage() {
  const [form] = Form.useForm<DownloadConfigFormValues>();
  const blockedWordsDraft = Form.useWatch('blockedWords', form);
  const minReleaseYearDraft = Form.useWatch('minReleaseYear', form);
  const [activeTab, setActiveTab] = useState('active');
  const [activeData, setActiveData] = useState<ActiveDownloadsResponse>();
  const [loadingActive, setLoadingActive] = useState(true);
  const [refreshingActive, setRefreshingActive] = useState(false);
  const [activeError, setActiveError] = useState('');
  const [autoRefreshActive, setAutoRefreshActive] = useState(true);
  const activeRequest = useRef(0);
  const activeInFlight = useRef(false);
  const [settings, setSettings] = useState<DownloadPreferences>();
  const [rssScheduleTasks, setRssScheduleTasks] = useState<ScheduledTaskItem[]>([]);
  const [parameterEdits, setParameterEdits] = useState<ParameterEdits>({});
  const [sources, setSources] = useState<DownloadSources>();
  const [preview, setPreview] = useState<DownloadPreview[]>();
  const [previewOpen, setPreviewOpen] = useState(false);
  const [previewError, setPreviewError] = useState('');
  const [mediaItems, setMediaItems] = useState<DownloadMedia[]>([]);
  const [mediaTypeFilter, setMediaTypeFilter] = useState<MediaTypeFilter>('all');
  const [mediaKeyword, setMediaKeyword] = useState('');
  const [mediaPage, setMediaPage] = useState(1);
  const [loadingMedia, setLoadingMedia] = useState(true);
  const [mediaError, setMediaError] = useState('');
  const [mediaNotice, setMediaNotice] = useState<{ type: 'success' | 'warning'; text: string }>();
  const [mediaBusyId, setMediaBusyId] = useState('');
  const [mediaRecords, setMediaRecords] = useState<MediaRecords>();
  const selectedMedia = useRef<DownloadMedia | null>(null);
  const recordRequest = useRef(0);
  const [editMediaForm] = Form.useForm<{ nameZh?: string; name?: string; releaseYear?: string; seasonNumber?: string }>();
  const [editMediaOpen, setEditMediaOpen] = useState(false);
  const [editMediaSaving, setEditMediaSaving] = useState(false);
  const [editMediaError, setEditMediaError] = useState('');
  const [error, setError] = useState('');
  const [sourcesError, setSourcesError] = useState('');
  const [message, setMessage] = useState('');
  const [saving, setSaving] = useState(false);
  const [previewing, setPreviewing] = useState(false);
  const [retryId, setRetryId] = useState('');
  const [recheckId, setRecheckId] = useState('');
  const [files, setFiles] = useState<{ id: string; title: string; items?: DownloadFile[]; error?: string }>();
  const [inspectOpen, setInspectOpen] = useState(false);
  const [inspectTitle, setInspectTitle] = useState('');
  const [inspecting, setInspecting] = useState(false);
  const [inspectMessage, setInspectMessage] = useState<{ type: 'success' | 'warning' | 'error'; text: string }>();
  const [pendingOpen, setPendingOpen] = useState(false);
  const [pending, setPending] = useState<PendingImport[]>([]);
  const [pendingBusy, setPendingBusy] = useState(false);
  const [pendingError, setPendingError] = useState('');

  /** 按需查询待导入手动种子，也可重新核对指定任务。 */
  async function readPending(hash?: string) {
    setPendingBusy(true);
    setPendingError('');
    try {
      if (hash) await downloadRequest('/manual/' + hash + '/recheck', 'POST', {});
      const result = await downloadRequest<{ items: PendingImport[] }>('/manual/pending');
      setPending(result?.items ?? []);
      if (hash) await loadMedia();
    } catch (error) {
      setPendingError(failureMessage(error));
    } finally {
      setPendingBusy(false);
    }
  }

  /** 分别加载本地偏好、上游选项与关联的定时任务状态，qBittorrent 离线时仍能关闭自动下载。 */
  const loadSettings = useCallback(async () => {
    setError('');
    setSourcesError('');
    const [preferences, available, scheduled] = await Promise.allSettled([
      downloadRequest<DownloadPreferences>('/preferences'),
      downloadRequest<DownloadSources>('/sources'),
      scheduledTasksRequest<ScheduledTaskOverview>(''),
    ]);
    if (preferences.status === 'fulfilled' && preferences.value) {
      setSettings(preferences.value);
      if (!form.isFieldsTouched()) form.setFieldsValue(downloadConfigFormValues(preferences.value));
    } else if (preferences.status === 'rejected') setError(failureMessage(preferences.reason));
    if (available.status === 'fulfilled' && available.value) setSources(available.value);
    else if (available.status === 'rejected') setSourcesError(failureMessage(available.reason));
    if (scheduled.status === 'fulfilled' && scheduled.value) {
      setRssScheduleTasks(scheduled.value.tasks.filter(item => item.taskKey.startsWith('rss.')));
    }
  }, [form]);

  useEffect(() => { void loadSettings(); }, [loadSettings]);

  /** 提交一组偏好并回读最新值，调用方决定保留哪一页的草稿。 */
  async function savePreferences(input: DownloadPreferenceInput, success: string) {
    setError('');
    setMessage('');
    setSaving(true);
    try {
      const saved = await downloadRequest<DownloadPreferences>('/preferences', 'PUT', {
        ...input,
        episodeCategory: input.episodeCategory ?? null,
        seasonCategory: input.seasonCategory ?? null,
        movieCategory: input.movieCategory ?? null,
      });
      if (saved) {
        setSettings(saved);
        setMessage(success);
      }
      return saved;
    } catch (error) {
      if (error instanceof Error) setError(failureMessage(error));
    } finally { setSaving(false); }
  }

  /** 保存配置页的业务参数，启停总开关时同步刷新关联定时任务状态。 */
  async function saveConfig(enabled: boolean, useSavedValues = false) {
    if (!settings) return;
    let config: DownloadConfigForm | undefined;
    if (useSavedValues) {
      config = downloadConfig(settings);
    } else {
      const values = await form.validateFields().catch(() => undefined);
      if (!values) return;
      config = {
        ...downloadConfig(settings),
        ...values,
        minReleaseYear: values.minReleaseYear ?? null,
        minReleaseYearApplyToMovies: Boolean(values.minReleaseYearApplyToMovies),
        blockedWords: formatBlockedWords(values.blockedWords),
      };
    }
    const saved = await savePreferences({ ...config, selected: settings.selected, enabled }, '下载配置已保存');
    if (saved) {
      if (!useSavedValues) form.setFieldsValue(downloadConfigFormValues(saved));
      const scheduled = await scheduledTasksRequest<ScheduledTaskOverview>('').catch(() => undefined);
      if (scheduled) setRssScheduleTasks(scheduled.tasks.filter(item => item.taskKey.startsWith('rss.')));
    }
  }

  /** 保存参数启用状态和优先级，沿用已经保存的下载配置。 */
  async function saveMediaParameters() {
    if (!settings || Object.values(parameterEdits).some(edit => edit.priority === null)) return;
    const draft = parameterPreferences(settings.options, parameterEdits);
    const saved = await savePreferences({ ...downloadConfig(settings), ...draft, enabled: settings.enabled }, '媒体参数已保存');
    if (saved) setParameterEdits({});
  }

  /** 记录参数编辑，撤回到已保存值时移除对应草稿。 */
  function editMediaParameter(option: DownloadOption, change: ParameterEdits[string]) {
    const key = parameterKey(option);
    setParameterEdits(current => {
      const edit = { ...current[key], ...change };
      if (edit.enabled === option.enabled) delete edit.enabled;
      if (edit.priority === option.priority) delete edit.priority;
      if (Object.keys(edit).length) return { ...current, [key]: edit };
      const next = { ...current };
      delete next[key];
      return next;
    });
  }

  /** 合并两页草稿生成只读预览，自动下载关闭时仍可使用。 */
  async function runPreview() {
    if (!settings) return;
    if (Object.values(parameterEdits).some(edit => edit.priority === null)) {
      setError('请先填写媒体参数中已修改的优先级');
      return;
    }
    const values = await form.validateFields().catch(() => undefined);
    if (!values) return;
    setError('');
    setPreviewError('');
    setPreview(undefined);
    setPreviewOpen(true);
    setPreviewing(true);
    try {
      const result = await downloadRequest<{ items: DownloadPreview[] }>('/preview', 'POST', { preferences: {
        ...downloadConfig(settings),
        ...values,
        minReleaseYear: values.minReleaseYear ?? null,
        minReleaseYearApplyToMovies: Boolean(values.minReleaseYearApplyToMovies),
        blockedWords: formatBlockedWords(values.blockedWords),
        ...parameterPreferences(settings.options, parameterEdits), enabled: false,
        episodeCategory: values.episodeCategory ?? null,
        seasonCategory: values.seasonCategory ?? null,
        movieCategory: values.movieCategory ?? null,
      } });
      if (result) setPreview(result.items);
    } catch (error) {
      setPreviewError(failureMessage(error));
    } finally { setPreviewing(false); }
  }

  /** 读取活跃下载与待核对任务列表；静默轮询时不闪烁表格加载态且避免并发重叠请求。 */
  const loadActive = useCallback(async (options?: { silent?: boolean }) => {
    if (options?.silent && activeInFlight.current) return;
    const request = ++activeRequest.current;
    activeInFlight.current = true;
    if (!options?.silent) setRefreshingActive(true);
    try {
      const result = await downloadRequest<ActiveDownloadsResponse>('/active');
      if (result && request === activeRequest.current) {
        setActiveData(result);
        setActiveError('');
      }
    } catch (error) {
      if (request === activeRequest.current) setActiveError(failureMessage(error));
    } finally {
      if (request === activeRequest.current) {
        activeInFlight.current = false;
        setLoadingActive(false);
        setRefreshingActive(false);
      }
    }
  }, []);

  useEffect(() => { void loadActive(); }, [loadActive]);

  useEffect(() => {
    if (activeTab !== 'active' || !autoRefreshActive) return;
    const interval = window.setInterval(() => {
      if (document.visibilityState === 'visible') void loadActive({ silent: true });
    }, 5000);
    const onVisibilityChange = () => {
      if (document.visibilityState === 'visible') void loadActive({ silent: true });
    };
    document.addEventListener('visibilitychange', onVisibilityChange);
    return () => {
      window.clearInterval(interval);
      document.removeEventListener('visibilitychange', onVisibilityChange);
    };
  }, [activeTab, autoRefreshActive, loadActive]);

  /** 首次打开下载记录页和手动刷新时只请求媒体列表。 */
  const loadMedia = useCallback(async () => {
    setLoadingMedia(true);
    setMediaError('');
    try {
      const result = await downloadRequest<{ items: DownloadMedia[] }>('/media');
      if (result) setMediaItems(result.items);
    } catch (error) { setMediaError(failureMessage(error)); }
    finally { setLoadingMedia(false); }
  }, []);

  useEffect(() => { void loadMedia(); }, [loadMedia]);

  /** 打开或刷新指定媒体详情及下载记录，忽略关闭后返回或被新请求取代的结果。 */
  async function loadRecords(media: DownloadMedia) {
    const request = ++recordRequest.current;
    selectedMedia.current = media;
    setMediaRecords(current => ({
      media: current?.media.id === media.id ? { ...current.media, ...media } : media,
      items: current?.media.id === media.id ? current.items : [],
      loading: true,
    }));
    try {
      const result = await downloadRequest<{ media?: DownloadMediaDetail; items: DownloadRecord[] }>('/media/' + media.id + '/records');
      if (result && request === recordRequest.current) {
        const detail = result.media ?? media;
        selectedMedia.current = detail;
        setMediaRecords({ media: detail, items: result.items, loading: false });
      }
    } catch (error) {
      if (request === recordRequest.current) {
        setMediaRecords(current => current && { ...current, loading: false, error: failureMessage(error) });
      }
    } finally {
      if (request === recordRequest.current) setMediaRecords(current => current && (current.loading ? { ...current, loading: false } : current));
    }
  }

  /** 将待追更综艺转为追更中，批量将已收录候选晋升入队并持续自动追更。 */
  async function followMedia(media: DownloadMedia) {
    setMediaBusyId(media.id);
    setMediaError('');
    setMediaNotice(undefined);
    try {
      const result = await downloadRequest<FollowMediaResult>('/media/' + media.id + '/follow', 'POST', {});
      if (result) {
        setMediaItems(current => current.map(item => item.id === media.id ? {
          ...item,
          status: result.media.status,
          statusUpdatedAt: result.media.statusUpdatedAt,
          cleanupNote: result.media.cleanupNote,
          isEnded: result.media.isEnded,
          endedAt: result.media.endedAt,
          candidateCount: 0,
        } : item));
        if (selectedMedia.current?.id === media.id) {
          void loadRecords(result.media);
        }
        const summary = result.queuedCount > 0
          ? result.skippedCount > 0
            ? `已开始追更（已按全季包优先入队 ${result.queuedCount} 条，跳过 ${result.skippedCount} 条冗余分集），后续新期将自动下载`
            : `已开始追更（已入队 ${result.queuedCount} 条下载任务），后续新期将自动下载`
          : '已开始追更，后续新期将自动下载';
        setMediaNotice({ type: 'success', text: summary });
        void loadActive({ silent: true });
      }
    } catch (error) {
      setMediaError(failureMessage(error));
    } finally {
      setMediaBusyId('');
    }
  }

  /** 切换单部剧季的永久保留状态并就地刷新列表行。 */
  async function toggleRetention(media: DownloadMedia, keepForever: boolean) {
    setMediaBusyId(media.id);
    setMediaError('');
    setMediaNotice(undefined);
    try {
      const updated = await downloadRequest<MediaRetentionResult>('/media/' + media.id + '/retention', 'PATCH', { keepForever });
      if (updated) {
        setMediaItems(current => current.map(item => item.id === media.id ? { ...item, ...updated } : item));
        setMediaNotice({ type: 'success', text: keepForever ? '已设为永久保留，将跳过到期自动清理' : '已取消永久保留' });
      }
    } catch (error) {
      setMediaError(failureMessage(error));
    } finally {
      setMediaBusyId('');
    }
  }

  /** 一键屏蔽剧季或重试清理残留任务，同步更新媒体状态与下载抽屉。 */
  async function blockMedia(media: DownloadMedia) {
    setMediaBusyId(media.id);
    setMediaError('');
    setMediaNotice(undefined);
    try {
      const result = await downloadRequest<BlockMediaResult>('/media/' + media.id + '/block', 'POST', {});
      if (result) {
        setMediaItems(current => current.map(item => item.id === media.id ? {
          ...item, status: result.status, statusUpdatedAt: result.statusUpdatedAt,
          isEnded: result.isEnded, endedAt: result.endedAt, cleanupNote: result.cleanupNote,
          candidateCount: 0,
        } : item));
        if (selectedMedia.current?.id === media.id) {
          if (result.remainingRecords === 0) closeRecords();
          else void loadRecords(media);
        }
        const summary = '已屏蔽（删除 ' + result.deletedRecords + ' 条记录、' + result.deletedTorrents + ' 个下载任务）';
        setMediaNotice(result.cleanupNote
          ? { type: 'warning', text: summary + '，提示：' + result.cleanupNote }
          : { type: 'success', text: summary });
        void loadActive({ silent: true });
      }
    } catch (error) {
      setMediaError(failureMessage(error));
    } finally {
      setMediaBusyId('');
    }
  }

  /** 取消剧季屏蔽，允许后续新出现的剧集重新入库。 */
  async function unblockMedia(media: DownloadMedia) {
    setMediaBusyId(media.id);
    setMediaError('');
    setMediaNotice(undefined);
    try {
      const result = await downloadRequest<UnblockMediaResult>('/media/' + media.id + '/block', 'DELETE');
      if (result) {
        setMediaItems(current => current.map(item => item.id === media.id ? { ...item, ...result } : item));
        setMediaNotice({ type: 'success', text: '已取消屏蔽，后续新出现的分集或全集可重新入库' });
      }
    } catch (error) {
      setMediaError(failureMessage(error));
    } finally {
      setMediaBusyId('');
    }
  }

  /** 联动清理 qBittorrent 任务、本地文件与 Jellyfin 媒体后彻底删除媒体记录。 */
  async function deleteMedia(media: DownloadMedia) {
    setMediaBusyId(media.id);
    setMediaError('');
    setMediaNotice(undefined);
    try {
      const result = await downloadRequest<DeleteMediaResult>('/media/' + media.id, 'DELETE');
      if (result) {
        if (result.deleted) {
          setMediaItems(current => current.filter(item => item.id !== media.id));
          if (selectedMedia.current?.id === media.id) closeRecords();
          const summary = result.deletedRecords > 0 || result.deletedTorrents > 0
            ? '已删除（清理 ' + result.deletedRecords + ' 条记录、' + result.deletedTorrents + ' 个下载任务）'
            : '已删除该媒体记录';
          setMediaNotice(result.cleanupNote
            ? { type: 'warning', text: summary + '，提示：' + result.cleanupNote }
            : { type: 'success', text: summary });
        } else {
          void loadMedia();
          if (selectedMedia.current?.id === media.id) void loadRecords(media);
          setMediaNotice({
            type: 'warning',
            text: '删除未完成：' + (result.cleanupNote ?? '仍有残留任务待清理，请稍后重试'),
          });
        }
        void loadActive({ silent: true });
      }
    } catch (error) {
      setMediaError(failureMessage(error));
    } finally {
      setMediaBusyId('');
    }
  }

  /** 关闭剧季详情和文件清单，停止接收当前详情请求的结果。 */
  function closeRecords() {
    recordRequest.current++;
    selectedMedia.current = null;
    setMediaRecords(undefined);
    setEditMediaOpen(false);
    setEditMediaError('');
    setFiles(undefined);
  }

  /** 打开媒体四要素编辑弹窗并回填当前值。 */
  function openEditMedia(media: DownloadMediaDetail) {
    const isMovie = media.type === 'movie';
    const yearValue = media.releaseYear
      ? (media.releaseYear.includes(',') ? media.releaseYear.replace(',', '-') : media.releaseYear)
      : '';
    const seasonDisplay = isMovie ? '' : formatSeasons(media.seasonNumber);
    editMediaForm.setFieldsValue({
      nameZh: media.nameZh ?? '',
      name: media.name ?? '',
      releaseYear: yearValue,
      seasonNumber: seasonDisplay === '-' ? (media.seasonNumber ?? '') : seasonDisplay,
    });
    setEditMediaError('');
    setEditMediaOpen(true);
  }

  /** 提交媒体四要素修改，并同步刷新抽屉、媒体列表与活跃任务。 */
  async function saveEditMedia() {
    const currentMedia = mediaRecords?.media;
    if (!currentMedia) return;
    const values = await editMediaForm.validateFields().catch(() => undefined);
    if (!values) return;
    const isMovie = currentMedia.type === 'movie';
    setEditMediaSaving(true);
    setEditMediaError('');
    try {
      const updated = await downloadRequest<DownloadMediaDetail>('/media/' + currentMedia.id, 'PATCH', {
        nameZh: values.nameZh ?? null,
        name: values.name ?? null,
        releaseYear: values.releaseYear ?? null,
        ...(isMovie ? {} : { seasonNumber: values.seasonNumber ?? '' }),
      });
      if (updated) {
        selectedMedia.current = updated;
        setMediaRecords(current => current?.media.id === updated.id ? { ...current, media: updated } : current);
        setMediaItems(current => current.map(item => item.id === updated.id ? {
          ...item,
          name: updated.name,
          nameZh: updated.nameZh,
          displayName: updated.displayName,
          releaseYear: updated.releaseYear,
          seasonNumber: updated.seasonNumber,
        } : item));
        setEditMediaOpen(false);
        setMediaNotice({ type: 'success', text: '已更新媒体元数据' });
        void loadActive({ silent: true });
      }
    } catch (error) {
      setEditMediaError(failureMessage(error));
    } finally {
      setEditMediaSaving(false);
    }
  }

  /** 重试或复查后，只刷新仍处于打开状态的同一剧季。 */
  async function updateRecord(id: string, action: 'retry' | 'recheck') {
    const media = selectedMedia.current;
    if (!media) return;
    const setBusy = action === 'retry' ? setRetryId : setRecheckId;
    const showError = (error?: string) => setMediaRecords(current => current?.media.id === media.id ? { ...current, error } : current);
    setBusy(id);
    showError();
    try {
      const result = await downloadRequest('/queue/' + id + '/' + action, 'POST', {});
      if (result && selectedMedia.current?.id === media.id) await loadRecords(media);
      if (result) void loadActive({ silent: true });
    } catch (error) { showError(failureMessage(error)); }
    finally { setBusy(''); }
  }

  /** 从「下载中」页签触发单条重新核对并刷新活跃任务与关联抽屉。 */
  async function recheckActiveRecord(id: string) {
    setRecheckId(id);
    setActiveError('');
    try {
      const result = await downloadRequest('/queue/' + id + '/recheck', 'POST', {});
      if (result) {
        await loadActive({ silent: true });
        if (selectedMedia.current) await loadRecords(selectedMedia.current);
      }
    } catch (error) {
      setActiveError(failureMessage(error));
    } finally {
      setRecheckId('');
    }
  }

  /** 从「下载中」任务行直接打开对应剧季的下载记录抽屉。 */
  function openMediaFromActive(item: ActiveDownloadItem) {
    const existing = mediaItems.find(media => media.id === item.mediaId);
    const target: DownloadMedia = existing ?? {
      id: item.mediaId,
      type: item.type === 'movie' ? 'movie' : 'series',
      name: item.name,
      nameZh: item.nameZh,
      displayName: item.displayName,
      releaseYear: item.releaseYear,
      seasonNumber: item.seasonNumber ?? '',
      createdAt: item.createdAt,
      isEnded: item.type === 'season' || item.type === 'movie',
      endedAt: null,
      status: 'active',
      statusUpdatedAt: null,
      cleanupNote: null,
    };
    void loadRecords(target);
  }

  /** 按需查看 qBittorrent 文件选择。 */
  async function showFiles(record: Pick<DownloadRecord, 'id' | 'displayName' | 'rssName'>) {
    const title = record.displayName ?? record.rssName ?? '手动添加';
    setFiles({ id: record.id, title });
    try {
      const result = await downloadRequest<{ items: DownloadFile[] }>('/queue/' + record.id + '/files');
      setFiles(current => current?.id === record.id ? { ...current, items: result?.items ?? [] } : current);
    } catch (error) {
      setFiles(current => current?.id === record.id ? { ...current, error: failureMessage(error) } : current);
    }
  }

  /** 识别一条标题以收录字典，新参数供管理员选择。 */
  async function inspect() {
    setInspecting(true);
    setInspectMessage(undefined);
    try {
      const result = await downloadRequest<{ parseStatus: string; parseError: string | null }>('/inspect', 'POST', { title: inspectTitle });
      if (!result) return;
      const fresh = await downloadRequest<DownloadPreferences>('/preferences');
      if (fresh) setSettings(current => current ? { ...current, options: fresh.options } : fresh);
      setInspectMessage(result.parseStatus === 'parsed' ? { type: 'success', text: '识别完成，技术参数选项已刷新' }
        : { type: 'warning', text: result.parseError ?? '该标题需要人工确认' });
    } catch (error) { setInspectMessage({ type: 'error', text: failureMessage(error) }); }
    finally { setInspecting(false); }
  }

  const normalizedMediaKeyword = mediaKeyword.trim().toLowerCase();
  const filteredMediaItems = mediaItems.filter(item => {
    const itemType = item.type ?? 'series';
    if (mediaTypeFilter !== 'all' && itemType !== mediaTypeFilter) return false;
    if (!normalizedMediaKeyword) return true;
    if (matchesReleaseYearKeyword(item.releaseYear, normalizedMediaKeyword)) return true;
    return [
      item.nameZh,
      item.name,
      itemType === 'movie'
        ? (isMovieCollectionYear(item.releaseYear) ? '电影合集' : '电影')
        : itemType === 'variety'
          ? '综艺 ' + formatSeasons(item.seasonNumber)
          : formatSeasons(item.seasonNumber),
    ].some(field => field?.toLowerCase().includes(normalizedMediaKeyword));
  });
  const mediaPageSize = 15;
  const maxMediaPage = Math.max(1, Math.ceil(filteredMediaItems.length / mediaPageSize));
  const safeMediaPage = Math.min(mediaPage, maxMediaPage);

  return (
    <main className={'workspace ' + styles.page}>
      <div className={styles.heading}>
        <h1>RSS 下载</h1>
        {settings && (
          <div className={styles.headingTags}>
            <Tag color={settings.enabled ? 'green' : undefined}>{settings.enabled ? '自动下载已开启' : '自动下载已关闭'}</Tag>
            {settings.retentionCleanupEnabled && (
              <Link href="/admin/scheduled-tasks" className={styles.scheduleTagLink}>
                <Tag color="processing">
                  完结保留 {settings.retentionDays ?? 60} 天 · 定时清理已开启
                </Tag>
              </Link>
            )}
          </div>
        )}
      </div>
      {error && <Alert type="error" showIcon title={error} action={!settings && <Button size="small" onClick={() => void loadSettings()}>重试</Button>} />}
      {message && <Alert type="success" showIcon title={message} />}
      <Tabs
        className={styles.tabs}
        activeKey={activeTab}
        onChange={key => {
          setActiveTab(key);
          if (key === 'active') void loadActive({ silent: true });
        }}
        items={[
        {
          key: 'active',
          label: activeData && activeData.summary.totalCount > 0
            ? `下载中 (${activeData.summary.totalCount})`
            : '下载中',
          children: (
            <RssActiveDownloads
              data={activeData}
              loading={loadingActive}
              refreshing={refreshingActive}
              error={activeError}
              autoRefresh={autoRefreshActive}
              recheckId={recheckId}
              onAutoRefreshChange={setAutoRefreshActive}
              onRefresh={() => void loadActive()}
              onShowFiles={item => void showFiles(item)}
              onRecheck={id => void recheckActiveRecord(id)}
              onOpenMedia={openMediaFromActive}
              onSwitchToRecords={() => setActiveTab('records')}
            />
          ),
        },
        { key: 'records', label: '下载记录', children:
          <section className={'surface ' + styles.panel} aria-label="下载记录">
            {mediaError && <Alert className={styles.sourcesAlert} type="error" showIcon title={mediaError} />}
            {mediaNotice && <Alert className={styles.sourcesAlert} type={mediaNotice.type} showIcon title={mediaNotice.text} closable onClose={() => setMediaNotice(undefined)} />}
            <div className={styles.recordActions}>
              <div className={styles.recordFilters}>
                <Input
                  allowClear
                  prefix={<SearchOutlined />}
                  aria-label="搜索下载记录"
                  placeholder="搜索中/英文片名、年份或季号"
                  value={mediaKeyword}
                  onChange={event => {
                    setMediaKeyword(event.target.value);
                    setMediaPage(1);
                  }}
                  className={styles.mediaSearch}
                />
                <Segmented<MediaTypeFilter>
                  aria-label="筛选媒体类型"
                  value={mediaTypeFilter}
                  onChange={value => {
                    setMediaTypeFilter(value);
                    setMediaPage(1);
                  }}
                  options={[
                    { value: 'all', label: '全部' },
                    { value: 'series', label: '剧集' },
                    { value: 'variety', label: '综艺' },
                    { value: 'movie', label: '电影' },
                  ]}
                />
              </div>
              <div className={styles.recordButtons}>
                <Button onClick={() => { setPendingOpen(true); void readPending(); }}>待导入任务</Button>
                <Button icon={<ReloadOutlined />} onClick={() => void loadMedia()} loading={loadingMedia}>刷新</Button>
              </div>
            </div>
            <MediaList
              items={filteredMediaItems}
              loading={loadingMedia}
              busyId={mediaBusyId}
              page={safeMediaPage}
              pageSize={mediaPageSize}
              onPageChange={setMediaPage}
              emptyText={normalizedMediaKeyword || mediaTypeFilter !== 'all' ? '没有匹配的媒体记录' : '暂无媒体记录'}
              retentionEnabled={Boolean(settings?.retentionCleanupEnabled)}
              retentionDays={settings?.retentionDays ?? 60}
              showRecords={media => void loadRecords(media)}
              onFollow={media => void followMedia(media)}
              onToggleRetention={(media, keepForever) => void toggleRetention(media, keepForever)}
              onBlock={media => void blockMedia(media)}
              onUnblock={media => void unblockMedia(media)}
              onDelete={media => void deleteMedia(media)}
            />
          </section> },
        { key: 'parameters', label: '媒体参数', children:
          <section className={'surface ' + styles.panel} aria-label="媒体参数">
            {settings ? <RssMediaParameters options={settings.options} edits={parameterEdits} saving={saving}
              onEdit={editMediaParameter} onSave={() => void saveMediaParameters()} onInspect={() => setInspectOpen(true)} />
              : !error && <Spin aria-label="读取媒体参数" />}
          </section> },
        { key: 'notifications', label: '通知', children: <RssDownloadNotifications /> },
        { key: 'settings', label: '配置', forceRender: true, children:
          <section className={'surface ' + styles.panel + ' ' + styles.configPanel} aria-label="下载配置">
            <p className={styles.scope}>适用于全部根目录订阅，新建订阅自动纳入。</p>
            {sourcesError && <Alert className={styles.sourcesAlert} type="warning" showIcon title={sourcesError}
              action={<Button size="small" onClick={() => void loadSettings()}>重新读取</Button>} />}
            {!settings && !error && <Spin aria-label="读取配置" />}
            <Form form={form} layout="vertical" hidden={!settings} disabled={saving}>
              <div className={styles.settingTriples}>
                <Form.Item name="episodeCategory" label="分集分类">
                  <Select allowClear placeholder="选择分类" options={sources?.categories.map(value => ({value})) ?? []} />
                </Form.Item>
                <Form.Item name="seasonCategory" label="全集分类">
                  <Select allowClear placeholder="选择分类" options={sources?.categories.map(value => ({value})) ?? []} />
                </Form.Item>
                <Form.Item name="movieCategory" label="电影分类" extra="留空则跳过电影自动下载；电影默认全文件下载。">
                  <Select allowClear placeholder="留空不自动下载电影" options={sources?.categories.map(value => ({value})) ?? []} />
                </Form.Item>
              </div>
              <div className={styles.settingPairs}>
                <Form.Item name="queueAddIntervalSeconds" label="添加间隔（秒）" rules={[{required:true,message:'填写添加间隔'}]}>
                  <InputNumber min={0} precision={0} className={styles.number} />
                </Form.Item>
                <Form.Item name="retentionDays" label="完结保留天数（天）" rules={[{ required: true, message: '填写完结保留天数' }]}
                  extra="开启「完结剧集到期自动清理」定时任务后，完结满该天数自动清理。">
                  <InputNumber min={1} max={3650} precision={0} className={styles.number} />
                </Form.Item>
              </div>
              <div className={styles.settingPairs}>
                <Form.Item label="最低发行年份"
                  extra="早于该年份的剧集与综艺将被自动过滤（默认 1995，留空不限制）；勾选后电影（含跨年合集起始年份）一并过滤。">
                  <div className={styles.inlineYearControl}>
                    <Form.Item name="minReleaseYear" noStyle>
                      <InputNumber min={1900} max={2100} precision={0} placeholder="留空不限制" aria-label="最低发行年份" className={styles.yearInput} />
                    </Form.Item>
                    <Form.Item name="minReleaseYearApplyToMovies" valuePropName="checked" noStyle>
                      <Checkbox disabled={minReleaseYearDraft === null || minReleaseYearDraft === undefined}>同时作用于电影</Checkbox>
                    </Form.Item>
                  </div>
                </Form.Item>
                <Form.Item name="varietyMode" label="新综艺处理策略"
                  extra="仅对未追更的新综艺生效；已追更综艺继续自动下载新期与全季替换。待追更综艺不做自动清理，需手动删除。">
                  <Segmented
                    aria-label="新综艺处理策略"
                    options={[
                      { value: 'candidate', label: '收录待追更' },
                      { value: 'auto', label: '自动下载' },
                      { value: 'ignore', label: '直接忽略' },
                    ]}
                  />
                </Form.Item>
              </div>
              <div className={styles.settingPairs}>
                <Form.Item name="excludeExtraVideos" label="过滤预告/花絮/样片" valuePropName="checked"
                  extra="选文件时排除预告、花絮、片花及样片（trailer / sample / extra 等）；关闭后仅按视频扩展名与集号选集。">
                  <Switch />
                </Form.Item>
              </div>
              <div className={styles.scheduleSummaryBox}>
                <div className={styles.scheduleSummaryHead}>
                  <span className={styles.scheduleSummaryTitle}>
                    <ScheduleOutlined aria-hidden="true" /> 定时调度策略（只读）
                  </span>
                  <Link href="/admin/scheduled-tasks">前往定时任务管理</Link>
                </div>
                <p className={styles.scheduleSummaryHint}>
                  RSS 订阅扫描、完结到期清理与状态补偿的开关及 Cron 计划已统一收口至「系统管理 → 定时任务」维护。
                </p>
                {rssScheduleTasks.length > 0 && (
                  <div className={styles.scheduleSummaryTags}>
                    {rssScheduleTasks.map(task => (
                      <Tag key={task.taskKey} color={task.enabled ? 'green' : undefined}>
                        {task.name}：{task.enabled ? task.cron : '已关闭'}
                      </Tag>
                    ))}
                  </div>
                )}
              </div>
              <Form.Item name="blockedWords"
                label={<span className={styles.blockedWordsLabel}><span>屏蔽词</span>
                  {Boolean(blockedWordsDraft?.length) && <span className={styles.blockedWordsCount}>共 {blockedWordsDraft?.length} 个</span>}
                </span>}
                rules={[{
                  validator: async (_, raw: string[] | undefined) => {
                    const words = normalizeBlockedWordList(raw);
                    if (words.length > 500 || words.some(word => word.length > 128 || /[\u0000-\u001f\u007f]/u.test(word))) {
                      throw new Error('屏蔽词最多 500 个，每项最多 128 字符');
                    }
                  },
                }]}
                extra="输入后按回车添加，支持多行粘贴；区分大小写，命中 RSS 标题后直接跳过识别与下载。">
                <BlockedWordsInput />
              </Form.Item>
              <Space wrap>
                <Button type="primary" icon={<SaveOutlined />} loading={saving} onClick={() => void saveConfig(Boolean(settings?.enabled))}>保存配置</Button>
                <Button icon={<EyeOutlined />} loading={previewing} onClick={() => void runPreview()}>判定预览</Button>
                <Popconfirm title={settings?.enabled ? '关闭自动下载？' : '启用自动下载？'}
                  description={settings?.enabled ? '暂停后台扫描、添加和整季清理。' : '后台会扫描订阅并识别标题。启用媒体参数后，符合筛选且保存分类可用的文章才会进入下载队列。'}
                  okText="确认" cancelText="取消" onConfirm={() => void saveConfig(!settings?.enabled, Boolean(settings?.enabled))}>
                  <Button danger={settings?.enabled}>{settings?.enabled ? '关闭自动下载' : '启用自动下载'}</Button>
                </Popconfirm>
              </Space>
            </Form>
          </section> },
      ]} />
      <Modal title="待导入任务" open={pendingOpen} onCancel={() => setPendingOpen(false)} footer={null}>
        {pendingError && <Alert className={styles.sourcesAlert} type="error" title={pendingError} showIcon />}
        <Table dataSource={pending} loading={pendingBusy} rowKey="torrentHash" size="small" pagination={false}
          locale={{ emptyText: '暂无待导入任务' }} columns={[
            { title: '分类', render: (_, item) => (item.type === 'movie' ? '电影' : item.type === 'season' ? '全集' : '分集') + ' · ' + item.category },
            { title: '状态', render: (_, item) => item.message ?? '等待文件清单' },
            { title: '操作', render: (_, item) =>
              <Button size="small" disabled={pendingBusy} onClick={() => void readPending(item.torrentHash)}>重新核对</Button> },
          ]} />
      </Modal>
      <Drawer open={Boolean(mediaRecords)} placement="right" size="min(760px, 100vw)"
        focusable={{ focusTriggerAfterClose: true, trap: true }} onClose={closeRecords} title={mediaRecords
        ? <MediaDrawerTitle media={mediaRecords.media} />
        : '媒体详情'}>
        {mediaRecords && <div className={styles.detailDrawerBody}>
          {mediaRecords.error && <Alert className={styles.sourcesAlert} type="error" showIcon title={mediaRecords.error} />}
          <MediaDetailSummary
            media={mediaRecords.media}
            retentionEnabled={Boolean(settings?.retentionCleanupEnabled)}
            retentionDays={settings?.retentionDays ?? 60}
            onEdit={() => openEditMedia(mediaRecords.media)}
          />
          <RecordList key={mediaRecords.media.id} items={mediaRecords.items} loading={mediaRecords.loading}
            mediaStatus={mediaRecords.media.status}
            following={mediaBusyId === mediaRecords.media.id}
            onFollow={() => void followMedia(mediaRecords.media)}
            retryId={retryId} recheckId={recheckId} refresh={() => void loadRecords(mediaRecords.media)}
            retry={id => void updateRecord(id, 'retry')} recheck={id => void updateRecord(id, 'recheck')} />
        </div>}
      </Drawer>
      <Modal open={previewOpen} title="判定预览" width={760} footer={null} onCancel={() => setPreviewOpen(false)}>
        {previewError ? <Alert type="error" showIcon title={previewError} />
          : <PreviewList items={preview} loading={previewing} />}
      </Modal>
      <Modal open={Boolean(files)} title={files?.title + ' · 文件清单'} footer={null} onCancel={() => setFiles(undefined)}>
        {files?.error ? <Alert type="error" showIcon title={files.error} />
          : files?.items ? <List dataSource={files.items} rowKey="index" locale={{emptyText:'暂无可核对的文件'}}
            renderItem={file => <List.Item><div className={styles.file}><span>{file.name}</span>
              <Tag color={file.priority > 0 ? 'processing' : undefined}>{file.priority > 0 ? '选中' : '跳过'}</Tag></div></List.Item>} />
            : <Spin />}
      </Modal>
      <Modal open={inspectOpen} title="识别 RSS 标题" okText="识别" cancelText="取消" confirmLoading={inspecting}
        okButtonProps={{disabled:!inspectTitle.trim()}} onOk={() => void inspect()} onCancel={() => { setInspectOpen(false); setInspectMessage(undefined); }}>
        <Input.TextArea rows={4} maxLength={2048} aria-label="RSS 文章标题" value={inspectTitle} onChange={event => setInspectTitle(event.target.value)} />
        {inspectMessage && <Alert type={inspectMessage.type} showIcon title={inspectMessage.text} className={styles.modalAlert} />}
      </Modal>
      <Modal
        open={editMediaOpen}
        title="编辑媒体信息"
        okText="保存"
        cancelText="取消"
        width={520}
        confirmLoading={editMediaSaving}
        onOk={() => void saveEditMedia()}
        onCancel={() => { setEditMediaOpen(false); setEditMediaError(''); }}
      >
        {editMediaError && <Alert type="error" showIcon title={editMediaError} className={styles.sourcesAlert} />}
        <Form form={editMediaForm} layout="vertical" disabled={editMediaSaving}>
          <Form.Item name="nameZh" label="中文名称">
            <Input allowClear maxLength={255} placeholder="如 龙珠Z（中英文名称至少填写一项）" />
          </Form.Item>
          <Form.Item name="name" label="英文名称">
            <Input allowClear maxLength={255} placeholder="如 Dragon Ball Z" />
          </Form.Item>
          <Form.Item
            name="releaseYear"
            label="发行年份"
            rules={[{ required: true, message: '请填写发行年份' }]}
            extra={mediaRecords?.media.type === 'movie'
              ? '单部电影填四位年份（如 2026），跨年合集可填区间（如 2004-2017）。'
              : '填写四位发行年份（如 1989）。'}
          >
            <Input
              allowClear
              maxLength={16}
              placeholder={mediaRecords?.media.type === 'movie' ? '如 2026 或 2004-2017' : '如 1989'}
            />
          </Form.Item>
          {mediaRecords?.media.type !== 'movie' && (
            <Form.Item
              name="seasonNumber"
              label="季号"
              rules={[{ required: true, message: '请填写季号' }]}
              extra="支持单季、多季逗号或区间写法（如 01、01,02、S01-S09）。"
            >
              <Input allowClear maxLength={128} placeholder="如 S01 或 S01-S09" />
            </Form.Item>
          )}
        </Form>
        <Alert
          type="info"
          showIcon
          title="仅更新数据库中的媒体四要素，不修改已落盘目录、qBittorrent 种子或历史下载记录中的已选集号。"
        />
      </Modal>
    </main>
  );
}

/** 渲染右侧媒体详情抽屉标题，中英文并存时同步展示英文副标题。 */
function MediaDrawerTitle({ media }: { media: DownloadMedia }) {
  const { primary, secondary } = mediaTitleParts(media);
  const isMovie = media.type === 'movie';
  const yearLabel = formatReleaseYear(media.releaseYear);
  const suffix = isMovie
    ? (yearLabel !== '-' ? ' · ' + yearLabel : '')
    : ' · ' + formatSeasons(media.seasonNumber);
  return (
    <div className={styles.drawerTitle}>
      <span className={styles.drawerTitleMain}>
        {(primary ?? '未命名媒体') + suffix + ' 详情'}
      </span>
      {secondary && <span className={styles.drawerTitleSub}>{secondary}</span>}
    </div>
  );
}

/** 渲染剧季生命周期保留状态胶囊及异常说明提示。 */
function MediaStatusTag({ media, retentionEnabled, retentionDays, hideNoteIcon = false }: {
  media: DownloadMedia; retentionEnabled: boolean; retentionDays: number; hideNoteIcon?: boolean;
}) {
  const noteIcon = !hideNoteIcon && media.cleanupNote ? (
    <Tooltip title={media.cleanupNote}>
      <ExclamationCircleOutlined className={styles.statusNoteIcon} aria-label={media.cleanupNote} />
    </Tooltip>
  ) : null;

  if (media.status === 'candidate') {
    const count = media.candidateCount ?? 0;
    const tip = count > 0
      ? `已收录 ${count} 条候选资源，点击追更后将全部入队下载并持续追更新期`
      : '待追更综艺，点击追更后后续新期将自动下载';
    return (
      <span className={styles.statusCell}>
        <Tooltip title={tip}>
          <Tag color="geekblue">待追更</Tag>
        </Tooltip>
        {!hideNoteIcon && count > 0 && <span className={styles.statusMeta}>{count} 条</span>}
      </span>
    );
  }
  if (media.status === 'blocked') {
    const tip = media.statusUpdatedAt ? '屏蔽时间：' + downloadTime(media.statusUpdatedAt) : '已屏蔽，禁止再入库';
    return (
      <span className={styles.statusCell}>
        <Tooltip title={tip}><Tag color="error">已屏蔽</Tag></Tooltip>
        {noteIcon}
      </span>
    );
  }
  if (media.status === 'cleaned') {
    const day = downloadDate(media.statusUpdatedAt);
    const tip = media.statusUpdatedAt ? '删除时间：' + downloadTime(media.statusUpdatedAt) : '已完成到期清理';
    return (
      <span className={styles.statusCell}>
        <Tooltip title={tip}><Tag>已删除</Tag></Tooltip>
        {day !== '-' && <span className={styles.statusMeta}>{day}</span>}
        {noteIcon}
      </span>
    );
  }
  if (media.status === 'keep_forever') {
    return (
      <span className={styles.statusCell}>
        <Tag color="processing">永久保留</Tag>
      </span>
    );
  }
  if (media.isEnded && media.endedAt) {
    if (retentionEnabled) {
      const targetDay = estimatedCleanupDate(media.endedAt, retentionDays);
      return (
        <span className={styles.statusCell}>
          <Tooltip title={'完结时间：' + downloadTime(media.endedAt) + '，满 ' + retentionDays + ' 天后清理'}>
            <Tag color="warning">待删除</Tag>
          </Tooltip>
          {targetDay && <span className={styles.statusMeta}>{targetDay}</span>}
          {noteIcon}
        </span>
      );
    }
    return (
      <span className={styles.statusCell}>
        <Tooltip title={'完结时间：' + downloadTime(media.endedAt) + '（自动清理未开启）'}>
          <Tag>已完结</Tag>
        </Tooltip>
        {noteIcon}
      </span>
    );
  }
  if (media.type === 'movie') {
    return (
      <span className={styles.statusCell}>
        <Tag color="purple">电影</Tag>
        {noteIcon}
      </span>
    );
  }
  return (
    <span className={styles.statusCell}>
      <Tag color="success">追更中</Tag>
    </span>
  );
}

/** 展示媒体基础元数据、落盘目录、清理说明与折叠态 RSS 简介，供抽屉顶部排查与编辑使用。 */
function MediaDetailSummary({ media, retentionEnabled, retentionDays, onEdit }: {
  media: DownloadMediaDetail; retentionEnabled: boolean; retentionDays: number; onEdit: () => void;
}) {
  const isMovie = media.type === 'movie';
  const isCollection = isMovie && isMovieCollectionYear(media.releaseYear);
  const hasDescription = Boolean(media.descriptionText || (media.descriptionImageCount ?? 0) > 0);
  const metaItems: Array<{ key: string; label: string; children: React.ReactNode; span?: number }> = [
    {
      key: 'type',
      label: '媒体类型',
      children: isMovie
        ? <Space size={6}><Tag color="purple">电影</Tag>{isCollection && <Tag color="orange">合集</Tag>}</Space>
        : media.type === 'variety'
          ? <Tag color="cyan">综艺</Tag>
          : <Tag color="blue">剧集</Tag>,
    },
    {
      key: 'status',
      label: '保留状态',
      children: <MediaStatusTag media={media} retentionEnabled={retentionEnabled} retentionDays={retentionDays} hideNoteIcon />,
    },
    {
      key: 'year',
      label: '发行年份',
      children: formatReleaseYear(media.releaseYear),
    },
    ...(!isMovie ? [{
      key: 'season',
      label: '季号',
      children: formatSeasons(media.seasonNumber),
    }] : []),
    {
      key: 'createdAt',
      label: '创建时间',
      children: <span className={styles.detailTime}>{downloadTime(media.createdAt)}</span>,
    },
    ...(media.endedAt ? [{
      key: 'endedAt',
      label: isMovie ? '入库完结时间' : '完结时间',
      children: <span className={styles.detailTime}>{downloadTime(media.endedAt)}</span>,
    }] : []),
    ...(media.statusUpdatedAt ? [{
      key: 'statusUpdatedAt',
      label: '状态变更时间',
      children: <span className={styles.detailTime}>{downloadTime(media.statusUpdatedAt)}</span>,
    }] : []),
  ];
  // 奇数个基础字段时让最后一项补满该行，确保下方「主目录」「分集混合目录」始终独占整行。
  if (metaItems.length % 2 === 1) {
    metaItems[metaItems.length - 1] = { ...metaItems[metaItems.length - 1], span: 2 };
  }
  const items = [
    ...metaItems,
    {
      key: 'rootDir',
      label: '主目录',
      span: 2,
      children: media.rootDir ? <code className={styles.detailCode}>{media.rootDir}</code> : '-',
    },
    ...(!isMovie && media.mixedDir ? [{
      key: 'mixedDir',
      label: '分集混合目录',
      span: 2,
      children: <code className={styles.detailCode}>{media.mixedDir}</code>,
    }] : []),
  ];

  return (
    <section className={styles.detailSummary} aria-label="媒体信息">
      <div className={styles.detailRecordsHeader}>
        <h4 className={styles.detailSectionTitle}>媒体信息</h4>
        <Button size="small" icon={<EditOutlined />} onClick={onEdit}>编辑</Button>
      </div>
      <Descriptions
        className={styles.detailDescriptions}
        size="small"
        bordered
        column={{ xs: 1, sm: 2 }}
        styles={{ label: { width: 124, whiteSpace: 'nowrap', wordBreak: 'keep-all' } }}
        items={items}
      />
      {media.cleanupNote && <Alert type="warning" showIcon title={media.cleanupNote} />}
      {hasDescription && (
        <Collapse
          size="small"
          className={styles.detailDescription}
          items={[{
            key: 'description',
            label: (
              <span className={styles.detailDescriptionLabel}>
                <span>RSS 简介（兜底元数据）</span>
                {(media.descriptionImageCount ?? 0) > 0 && (
                  <Tag>含 {media.descriptionImageCount} 张图片</Tag>
                )}
              </span>
            ),
            children: media.descriptionText
              ? <pre className={styles.detailDescriptionText}>{media.descriptionText}</pre>
              : <p className={styles.inlineFilesEmpty}>仅包含图片链接，无文本简介</p>,
          }]}
        />
      )}
    </section>
  );
}

/** 展示媒体和剧季，提供保留状态、待追更一键追更、永久保留切换、一键屏蔽与彻底删除管理。 */
function MediaList({ items, loading, busyId, page, pageSize, onPageChange, emptyText, retentionEnabled, retentionDays, showRecords, onFollow, onToggleRetention, onBlock, onUnblock, onDelete }: {
  items: DownloadMedia[]; loading: boolean; busyId: string;
  page: number; pageSize: number; onPageChange: (page: number) => void; emptyText: string;
  retentionEnabled: boolean; retentionDays: number;
  showRecords: (media: DownloadMedia) => void;
  onFollow: (media: DownloadMedia) => void;
  onToggleRetention: (media: DownloadMedia, keepForever: boolean) => void;
  onBlock: (media: DownloadMedia) => void;
  onUnblock: (media: DownloadMedia) => void;
  onDelete: (media: DownloadMedia) => void;
}) {
  return (
    <Table<DownloadMedia> rowKey="id" size="small" tableLayout="fixed" loading={loading} dataSource={items}
      pagination={{ current: page, pageSize, hideOnSinglePage: true, showSizeChanger: false, onChange: onPageChange }} scroll={{ x: 864 }}
      locale={{ emptyText }}
      columns={[
        {
          title: '媒体', dataIndex: 'displayName', className: styles.nameCell,
          render: (_, media) => {
            const { primary, secondary } = mediaTitleParts(media);
            if (!primary) return '-';
            const isCollection = media.type === 'movie' && isMovieCollectionYear(media.releaseYear);
            const typeTag = media.type === 'movie'
              ? <><Tag color="purple">电影</Tag>{isCollection && <Tag color="orange">合集</Tag>}</>
              : media.type === 'variety'
                ? <Tag color="cyan">综艺</Tag>
                : <Tag color="blue">剧集</Tag>;
            if (!secondary) {
              return (
                <div className={styles.mediaNameRow}>
                  <span className={styles.mediaNamePrimary}>{primary}</span>
                  {typeTag}
                </div>
              );
            }
            return (
              <div className={styles.mediaName}>
                <div className={styles.mediaNameRow}>
                  <span className={styles.mediaNamePrimary}>{primary}</span>
                  {typeTag}
                </div>
                <span className={styles.mediaNameSecondary}>{secondary}</span>
              </div>
            );
          },
        },
        { title: '年份', dataIndex: 'releaseYear', width: 96, align: 'center', render: value => formatReleaseYear(value) },
        {
          title: '季号', dataIndex: 'seasonNumber', width: 84, align: 'center',
          render: (value: string, media) => media.type === 'movie' ? '-' : formatSeasons(value),
        },
        {
          title: '创建时间', dataIndex: 'createdAt', width: 148, align: 'center',
          render: (value: string | null) => value
            ? <time className={styles.recordTime} dateTime={value}>{downloadTime(value)}</time>
            : '-',
        },
        {
          title: '保留状态', width: 186,
          render: (_, media) => <MediaStatusTag media={media} retentionEnabled={retentionEnabled} retentionDays={retentionDays} />,
        },
        {
          title: '操作', width: 244, align: 'right',
          render: (_, media) => {
            const busy = busyId === media.id;
            const isMovie = media.type === 'movie';
            const yearLabel = formatReleaseYear(media.releaseYear);
            const title = (media.displayName ?? '未命名媒体') + (isMovie
              ? (yearLabel !== '-' ? ' ' + yearLabel : '')
              : ' ' + formatSeasons(media.seasonNumber));
            const deleteConfirm = (
              <Popconfirm title={'确认删除「' + title + '」？'}
                description={media.status === 'candidate'
                  ? '将删除该待追更综艺及其已收录的全部候选记录；不保留屏蔽规则，后续 RSS 若再次出现可能重新收录。'
                  : media.status === 'blocked' || media.status === 'cleaned'
                    ? '将清理可能残留的 qBittorrent 任务与 Jellyfin 媒体，并彻底删除该条媒体记录（不再保留历史或屏蔽记录）。'
                    : '将删除关联的 qBittorrent 任务、本地文件、Jellyfin 对应媒体及本系统所有下载记录；不保留屏蔽规则，后续 RSS 若再次出现可能重新入库。'}
                okText="确认删除" okButtonProps={{ danger: true }} cancelText="取消" onConfirm={() => onDelete(media)}>
                <Button type="link" size="small" danger loading={busy}>删除</Button>
              </Popconfirm>
            );
            if (media.status === 'candidate') {
              const count = media.candidateCount ?? 0;
              return (
                <div className={styles.mediaActions}>
                  <Button type="link" size="small" aria-label={title + '详情'} onClick={() => showRecords(media)}>详情</Button>
                  <Popconfirm title={'确认追更「' + title + '」？'}
                    description={count > 0
                      ? `将立即把已收录的 ${count} 条候选全部加入下载队列（含全季包时优先全季），并持续自动追更新期。`
                      : '将切换为追更状态，后续新出现的期数与全季包将自动下载。'}
                    okText="确认追更" cancelText="取消" onConfirm={() => onFollow(media)}>
                    <Button type="link" size="small" loading={busy}>追更</Button>
                  </Popconfirm>
                  <Popconfirm title={'确认屏蔽「' + title + '」？'}
                    description="将清空已收录候选，并按中/英文名、季号和年份禁止后续再收录或入库。"
                    okText="确认屏蔽" okButtonProps={{ danger: true }} cancelText="取消" onConfirm={() => onBlock(media)}>
                    <Button type="link" size="small" danger loading={busy}>屏蔽</Button>
                  </Popconfirm>
                  {deleteConfirm}
                </div>
              );
            }
            if (media.status === 'blocked') {
              return (
                <div className={styles.mediaActions}>
                  <Button type="link" size="small" aria-label={title + '详情'} onClick={() => showRecords(media)}>详情</Button>
                  {media.cleanupNote && (
                    <Button type="link" size="small" loading={busy} onClick={() => onBlock(media)}>重试清理</Button>
                  )}
                  <Popconfirm title={'取消屏蔽「' + title + '」？'}
                    description={isMovie
                      ? '取消屏蔽后，后续新出现的同片名电影将重新允许入库。'
                      : '取消屏蔽后，后续新出现的分集或全集将重新允许入库。'}
                    okText="确认" cancelText="取消" onConfirm={() => onUnblock(media)}>
                    <Button type="link" size="small" loading={busy}>取消屏蔽</Button>
                  </Popconfirm>
                  {deleteConfirm}
                </div>
              );
            }
            const kept = media.status === 'keep_forever';
            return (
              <div className={styles.mediaActions}>
                <Button type="link" size="small" aria-label={title + '详情'} onClick={() => showRecords(media)}>详情</Button>
                {media.status !== 'cleaned' && (
                  <Button type="link" size="small" loading={busy} onClick={() => onToggleRetention(media, !kept)}>
                    {kept ? '取消保留' : '永久保留'}
                  </Button>
                )}
                <Popconfirm title={'确认屏蔽「' + title + '」？'}
                  description={isMovie
                    ? (media.status === 'cleaned'
                      ? '将删除关联下载记录与 Jellyfin 残留电影，并按中/英文名和年份禁止后续再入库。'
                      : '将删除关联电影的 qBittorrent 任务、本地文件、下载记录与 Jellyfin 对应电影，并禁止后续再入库。')
                    : (media.status === 'cleaned'
                      ? '将删除关联下载记录与 Jellyfin 残留媒体，并按中/英文名、季号和年份禁止后续再入库。'
                      : '将删除关联分集/全集的 qBittorrent 任务、本地文件、下载记录与 Jellyfin 对应媒体，并禁止后续再入库。')}
                  okText="确认屏蔽" okButtonProps={{ danger: true }} cancelText="取消" onConfirm={() => onBlock(media)}>
                  <Button type="link" size="small" danger loading={busy}>屏蔽</Button>
                </Popconfirm>
                {deleteConfirm}
              </div>
            );
          },
        },
      ]} />
  );
}

/** 展示草稿匹配结果和可核对的技术规格。 */
function PreviewList({ items, loading }: { items?: DownloadPreview[]; loading: boolean }) {
  if (loading) return <Spin aria-label="正在生成预览" />;
  if (!items) return null;
  return <List dataSource={items} pagination={{pageSize:8, hideOnSinglePage:true, showSizeChanger:false}}
      rowKey={item => JSON.stringify([item.feedUid, item.articleId])} locale={{emptyText:'根目录订阅暂无文章'}} renderItem={item => (
        <List.Item><Collapse size="small" className={styles.entry} items={[{
          key:item.articleId,
          label:<span className={styles.entryTitle}>{item.displayName ?? item.title}
            {item.analysis?.mediaType === 'movie' && <Tag color="purple">电影</Tag>}
            {item.analysis?.mediaType === 'variety' && <Tag color="cyan">综艺</Tag>}
            {item.analysis?.mediaType === 'movie' && isMovieCollectionYear(item.analysis.releaseYear) && <Tag color="orange">合集</Tag>}
            <Tag color={item.status === 'matched' ? 'green' : item.status === 'candidate' ? 'geekblue' : undefined}>{previewStatus[item.status]}</Tag></span>,
          children:<>
            <p>{item.title}</p><p>{item.feedName} · {item.reason}</p>
            {item.analysis && <p>{[
              item.analysis.mediaType === 'movie'
                ? (isMovieCollectionYear(item.analysis.releaseYear) ? '电影合集（默认全下载）' : '电影（默认全下载）')
                : downloadEpisodes(item.analysis.seasonNumber, item.episodes || item.analysis.episodes || '', item.analysis.isSeasonPackCandidate),
              item.analysis.releaseYear ? formatReleaseYear(item.analysis.releaseYear) : null,
              item.analysis.resolution, item.analysis.videoCodec, item.analysis.audioCodec, item.analysis.releaseGroup,
              ...item.analysis.dynamicRanges,
            ].filter(Boolean).join(' · ')}</p>}
            {item.fileStatus && item.analysis?.mediaType !== 'movie' && <Tag>待核对文件</Tag>}
            {item.category && <Tag>{item.category}</Tag>}
          </>,
        }]} /></List.Item>
      )} />;
}

type InlineFilesState = { loading: boolean; items?: DownloadFile[]; error?: string };

/** 展示队列、下载进度、内联文件清单、待追更候选与整季清理结果；展开单条记录时按需加载文件列表。 */
function RecordList({ items, loading, mediaStatus, following, onFollow, retryId, recheckId, refresh, retry, recheck }: {
  items: DownloadRecord[]; loading: boolean; mediaStatus: DownloadMedia['status']; following: boolean; onFollow: () => void;
  retryId: string; recheckId: string; refresh: () => void;
  retry: (id: string) => void; recheck: (id: string) => void;
}) {
  const isCandidateMedia = mediaStatus === 'candidate';
  const [filesMap, setFilesMap] = useState<Record<string, InlineFilesState>>({});
  const expandedIds = useRef<Set<string>>(new Set());
  const mountedRef = useRef(true);
  const fileReqSeq = useRef<Record<string, number>>({});

  useEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; };
  }, []);

  /** 按记录 ID 拉取 qBittorrent 文件列表，避免乱序响应覆盖新数据。 */
  const loadRecordFiles = useCallback(async (id: string) => {
    const seq = (fileReqSeq.current[id] ?? 0) + 1;
    fileReqSeq.current[id] = seq;
    setFilesMap(current => ({
      ...current,
      [id]: { ...current[id], loading: true, error: undefined },
    }));
    try {
      const result = await downloadRequest<{ items: DownloadFile[] }>('/queue/' + id + '/files');
      if (!mountedRef.current || fileReqSeq.current[id] !== seq) return;
      setFilesMap(current => ({
        ...current,
        [id]: { loading: false, items: result?.items ?? [] },
      }));
    } catch (error) {
      if (!mountedRef.current || fileReqSeq.current[id] !== seq) return;
      setFilesMap(current => ({
        ...current,
        [id]: { ...current[id], loading: false, error: failureMessage(error) },
      }));
    }
  }, []);

  /** 刷新抽屉记录，并同步重载当前已展开记录的文件列表。 */
  function handleRefresh() {
    refresh();
    for (const record of items) {
      if (expandedIds.current.has(record.id) && record.torrentHash && record.replacement?.status !== 'removed') {
        void loadRecordFiles(record.id);
      }
    }
  }

  /** 重新核对后若该记录正处于展开态，同步重载文件列表以反映最新选集状态。 */
  function handleRecheck(id: string) {
    recheck(id);
    if (expandedIds.current.has(id)) {
      void loadRecordFiles(id);
    }
  }

  return <section className={styles.detailRecordsSection} aria-label={isCandidateMedia ? '已收录候选列表' : '下载记录列表'}>
    <div className={styles.detailRecordsHeader}>
      <h4 className={styles.detailSectionTitle}>
        {isCandidateMedia ? '已收录候选' : '下载记录'}
        <span className={styles.detailSectionCount}>共 {items.length} 条</span>
      </h4>
      <Space size={8}>
        {isCandidateMedia && (
          <Popconfirm
            title="确认开始追更？"
            description={items.length > 0
              ? `将立即把已收录的 ${items.length} 条候选全部加入下载队列（含全季包时优先全季），并持续自动追更新期。`
              : '将切换为追更状态，后续新期数与全季包将自动下载。'}
            okText="确认追更"
            cancelText="取消"
            onConfirm={onFollow}
          >
            <Button type="primary" size="small" loading={following}>
              {items.length > 0 ? `追更（全部 ${items.length} 条）` : '追更'}
            </Button>
          </Popconfirm>
        )}
        <Button size="small" icon={<ReloadOutlined />} onClick={handleRefresh} loading={loading}>刷新</Button>
      </Space>
    </div>
    <List loading={loading} dataSource={items} rowKey="id" pagination={{pageSize:8,hideOnSinglePage:true,showSizeChanger:false}}
      locale={{emptyText: isCandidateMedia ? '暂无已收录候选' : '暂无下载记录'}} renderItem={record => {
        const isMovie = record.type === 'movie';
        const isSeason = record.type === 'season';
        const status = record.status;
        const isCandidate = status === 'candidate';
        const selectionConfirmed = ['added', 'downloading', 'completed'].includes(status) || record.phase === 'starting';
        const related = items.filter(item => item.replacement?.seasonId === record.id);
        const canShowFiles = Boolean(!isCandidate && record.torrentHash && record.replacement?.status !== 'removed');
        const fileState = filesMap[record.id];
        const selectedCount = fileState?.items?.filter(file => file.priority > 0).length ?? 0;
        const canRecheck = !isCandidate && record.replacement?.status !== 'removed'
          && ['submitting', 'needs_review', 'added', 'downloading', 'completed'].includes(status);
        const safeRssLink = record.rssLink && /^https?:\/\//i.test(record.rssLink) ? record.rssLink : null;

        return <List.Item><Collapse size="small" className={styles.entry} onChange={keys => {
          const open = Array.isArray(keys) ? keys.includes(record.id) : keys === record.id;
          if (open) {
            expandedIds.current.add(record.id);
            if (canShowFiles && !filesMap[record.id]?.loading && !filesMap[record.id]?.items) {
              void loadRecordFiles(record.id);
            }
          } else {
            expandedIds.current.delete(record.id);
          }
        }} items={[{
          key:record.id,
          label:<span className={styles.entryTitle}>{record.displayName ?? record.rssName ?? '手动添加'}
            <Tag color={isMovie ? 'purple' : isSeason ? 'processing' : undefined}>{isMovie ? '电影' : isSeason ? '全集' : '分集'}</Tag>
            {record.replacement?.status !== 'removed' && <Tag color={isCandidate ? 'geekblue' : undefined}>{downloadStatus[status]}</Tag>}
            {record.replacement && <Tag color={record.replacement.status === 'verified' ? 'green' : undefined}>{replacementStatus[record.replacement.status]}</Tag>}</span>,
          extra:record.createdAt ? <time className={styles.recordTime} dateTime={record.createdAt}>{downloadTime(record.createdAt)}</time> : undefined,
          children:<div className={styles.entryBody}>
            {record.title && <p className={styles.recordRawTitle}>{record.title}</p>}
            <div className={styles.recordSummaryRow}>
              <span className={styles.recordSummaryText}>
                {isMovie
                  ? <><strong>下载方式</strong> 默认全文件下载</>
                  : record.episodes
                    ? <><strong>{isCandidate ? '已收录期/集号' : selectionConfirmed ? '已选集号' : '计划集号'}</strong> {downloadEpisodes(record.seasonNumber, record.episodes)}</>
                    : isSeason ? '整季候选（待核对文件）' : '待核对文件'}
              </span>
              {(status === 'failed' || canRecheck) && (
                <Space size={6} wrap>
                  {status === 'failed' && <Button size="small" loading={retryId === record.id} onClick={() => retry(record.id)}>重试添加</Button>}
                  {canRecheck && <Button size="small" loading={recheckId === record.id} onClick={() => handleRecheck(record.id)}>重新核对</Button>}
                </Space>
              )}
            </div>
            <p>
              {record.source === 'manual' ? '手动添加' : record.rssName}
              {safeRssLink && (
                <> · <a href={safeRssLink} target="_blank" rel="noreferrer">查看源站详情</a></>
              )}
            </p>
            {record.reason && <p>{record.reason}</p>}
            {record.message && <Alert type="info" showIcon title={record.message} />}
            {record.replacement && <p>{record.replacement.reason}</p>}
            {related.length > 0 && <ul>{related.map(item => <li key={item.id}>
              {downloadEpisodes(item.seasonNumber,item.episodes)} · {item.replacement?.reason}
            </li>)}</ul>}
            {record.downloadProgress !== null && <Progress percent={formatDownloadPercent(record.downloadProgress)} />}
            {canShowFiles && (
              <div className={styles.inlineFilesBox}>
                <div className={styles.inlineFilesHeader}>
                  <span>
                    <strong>文件清单</strong>
                    {fileState?.items && (
                      <span className={styles.inlineFilesCount}>
                        共 {fileState.items.length} 个 · 已选 {selectedCount} 个
                      </span>
                    )}
                  </span>
                  {fileState?.loading ? (
                    <Spin size="small" aria-label="读取文件清单" />
                  ) : (
                    <Button type="link" size="small" className={styles.inlineFilesReload} onClick={() => void loadRecordFiles(record.id)}>
                      刷新文件
                    </Button>
                  )}
                </div>
                {fileState?.error ? (
                  <Alert type="error" showIcon title={fileState.error} />
                ) : fileState?.items ? (
                  fileState.items.length > 0 ? (
                    <ul className={styles.inlineFilesList}>
                      {fileState.items.map(file => (
                        <li key={file.index} className={styles.inlineFileItem}>
                          <span className={styles.inlineFileName}>{file.name}</span>
                          <Tag color={file.priority > 0 ? 'processing' : undefined}>{file.priority > 0 ? '选中' : '跳过'}</Tag>
                        </li>
                      ))}
                    </ul>
                  ) : (
                    <p className={styles.inlineFilesEmpty}>暂无可核对的文件</p>
                  )
                ) : (
                  <p className={styles.inlineFilesEmpty}>正在读取文件清单…</p>
                )}
              </div>
            )}
          </div>,
        }]} /></List.Item>;
      }} />
  </section>;
}
