'use client';

import {
  EditOutlined,
  ExclamationCircleOutlined,
  EyeOutlined,
  ReloadOutlined,
  SaveOutlined,
  ScheduleOutlined,
  SearchOutlined,
} from '@ant-design/icons';
import {
  Alert,
  Button,
  Collapse,
  Descriptions,
  Drawer,
  Form,
  Input,
  InputNumber,
  List,
  Modal,
  Popconfirm,
  Progress,
  Segmented,
  Select,
  Space,
  Spin,
  Switch,
  Table,
  Tabs,
  Tag,
  Tooltip,
} from 'antd';
import Link from 'next/link';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { scheduledTasksRequest } from '../scheduled-tasks/scheduled-tasks-api';
import type { ScheduledTaskItem, ScheduledTaskOverview } from '../scheduled-tasks/scheduled-tasks-api';
import {
  downloadDate,
  downloadEpisodes,
  downloadRequest,
  downloadTime,
  estimatedCleanupDate,
  formatBlockedWords,
  formatDownloadPercent,
  formatReleaseYear,
  formatSeasons,
  isMovieCollectionYear,
  matchesReleaseYearKeyword,
  mediaTitleParts,
  normalizeBlockedWordList,
  parseBlockedWords,
} from './rss-download-api';
import type {
  ActiveDownloadItem,
  ActiveDownloadsResponse,
  BlockMediaResult,
  DeleteMediaResult,
  DownloadConfigForm,
  DownloadConfigFormValues,
  DownloadFile,
  DownloadMedia,
  DownloadMediaDetail,
  DownloadOption,
  DownloadPreferenceInput,
  DownloadPreferences,
  DownloadPreview,
  DownloadRecord,
  DownloadRuleInput,
  DownloadRuleItem,
  DownloadSources,
  FollowMediaResult,
  MediaRetentionResult,
  RssMediaType,
  UnblockMediaResult,
} from './rss-download-api';
import { RssActiveDownloads } from './rss-active-downloads';
import { RssDownloadNotifications } from './rss-download-notifications';
import { KeywordsTagInput, RssDownloadRules } from './rss-download-rules';
import { parameterKey, parameterPriorities, RssMediaParameters } from './rss-media-parameters';
import type { ParameterEdits } from './rss-media-parameters';
import styles from './rss-downloads.module.css';

const previewStatus = {
  matched: '匹配',
  candidate: '待追更',
  filtered: '已过滤',
  blocked: '已屏蔽',
  needs_review: '待确认',
  duplicate: '重复',
  category_unavailable: '分类不可用',
  deferred: '等待整季',
  analysis_error: '识别失败',
};
const downloadStatus = {
  candidate: '待追更',
  pending: '待添加',
  submitting: '待确认添加',
  added: '已添加',
  downloading: '下载中',
  completed: '已下载完成',
  needs_review: '待核对',
  failed: '失败',
  skipped: '已跳过',
};
const replacementStatus = {
  waiting: '待核对',
  review: '需人工核对',
  verified: '整季已核对',
  retained: '保留',
  deleting: '正在清理',
  removed: '任务已移除',
  failed: '清理失败',
};

type MediaRecords = { media: DownloadMediaDetail; items: DownloadRecord[]; loading: boolean; error?: string };
type PendingImport = { torrentHash: string; category: string; receivedAt?: string; message?: string };
type MediaTypeFilter = 'all' | RssMediaType;

/** 提取可展示的错误消息。 */
function failureMessage(error: unknown): string {
  return error instanceof Error ? error.message : '操作未完成，请重试';
}

/** 提取全局配置页负责维护的公共字段。 */
function downloadConfig(settings: DownloadPreferences): DownloadConfigForm {
  return {
    blockedWords: settings.blockedWords ?? '',
    scanIntervalMinutes: settings.scanIntervalMinutes,
    queueAddIntervalSeconds: settings.queueAddIntervalSeconds,
    syncFallbackEnabled: settings.syncFallbackEnabled ?? false,
    excludeExtraVideos: settings.excludeExtraVideos ?? true,
    retentionCleanupEnabled: settings.retentionCleanupEnabled ?? false,
    retentionDays: settings.retentionDays ?? 60,
    retentionCheckTime: settings.retentionCheckTime ?? '03:00',
  };
}

/** 将全局配置转换为表单值，公共屏蔽词拆分为标签数组。 */
function downloadConfigFormValues(settings: DownloadPreferences): DownloadConfigFormValues {
  const { blockedWords, ...rest } = downloadConfig(settings);
  return { ...rest, blockedWords: parseBlockedWords(blockedWords) };
}

/** 配置多规则 RSS 下载，管理规则优先级、查看判定预览和后台队列。 */
export default function RssDownloadPage() {
  const [form] = Form.useForm<DownloadConfigFormValues>();
  const blockedWordsDraft = Form.useWatch('blockedWords', form);
  const [activeTab, setActiveTab] = useState('active');
  const [activeData, setActiveData] = useState<ActiveDownloadsResponse>();
  const [loadingActive, setLoadingActive] = useState(true);
  const [refreshingActive, setRefreshingActive] = useState(false);
  const [activeError, setActiveError] = useState('');
  const [autoRefreshActive, setAutoRefreshActive] = useState(true);
  const activeRequest = useRef(0);
  const activeInFlight = useRef(false);

  const [settings, setSettings] = useState<DownloadPreferences>();
  const [rules, setRules] = useState<DownloadRuleItem[]>([]);
  const [loadingRules, setLoadingRules] = useState(true);
  const [rulesError, setRulesError] = useState('');
  const [rulesNotice, setRulesNotice] = useState<{ type: 'success' | 'info' | 'warning'; text: string }>();

  const [rssScheduleTasks, setRssScheduleTasks] = useState<ScheduledTaskItem[]>([]);
  const [parameterEdits, setParameterEdits] = useState<ParameterEdits>({});
  const [sources, setSources] = useState<DownloadSources>();

  const [preview, setPreview] = useState<DownloadPreview[]>();
  const [previewTitle, setPreviewTitle] = useState('全局判定预览');
  const [previewOpen, setPreviewOpen] = useState(false);
  const [previewError, setPreviewError] = useState('');
  const [previewing, setPreviewing] = useState(false);

  const [mediaItems, setMediaItems] = useState<DownloadMedia[]>([]);
  const [mediaTypeFilter, setMediaTypeFilter] = useState<MediaTypeFilter>('all');
  const [mediaLibraryFilter, setMediaLibraryFilter] = useState<string>('all');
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

  /** 读取多规则列表并同步刷新上游可选媒体库、订阅源与分类。 */
  const loadRulesAndSources = useCallback(async () => {
    setLoadingRules(true);
    setRulesError('');
    const [rulesRes, available] = await Promise.allSettled([
      downloadRequest<{ items: DownloadRuleItem[] }>('/rules'),
      downloadRequest<DownloadSources>('/sources'),
    ]);
    if (rulesRes.status === 'fulfilled' && rulesRes.value) {
      setRules(rulesRes.value.items);
    } else if (rulesRes.status === 'rejected') {
      setRulesError(failureMessage(rulesRes.reason));
    }
    if (available.status === 'fulfilled' && available.value) {
      setSources(available.value);
      setSourcesError('');
    } else if (available.status === 'rejected') {
      setSourcesError(failureMessage(available.reason));
    }
    setLoadingRules(false);
  }, []);

  /** 加载全局偏好、多规则列表、上游可选源与关联定时任务状态。 */
  const loadSettings = useCallback(async () => {
    setError('');
    setSourcesError('');
    setLoadingRules(true);
    const [preferences, rulesRes, available, scheduled] = await Promise.allSettled([
      downloadRequest<DownloadPreferences>('/preferences'),
      downloadRequest<{ items: DownloadRuleItem[] }>('/rules'),
      downloadRequest<DownloadSources>('/sources'),
      scheduledTasksRequest<ScheduledTaskOverview>(''),
    ]);
    if (preferences.status === 'fulfilled' && preferences.value) {
      setSettings(preferences.value);
      if (!form.isFieldsTouched()) form.setFieldsValue(downloadConfigFormValues(preferences.value));
    } else if (preferences.status === 'rejected') {
      setError(failureMessage(preferences.reason));
    }
    if (rulesRes.status === 'fulfilled' && rulesRes.value) {
      setRules(rulesRes.value.items);
      setRulesError('');
    } else if (rulesRes.status === 'rejected') {
      setRulesError(failureMessage(rulesRes.reason));
    }
    if (available.status === 'fulfilled' && available.value) {
      setSources(available.value);
    } else if (available.status === 'rejected') {
      setSourcesError(failureMessage(available.reason));
    }
    if (scheduled.status === 'fulfilled' && scheduled.value) {
      setRssScheduleTasks(scheduled.value.tasks.filter(item => item.taskKey.startsWith('rss.')));
    }
    setLoadingRules(false);
  }, [form]);

  useEffect(() => { void loadSettings(); }, [loadSettings]);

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
    } catch (err) {
      if (request === activeRequest.current) setActiveError(failureMessage(err));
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

  /** 首次打开下载记录页和手动刷新时请求媒体列表。 */
  const loadMedia = useCallback(async () => {
    setLoadingMedia(true);
    setMediaError('');
    try {
      const result = await downloadRequest<{ items: DownloadMedia[] }>('/media');
      if (result) setMediaItems(result.items);
    } catch (err) {
      setMediaError(failureMessage(err));
    } finally {
      setLoadingMedia(false);
    }
  }, []);

  useEffect(() => { void loadMedia(); }, [loadMedia]);

  /** 按需查询待导入手动种子，也可重新核对指定任务。 */
  async function readPending(hash?: string) {
    setPendingBusy(true);
    setPendingError('');
    try {
      if (hash) await downloadRequest('/manual/' + hash + '/recheck', 'POST', {});
      const result = await downloadRequest<{ items: PendingImport[] }>('/manual/pending');
      setPending(result?.items ?? []);
      if (hash) await loadMedia();
    } catch (err) {
      setPendingError(failureMessage(err));
    } finally {
      setPendingBusy(false);
    }
  }

  /** 提交全局偏好并回读最新值。 */
  async function savePreferences(input: DownloadPreferenceInput, success: string) {
    setError('');
    setMessage('');
    setSaving(true);
    try {
      const saved = await downloadRequest<DownloadPreferences>('/preferences', 'PUT', input);
      if (saved) {
        setSettings(saved);
        setMessage(success);
      }
      return saved;
    } catch (err) {
      if (err instanceof Error) setError(failureMessage(err));
    } finally {
      setSaving(false);
    }
  }

  /** 保存全局配置页参数，启停总开关时同步刷新关联定时任务状态。 */
  async function saveConfig(enabled: boolean, useSavedValues = false) {
    if (!settings) return;
    let config: DownloadConfigForm;
    if (useSavedValues) {
      config = downloadConfig(settings);
    } else {
      const values = await form.validateFields().catch(() => undefined);
      if (!values) return;
      config = {
        ...downloadConfig(settings),
        ...values,
        blockedWords: formatBlockedWords(values.blockedWords),
      };
    }
    const saved = await savePreferences({ ...config, enabled }, '全局配置已保存');
    if (saved) {
      if (!useSavedValues) form.setFieldsValue(downloadConfigFormValues(saved));
      const scheduled = await scheduledTasksRequest<ScheduledTaskOverview>('').catch(() => undefined);
      if (scheduled) setRssScheduleTasks(scheduled.tasks.filter(item => item.taskKey.startsWith('rss.')));
    }
  }

  /** 保存全局技术参数优先级。 */
  async function saveMediaParameters() {
    if (!settings || Object.values(parameterEdits).some(edit => edit.priority === null)) return;
    const priorities = parameterPriorities(settings.options, parameterEdits);
    const saved = await savePreferences(
      { ...downloadConfig(settings), priorities, enabled: settings.enabled },
      '媒体参数优先级已保存',
    );
    if (saved) setParameterEdits({});
  }

  /** 记录参数优先级编辑，撤回到已保存值时移除对应草稿。 */
  function editMediaParameter(option: DownloadOption, change: ParameterEdits[string]) {
    const key = parameterKey(option);
    setParameterEdits(current => {
      const edit = { ...current[key], ...change };
      if (edit.priority === option.priority) delete edit.priority;
      if (Object.keys(edit).length) return { ...current, [key]: edit };
      const next = { ...current };
      delete next[key];
      return next;
    });
  }

  /** 执行只读判定预览：支持全局启用规则、单条已保存规则（{ ruleId }）及抽屉未保存草稿（{ ruleDraft }）。 */
  async function runPreview(
    payload?: { ruleId?: string; ruleDraft?: DownloadRuleInput },
    title = '全局判定预览 · 全部已启用规则',
  ) {
    setError('');
    setPreviewTitle(title);
    setPreviewError('');
    setPreview(undefined);
    setPreviewOpen(true);
    setPreviewing(true);
    try {
      const result = await downloadRequest<{ items: DownloadPreview[] }>('/preview', 'POST', payload ?? {});
      if (result) setPreview(result.items);
    } catch (err) {
      setPreviewError(failureMessage(err));
    } finally {
      setPreviewing(false);
    }
  }

  /** 新建下载规则并刷新规则列表。 */
  async function createRule(input: DownloadRuleInput): Promise<boolean> {
    setRulesError('');
    const created = await downloadRequest<DownloadRuleItem>('/rules', 'POST', input);
    if (!created) return false;
    setRules(current => [...current, created].sort((a, b) => a.sortOrder - b.sortOrder));
    setRulesNotice({ type: 'success', text: `已创建下载规则「${created.name}」` });
    return true;
  }

  /** 更新下载规则，并在修改了 qbCategory 时同步刷新下载列表与提示信息。 */
  async function updateRule(ruleId: string, input: DownloadRuleInput, categoryChanged: boolean): Promise<boolean> {
    setRulesError('');
    const updated = await downloadRequest<DownloadRuleItem>(`/rules/${ruleId}`, 'PUT', input);
    if (!updated) return false;
    setRules(current => current.map(item => (item.id === ruleId ? updated : item)));
    setRulesNotice(
      categoryChanged
        ? {
          type: 'info',
          text: `已更新规则「${updated.name}」并同步迁移关联种子的 qBittorrent 分类（自动 Torrent 管理）；Jellyfin 旧条目将在下次媒体识别检查时自动清理并重识别。`,
        }
        : { type: 'success', text: `已更新下载规则「${updated.name}」` },
    );
    void loadMedia();
    void loadActive({ silent: true });
    return true;
  }

  /** 快速切换单条下载规则启用状态。 */
  async function toggleRuleState(rule: DownloadRuleItem, enabled: boolean): Promise<void> {
    setRulesError('');
    try {
      const updated = await downloadRequest<DownloadRuleItem>(`/rules/${rule.id}/state`, 'PATCH', { enabled });
      if (updated) {
        setRules(current => current.map(item => (item.id === rule.id ? updated : item)));
      }
    } catch (err) {
      setRulesError(failureMessage(err));
    }
  }

  /** 重排全部下载规则优先级顺序。 */
  async function reorderRules(ruleIds: string[]): Promise<void> {
    setRulesError('');
    try {
      const result = await downloadRequest<{ items: DownloadRuleItem[] }>('/rules/order', 'PUT', { ruleIds });
      if (result) {
        setRules(result.items);
        setRulesNotice({ type: 'success', text: '已更新规则匹配优先级顺序' });
      }
    } catch (err) {
      setRulesError(failureMessage(err));
      void loadRulesAndSources();
    }
  }

  /** 删除无媒体引用的下载规则；存在引用时展示后端返回的冲突说明。 */
  async function deleteRule(rule: DownloadRuleItem): Promise<void> {
    setRulesError('');
    try {
      await downloadRequest(`/rules/${rule.id}`, 'DELETE');
      setRules(current => current.filter(item => item.id !== rule.id));
      setRulesNotice({ type: 'success', text: `已删除下载规则「${rule.name}」` });
    } catch (err) {
      setRulesError(failureMessage(err));
    }
  }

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
    } catch (err) {
      if (request === recordRequest.current) {
        setMediaRecords(current => current && { ...current, loading: false, error: failureMessage(err) });
      }
    } finally {
      if (request === recordRequest.current) {
        setMediaRecords(current => current && (current.loading ? { ...current, loading: false } : current));
      }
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
    } catch (err) {
      setMediaError(failureMessage(err));
    } finally {
      setMediaBusyId('');
    }
  }

  /** 切换单部作品的永久保留状态并就地刷新列表行。 */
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
    } catch (err) {
      setMediaError(failureMessage(err));
    } finally {
      setMediaBusyId('');
    }
  }

  /** 一键屏蔽作品或重试清理残留任务，同步更新媒体状态与下载抽屉。 */
  async function blockMedia(media: DownloadMedia) {
    setMediaBusyId(media.id);
    setMediaError('');
    setMediaNotice(undefined);
    try {
      const result = await downloadRequest<BlockMediaResult>('/media/' + media.id + '/block', 'POST', {});
      if (result) {
        setMediaItems(current => current.map(item => item.id === media.id ? {
          ...item,
          status: result.status,
          statusUpdatedAt: result.statusUpdatedAt,
          isEnded: result.isEnded,
          endedAt: result.endedAt,
          cleanupNote: result.cleanupNote,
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
    } catch (err) {
      setMediaError(failureMessage(err));
    } finally {
      setMediaBusyId('');
    }
  }

  /** 取消作品屏蔽，允许后续新出现的资源重新入库。 */
  async function unblockMedia(media: DownloadMedia) {
    setMediaBusyId(media.id);
    setMediaError('');
    setMediaNotice(undefined);
    try {
      const result = await downloadRequest<UnblockMediaResult>('/media/' + media.id + '/block', 'DELETE');
      if (result) {
        setMediaItems(current => current.map(item => item.id === media.id ? { ...item, ...result } : item));
        setMediaNotice({ type: 'success', text: '已取消屏蔽，后续新出现的资源可重新入库' });
      }
    } catch (err) {
      setMediaError(failureMessage(err));
    } finally {
      setMediaBusyId('');
    }
  }

  /** 联动清理 qBittorrent 任务、本地文件与目标 Jellyfin 库条目后彻底删除媒体记录。 */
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
    } catch (err) {
      setMediaError(failureMessage(err));
    } finally {
      setMediaBusyId('');
    }
  }

  /** 关闭媒体详情和文件清单，停止接收当前详情请求的结果。 */
  function closeRecords() {
    recordRequest.current++;
    selectedMedia.current = null;
    setMediaRecords(undefined);
    setEditMediaOpen(false);
    setEditMediaError('');
    setFiles(undefined);
  }

  /** 打开媒体元数据编辑弹窗并回填当前值（兼容剧集、综艺、电影与成人 AV）。 */
  function openEditMedia(media: DownloadMediaDetail) {
    const isSingleFilm = media.type === 'movie' || media.type === 'av';
    const yearValue = media.releaseYear
      ? (media.releaseYear.includes(',') ? media.releaseYear.replace(',', '-') : media.releaseYear)
      : '';
    const seasonDisplay = isSingleFilm ? '' : formatSeasons(media.seasonNumber);
    editMediaForm.setFieldsValue({
      nameZh: media.nameZh ?? '',
      name: media.name ?? '',
      releaseYear: yearValue,
      seasonNumber: seasonDisplay === '-' ? (media.seasonNumber ?? '') : seasonDisplay,
    });
    setEditMediaError('');
    setEditMediaOpen(true);
  }

  /** 提交媒体元数据修改，并同步刷新抽屉、媒体列表与活跃任务。 */
  async function saveEditMedia() {
    const currentMedia = mediaRecords?.media;
    if (!currentMedia) return;
    const values = await editMediaForm.validateFields().catch(() => undefined);
    if (!values) return;
    const isSingleFilm = currentMedia.type === 'movie' || currentMedia.type === 'av';
    setEditMediaSaving(true);
    setEditMediaError('');
    try {
      const updated = await downloadRequest<DownloadMediaDetail>('/media/' + currentMedia.id, 'PATCH', {
        nameZh: values.nameZh ?? null,
        name: values.name ?? null,
        releaseYear: values.releaseYear ?? null,
        ...(isSingleFilm ? {} : { seasonNumber: values.seasonNumber ?? '' }),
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
    } catch (err) {
      setEditMediaError(failureMessage(err));
    } finally {
      setEditMediaSaving(false);
    }
  }

  /** 重试或复查后，只刷新仍处于打开状态的同一媒体。 */
  async function updateRecord(id: string, action: 'retry' | 'recheck') {
    const media = selectedMedia.current;
    if (!media) return;
    const setBusy = action === 'retry' ? setRetryId : setRecheckId;
    const showError = (errText?: string) => setMediaRecords(current => current?.media.id === media.id ? { ...current, error: errText } : current);
    setBusy(id);
    showError();
    try {
      const result = await downloadRequest('/queue/' + id + '/' + action, 'POST', {});
      if (result && selectedMedia.current?.id === media.id) await loadRecords(media);
      if (result) void loadActive({ silent: true });
    } catch (err) {
      showError(failureMessage(err));
    } finally {
      setBusy('');
    }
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
    } catch (err) {
      setActiveError(failureMessage(err));
    } finally {
      setRecheckId('');
    }
  }

  /** 从「下载中」任务行直接打开对应作品的下载记录抽屉。 */
  function openMediaFromActive(item: ActiveDownloadItem) {
    const existing = mediaItems.find(media => media.id === item.mediaId);
    const inferredType: RssMediaType = item.mediaType
      ?? (item.type === 'av' ? 'av' : item.type === 'movie' ? 'movie' : 'series');
    const target: DownloadMedia = existing ?? {
      id: item.mediaId,
      type: inferredType,
      name: item.name,
      nameZh: item.nameZh,
      displayName: item.displayName,
      releaseYear: item.releaseYear,
      seasonNumber: item.seasonNumber ?? '',
      createdAt: item.createdAt,
      isEnded: item.type === 'season' || item.type === 'movie' || item.type === 'av',
      endedAt: null,
      status: 'active',
      statusUpdatedAt: null,
      cleanupNote: null,
      ruleId: item.ruleId,
      ruleName: item.ruleName,
      jellyfinLibraryId: item.jellyfinLibraryId,
      jellyfinLibraryName: item.jellyfinLibraryName,
      qbCategory: item.qbCategory,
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
    } catch (err) {
      setFiles(current => current?.id === record.id ? { ...current, error: failureMessage(err) } : current);
    }
  }

  /** 识别一条标题以收录字典（成人标题走本地纯正则番号提取，绝不调用 AI）。 */
  async function inspect() {
    setInspecting(true);
    setInspectMessage(undefined);
    try {
      const result = await downloadRequest<{
        mediaType?: RssMediaType;
        name?: string | null;
        nameZh?: string | null;
        parseStatus: string;
        parseError: string | null;
      }>('/inspect', 'POST', { title: inspectTitle });
      if (!result) return;
      const fresh = await downloadRequest<DownloadPreferences>('/preferences');
      if (fresh) setSettings(current => current ? { ...current, options: fresh.options } : fresh);
      if (result.parseStatus === 'parsed') {
        const summary = result.mediaType === 'av' && result.name
          ? `纯正则提取番号成功：${result.name}`
          : '识别完成，技术参数字典已刷新';
        setInspectMessage({ type: 'success', text: summary });
      } else {
        setInspectMessage({ type: 'warning', text: result.parseError ?? '该标题需要人工确认' });
      }
    } catch (err) {
      setInspectMessage({ type: 'error', text: failureMessage(err) });
    } finally {
      setInspecting(false);
    }
  }

  // 聚合「下载记录」可用的媒体库筛选项（兼顾在线媒体库与已存记录关联库）。
  const libraryFilterOptions = useMemo(() => {
    const map = new Map<string, string>();
    for (const lib of sources?.libraries ?? []) map.set(lib.id, lib.name);
    for (const rule of rules) map.set(rule.jellyfinLibraryId, rule.jellyfinLibraryName);
    for (const item of mediaItems) {
      if (item.jellyfinLibraryId) {
        map.set(item.jellyfinLibraryId, item.jellyfinLibraryName || item.jellyfinLibraryId);
      }
    }
    return [
      { value: 'all', label: '全部媒体库' },
      ...[...map.entries()].map(([id, name]) => ({ value: id, label: name })),
    ];
  }, [sources, rules, mediaItems]);

  const normalizedMediaKeyword = mediaKeyword.trim().toLowerCase();
  const filteredMediaItems = mediaItems.filter(item => {
    const itemType = item.type ?? 'series';
    if (mediaTypeFilter !== 'all' && itemType !== mediaTypeFilter) return false;
    if (mediaLibraryFilter !== 'all' && item.jellyfinLibraryId !== mediaLibraryFilter) return false;
    if (!normalizedMediaKeyword) return true;
    if (matchesReleaseYearKeyword(item.releaseYear, normalizedMediaKeyword)) return true;
    return [
      item.nameZh,
      item.name,
      item.ruleName,
      item.jellyfinLibraryName,
      item.qbCategory,
      itemType === 'av'
        ? '成人 av'
        : itemType === 'movie'
          ? (isMovieCollectionYear(item.releaseYear) ? '电影合集' : '电影')
          : itemType === 'variety'
            ? '综艺 ' + formatSeasons(item.seasonNumber)
            : formatSeasons(item.seasonNumber),
    ].some(field => field?.toLowerCase().includes(normalizedMediaKeyword));
  });
  const mediaPageSize = 15;
  const maxMediaPage = Math.max(1, Math.ceil(filteredMediaItems.length / mediaPageSize));
  const safeMediaPage = Math.min(mediaPage, maxMediaPage);
  const editingIsAv = mediaRecords?.media.type === 'av';
  const editingIsMovie = mediaRecords?.media.type === 'movie';

  return (
    <main className={'workspace ' + styles.page}>
      <div className={styles.heading}>
        <h1>RSS 下载</h1>
        {settings && (
          <div className={styles.headingTags}>
            <Tag color={settings.enabled ? 'green' : undefined}>
              {settings.enabled ? '自动下载已开启' : '自动下载已关闭'}
            </Tag>
            {settings.retentionCleanupEnabled && (
              <Link href="/admin/scheduled-tasks" className={styles.scheduleTagLink}>
                <Tag color="processing">完结定时清理已开启</Tag>
              </Link>
            )}
          </div>
        )}
      </div>
      {error && (
        <Alert
          type="error"
          showIcon
          title={error}
          action={!settings && <Button size="small" onClick={() => void loadSettings()}>重试</Button>}
        />
      )}
      {message && <Alert type="success" showIcon closable onClose={() => setMessage('')} title={message} />}

      <Tabs
        className={styles.tabs}
        activeKey={activeTab}
        onChange={key => {
          setActiveTab(key);
          if (key === 'active') void loadActive({ silent: true });
          if (key === 'records') void loadMedia();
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
          {
            key: 'records',
            label: '下载记录',
            children: (
              <section className={'surface ' + styles.panel} aria-label="下载记录">
                {mediaError && <Alert className={styles.sourcesAlert} type="error" showIcon title={mediaError} />}
                {mediaNotice && (
                  <Alert
                    className={styles.sourcesAlert}
                    type={mediaNotice.type}
                    showIcon
                    title={mediaNotice.text}
                    closable
                    onClose={() => setMediaNotice(undefined)}
                  />
                )}
                <div className={styles.recordActions}>
                  <div className={styles.recordFilters}>
                    <Input
                      allowClear
                      prefix={<SearchOutlined aria-hidden="true" />}
                      aria-label="搜索下载记录"
                      placeholder="搜索片名、番号、年份或规则"
                      value={mediaKeyword}
                      onChange={event => {
                        setMediaKeyword(event.target.value);
                        setMediaPage(1);
                      }}
                      className={styles.mediaSearch}
                    />
                    <Select
                      aria-label="按 Jellyfin 媒体库筛选"
                      value={mediaLibraryFilter}
                      options={libraryFilterOptions}
                      onChange={value => {
                        setMediaLibraryFilter(value);
                        setMediaPage(1);
                      }}
                      className={styles.libraryFilter}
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
                        { value: 'av', label: '成人(AV)' },
                      ]}
                    />
                  </div>
                  <div className={styles.recordButtons}>
                    <Button onClick={() => { setPendingOpen(true); void readPending(); }}>待导入任务</Button>
                    <Button icon={<ReloadOutlined aria-hidden="true" />} onClick={() => void loadMedia()} loading={loadingMedia}>
                      刷新
                    </Button>
                  </div>
                </div>
                <MediaList
                  items={filteredMediaItems}
                  loading={loadingMedia}
                  busyId={mediaBusyId}
                  page={safeMediaPage}
                  pageSize={mediaPageSize}
                  onPageChange={setMediaPage}
                  emptyText={
                    normalizedMediaKeyword || mediaTypeFilter !== 'all' || mediaLibraryFilter !== 'all'
                      ? '没有匹配的媒体记录'
                      : '暂无媒体记录'
                  }
                  retentionEnabled={Boolean(settings?.retentionCleanupEnabled)}
                  fallbackRetentionDays={settings?.retentionDays ?? 60}
                  showRecords={media => void loadRecords(media)}
                  onFollow={media => void followMedia(media)}
                  onToggleRetention={(media, keepForever) => void toggleRetention(media, keepForever)}
                  onBlock={media => void blockMedia(media)}
                  onUnblock={media => void unblockMedia(media)}
                  onDelete={media => void deleteMedia(media)}
                />
              </section>
            ),
          },
          {
            key: 'rules',
            label: rules.length > 0 ? `下载规则 (${rules.length})` : '下载规则',
            children: (
              <RssDownloadRules
                rules={rules}
                loading={loadingRules}
                error={rulesError}
                notice={rulesNotice}
                onClearNotice={() => setRulesNotice(undefined)}
                sources={sources}
                options={settings?.options ?? []}
                previewing={previewing}
                onRefresh={() => void loadRulesAndSources()}
                onPreviewGlobal={() => void runPreview({}, '全局判定预览 · 全部已启用规则')}
                onPreviewRule={(ruleId, ruleName) => void runPreview({ ruleId }, `单规则判定预览 · ${ruleName}`)}
                onPreviewDraft={ruleDraft => void runPreview({ ruleDraft }, `草稿判定预览 · ${ruleDraft.name || '未命名规则'}`)}
                onCreateRule={createRule}
                onUpdateRule={updateRule}
                onToggleRuleState={toggleRuleState}
                onReorderRules={reorderRules}
                onDeleteRule={deleteRule}
              />
            ),
          },
          {
            key: 'parameters',
            label: '媒体参数',
            children: (
              <section className={'surface ' + styles.panel} aria-label="媒体参数">
                {settings ? (
                  <RssMediaParameters
                    options={settings.options}
                    edits={parameterEdits}
                    saving={saving}
                    onEdit={editMediaParameter}
                    onSave={() => void saveMediaParameters()}
                    onInspect={() => setInspectOpen(true)}
                  />
                ) : (
                  !error && <Spin aria-label="读取媒体参数" />
                )}
              </section>
            ),
          },
          { key: 'notifications', label: '通知', children: <RssDownloadNotifications /> },
          {
            key: 'settings',
            label: '全局配置',
            forceRender: true,
            children: (
              <section className={'surface ' + styles.panel + ' ' + styles.configPanel} aria-label="全局配置">
                <p className={styles.scope}>
                  管理整个 RSS 自动下载模块的全局总开关、队列限速、非正片过滤与公共屏蔽词；目标媒体库、qBittorrent 分类、订阅源及各规则保留天数请在「下载规则」页签按规则独立配置。
                </p>
                {sourcesError && (
                  <Alert
                    className={styles.sourcesAlert}
                    type="warning"
                    showIcon
                    title={sourcesError}
                    action={<Button size="small" onClick={() => void loadSettings()}>重新读取</Button>}
                  />
                )}
                {!settings && !error && <Spin aria-label="读取配置" />}
                <Form form={form} layout="vertical" hidden={!settings} disabled={saving}>
                  <div className={styles.settingPairs}>
                    <Form.Item
                      name="queueAddIntervalSeconds"
                      label="添加间隔（秒）"
                      rules={[{ required: true, message: '请填写添加间隔' }]}
                      extra="向 qBittorrent 连续提交下载任务之间的全局最小时间间隔。"
                    >
                      <InputNumber min={0} precision={0} className={styles.number} />
                    </Form.Item>
                    <Form.Item
                      name="retentionDays"
                      label="兜底完结保留天数（天）"
                      rules={[{ required: true, message: '请填写兜底完结保留天数' }]}
                      extra="各媒体优先适用所属下载规则的保留天数；仅当未关联规则时按此兜底天数计算。"
                    >
                      <InputNumber min={1} max={3650} precision={0} className={styles.number} />
                    </Form.Item>
                  </div>
                  <div className={styles.settingPairs}>
                    <Form.Item
                      name="excludeExtraVideos"
                      label="过滤预告/花絮/样片"
                      valuePropName="checked"
                      extra="剧集与综艺选文件时排除预告、花絮、片花及样片（trailer / sample / extra 等）；电影与成人 (AV) 默认全文件下载。"
                    >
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
                  <Form.Item
                    name="blockedWords"
                    label={
                      <span className={styles.blockedWordsLabel}>
                        <span>全局公共屏蔽词</span>
                        {Boolean(blockedWordsDraft?.length) && (
                          <span className={styles.blockedWordsCount}>共 {blockedWordsDraft?.length} 个</span>
                        )}
                      </span>
                    }
                    rules={[{
                      validator: async (_, raw: string[] | undefined) => {
                        const words = normalizeBlockedWordList(raw);
                        if (words.length > 500 || words.some(word => word.length > 128 || /[\u0000-\u001f\u007f]/u.test(word))) {
                          throw new Error('屏蔽词最多 500 个，每项最多 128 字符');
                        }
                      },
                    }]}
                    extra="在进入标题识别与任何下载规则评估前全局最先拦截（区分大小写）；单规则专属排除词可在对应下载规则中配置。"
                  >
                    <KeywordsTagInput placeholder="输入全局公共屏蔽词后按回车添加，支持多行粘贴" />
                  </Form.Item>
                  <Space wrap>
                    <Button
                      type="primary"
                      icon={<SaveOutlined aria-hidden="true" />}
                      loading={saving}
                      onClick={() => void saveConfig(Boolean(settings?.enabled))}
                    >
                      保存全局配置
                    </Button>
                    <Button
                      icon={<EyeOutlined aria-hidden="true" />}
                      loading={previewing}
                      onClick={() => void runPreview({}, '全局判定预览 · 全部已启用规则')}
                    >
                      全局判定预览
                    </Button>
                    <Popconfirm
                      title={settings?.enabled ? '关闭自动下载？' : '启用自动下载？'}
                      description={settings?.enabled
                        ? '暂停后台扫描、队列添加和整季替换清理。'
                        : '后台将按已启用的下载规则扫描其选定的订阅源并自动下发匹配任务。'}
                      okText="确认"
                      cancelText="取消"
                      onConfirm={() => void saveConfig(!settings?.enabled, Boolean(settings?.enabled))}
                    >
                      <Button danger={settings?.enabled}>
                        {settings?.enabled ? '关闭自动下载' : '启用自动下载'}
                      </Button>
                    </Popconfirm>
                  </Space>
                </Form>
              </section>
            ),
          },
        ]}
      />

      <Modal title="待导入任务" open={pendingOpen} onCancel={() => setPendingOpen(false)} footer={null}>
        {pendingError && <Alert className={styles.sourcesAlert} type="error" title={pendingError} showIcon />}
        <Table
          dataSource={pending}
          loading={pendingBusy}
          rowKey="torrentHash"
          size="small"
          pagination={false}
          locale={{ emptyText: '暂无待导入任务' }}
          columns={[
            { title: 'qB 分类', dataIndex: 'category', width: 130, render: (cat: string) => cat || '-' },
            { title: '待核对原因 / 状态', render: (_, item) => item.message ?? '等待文件清单' },
            {
              title: '操作',
              width: 96,
              align: 'right',
              render: (_, item) => (
                <Button size="small" disabled={pendingBusy} onClick={() => void readPending(item.torrentHash)}>
                  重新核对
                </Button>
              ),
            },
          ]}
        />
      </Modal>

      <Drawer
        open={Boolean(mediaRecords)}
        placement="right"
        size="min(760px, 100vw)"
        focusable={{ focusTriggerAfterClose: true, trap: true }}
        onClose={closeRecords}
        title={mediaRecords ? <MediaDrawerTitle media={mediaRecords.media} /> : '媒体详情'}
      >
        {mediaRecords && (
          <div className={styles.detailDrawerBody}>
            {mediaRecords.error && <Alert className={styles.sourcesAlert} type="error" showIcon title={mediaRecords.error} />}
            <MediaDetailSummary
              media={mediaRecords.media}
              retentionEnabled={Boolean(settings?.retentionCleanupEnabled)}
              fallbackRetentionDays={settings?.retentionDays ?? 60}
              onEdit={() => openEditMedia(mediaRecords.media)}
            />
            <RecordList
              key={mediaRecords.media.id}
              items={mediaRecords.items}
              loading={mediaRecords.loading}
              mediaStatus={mediaRecords.media.status}
              following={mediaBusyId === mediaRecords.media.id}
              onFollow={() => void followMedia(mediaRecords.media)}
              retryId={retryId}
              recheckId={recheckId}
              refresh={() => void loadRecords(mediaRecords.media)}
              retry={id => void updateRecord(id, 'retry')}
              recheck={id => void updateRecord(id, 'recheck')}
            />
          </div>
        )}
      </Drawer>

      <Modal open={previewOpen} zIndex={1100} title={previewTitle} width={780} footer={null} onCancel={() => setPreviewOpen(false)}>
        {previewError ? (
          <Alert type="error" showIcon title={previewError} />
        ) : (
          <PreviewList items={preview} loading={previewing} />
        )}
      </Modal>

      <Modal open={Boolean(files)} zIndex={1100} title={(files?.title ?? '') + ' · 文件清单'} footer={null} onCancel={() => setFiles(undefined)}>
        {files?.error ? (
          <Alert type="error" showIcon title={files.error} />
        ) : files?.items ? (
          <List
            dataSource={files.items}
            rowKey="index"
            locale={{ emptyText: '暂无可核对的文件' }}
            renderItem={file => (
              <List.Item>
                <div className={styles.file}>
                  <span>{file.name}</span>
                  <Tag color={file.priority > 0 ? 'processing' : undefined}>{file.priority > 0 ? '选中' : '跳过'}</Tag>
                </div>
              </List.Item>
            )}
          />
        ) : (
          <Spin />
        )}
      </Modal>

      <Modal
        open={inspectOpen}
        title="识别 RSS 标题"
        okText="识别"
        cancelText="取消"
        confirmLoading={inspecting}
        okButtonProps={{ disabled: !inspectTitle.trim() }}
        onOk={() => void inspect()}
        onCancel={() => { setInspectOpen(false); setInspectMessage(undefined); }}
      >
        <Input.TextArea
          rows={4}
          maxLength={2048}
          aria-label="RSS 文章标题"
          placeholder="粘贴一条 RSS 文章标题测试解析（成人 AV 标题走本地纯正则提取番号，不调用 AI）"
          value={inspectTitle}
          onChange={event => setInspectTitle(event.target.value)}
        />
        {inspectMessage && <Alert type={inspectMessage.type} showIcon title={inspectMessage.text} className={styles.modalAlert} />}
      </Modal>

      <Modal
        open={editMediaOpen}
        forceRender
        zIndex={1100}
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
          <Form.Item
            name="name"
            label={editingIsAv ? '标准番号' : '英文名称'}
            rules={editingIsAv ? [{ required: true, whitespace: true, message: '成人 (AV) 记录必须保留明确的番号' }] : undefined}
          >
            <Input
              allowClear
              maxLength={255}
              placeholder={editingIsAv ? '如 DSOD-151（自动转为大写）' : '如 Dragon Ball Z'}
            />
          </Form.Item>
          <Form.Item name="nameZh" label={editingIsAv ? '中文标题 / 备注（可选）' : '中文名称'}>
            <Input
              allowClear
              maxLength={255}
              placeholder={editingIsAv ? '可选备注名称' : '如 龙珠Z（中英文名称至少填写一项）'}
            />
          </Form.Item>
          <Form.Item
            name="releaseYear"
            label="发行年份"
            rules={editingIsAv ? undefined : [{ required: true, message: '请填写发行年份' }]}
            extra={editingIsAv
              ? '成人 (AV) 记录可留空，或填写四位年份。'
              : editingIsMovie
                ? '单部电影填四位年份（如 2026），跨年合集可填区间（如 2004-2017）。'
                : '填写四位发行年份（如 1989）。'}
          >
            <Input
              allowClear
              maxLength={16}
              placeholder={editingIsAv ? '可选四位年份' : editingIsMovie ? '如 2026 或 2004-2017' : '如 1989'}
            />
          </Form.Item>
          {!editingIsMovie && !editingIsAv && (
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
          title="仅更新数据库中的媒体标识信息，不修改已落盘目录、qBittorrent 种子或历史下载记录中的已选集号。"
        />
      </Modal>
    </main>
  );
}

/** 渲染右侧媒体详情抽屉标题，中英文并存时同步展示副标题。 */
function MediaDrawerTitle({ media }: { media: DownloadMedia }) {
  const { primary, secondary } = mediaTitleParts(media);
  const isAv = media.type === 'av';
  const isMovie = media.type === 'movie';
  const yearLabel = formatReleaseYear(media.releaseYear);
  const suffix = isAv
    ? ''
    : isMovie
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

/** 渲染作品生命周期保留状态胶囊及异常说明提示（优先使用作品归属规则的保留天数）。 */
function MediaStatusTag({
  media,
  retentionEnabled,
  fallbackRetentionDays,
  hideNoteIcon = false,
}: {
  media: DownloadMedia;
  retentionEnabled: boolean;
  fallbackRetentionDays: number;
  hideNoteIcon?: boolean;
}) {
  const effectiveDays = media.retentionDays ?? fallbackRetentionDays;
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
      const targetDay = estimatedCleanupDate(media.endedAt, effectiveDays);
      return (
        <span className={styles.statusCell}>
          <Tooltip title={'完结时间：' + downloadTime(media.endedAt) + '，满 ' + effectiveDays + ' 天后清理'}>
            <Tag color="warning">待删除</Tag>
          </Tooltip>
          {targetDay && <span className={styles.statusMeta}>{targetDay}</span>}
          {noteIcon}
        </span>
      );
    }
    return (
      <span className={styles.statusCell}>
        <Tooltip title={'完结时间：' + downloadTime(media.endedAt) + `（保留策略 ${effectiveDays} 天，定时清理未开启）`}>
          <Tag>已完结</Tag>
        </Tooltip>
        {noteIcon}
      </span>
    );
  }
  if (media.type === 'av') {
    return (
      <span className={styles.statusCell}>
        <Tag color="magenta">成人 (AV)</Tag>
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

/** 展示媒体基础元数据、归属规则/媒体库、落盘目录、清理说明与折叠态 RSS 简介。 */
function MediaDetailSummary({
  media,
  retentionEnabled,
  fallbackRetentionDays,
  onEdit,
}: {
  media: DownloadMediaDetail;
  retentionEnabled: boolean;
  fallbackRetentionDays: number;
  onEdit: () => void;
}) {
  const isAv = media.type === 'av';
  const isMovie = media.type === 'movie';
  const isSingleFilm = isMovie || isAv;
  const isCollection = isMovie && isMovieCollectionYear(media.releaseYear);
  const effectiveDays = media.retentionDays ?? fallbackRetentionDays;
  const hasDescription = Boolean(media.descriptionText || (media.descriptionImageCount ?? 0) > 0);

  const metaItems: Array<{ key: string; label: string; children: React.ReactNode; span?: number }> = [
    {
      key: 'type',
      label: '媒体类型',
      children: isAv
        ? <Tag color="magenta">成人 (AV)</Tag>
        : isMovie
          ? <Space size={6}><Tag color="purple">电影</Tag>{isCollection && <Tag color="orange">合集</Tag>}</Space>
          : media.type === 'variety'
            ? <Tag color="cyan">综艺</Tag>
            : <Tag color="blue">剧集</Tag>,
    },
    {
      key: 'status',
      label: '保留状态',
      children: (
        <MediaStatusTag
          media={media}
          retentionEnabled={retentionEnabled}
          fallbackRetentionDays={fallbackRetentionDays}
          hideNoteIcon
        />
      ),
    },
    {
      key: 'library',
      label: '目标媒体库',
      children: media.jellyfinLibraryName || '-',
    },
    {
      key: 'rule',
      label: '归属规则 / 分类',
      children: [
        media.ruleName || '未关联规则',
        media.qbCategory ? `分类 ${media.qbCategory}` : null,
        `保留 ${effectiveDays} 天`,
      ].filter(Boolean).join(' · '),
    },
    {
      key: 'year',
      label: '发行年份',
      children: formatReleaseYear(media.releaseYear),
    },
    ...(!isSingleFilm ? [{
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
      label: isSingleFilm ? '入库完结时间' : '完结时间',
      children: <span className={styles.detailTime}>{downloadTime(media.endedAt)}</span>,
    }] : []),
    ...(media.statusUpdatedAt ? [{
      key: 'statusUpdatedAt',
      label: '状态变更时间',
      children: <span className={styles.detailTime}>{downloadTime(media.statusUpdatedAt)}</span>,
    }] : []),
  ];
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
    ...(!isSingleFilm && media.mixedDir ? [{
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
        <Button size="small" icon={<EditOutlined aria-hidden="true" />} onClick={onEdit}>编辑</Button>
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

/** 展示媒体与剧季列表，支持媒体库归属回显、追更、永久保留切换、一键屏蔽与彻底删除。 */
function MediaList({
  items,
  loading,
  busyId,
  page,
  pageSize,
  onPageChange,
  emptyText,
  retentionEnabled,
  fallbackRetentionDays,
  showRecords,
  onFollow,
  onToggleRetention,
  onBlock,
  onUnblock,
  onDelete,
}: {
  items: DownloadMedia[];
  loading: boolean;
  busyId: string;
  page: number;
  pageSize: number;
  onPageChange: (page: number) => void;
  emptyText: string;
  retentionEnabled: boolean;
  fallbackRetentionDays: number;
  showRecords: (media: DownloadMedia) => void;
  onFollow: (media: DownloadMedia) => void;
  onToggleRetention: (media: DownloadMedia, keepForever: boolean) => void;
  onBlock: (media: DownloadMedia) => void;
  onUnblock: (media: DownloadMedia) => void;
  onDelete: (media: DownloadMedia) => void;
}) {
  return (
    <Table<DownloadMedia>
      rowKey="id"
      size="small"
      tableLayout="fixed"
      loading={loading}
      dataSource={items}
      pagination={{ current: page, pageSize, hideOnSinglePage: true, showSizeChanger: false, onChange: onPageChange }}
      scroll={{ x: 1150 }}
      locale={{ emptyText }}
      columns={[
        {
          title: '媒体 / 番号',
          dataIndex: 'displayName',
          width: 240,
          className: styles.nameCell,
          render: (_, media) => {
            const { primary, secondary } = mediaTitleParts(media);
            if (!primary) return '-';
            const isCollection = media.type === 'movie' && isMovieCollectionYear(media.releaseYear);
            const typeTag = media.type === 'av'
              ? <Tag color="magenta">成人 (AV)</Tag>
              : media.type === 'movie'
                ? <><Tag color="purple">电影</Tag>{isCollection && <Tag color="orange">合集</Tag>}</>
                : media.type === 'variety'
                  ? <Tag color="cyan">综艺</Tag>
                  : <Tag color="blue">剧集</Tag>;
            return (
              <div className={styles.mediaName}>
                <div className={styles.mediaNameRow}>
                  <span className={styles.mediaNamePrimary}>{primary}</span>
                  {typeTag}
                </div>
                {secondary && <span className={styles.mediaNameSecondary}>{secondary}</span>}
              </div>
            );
          },
        },
        {
          title: '媒体库 / 规则',
          width: 190,
          render: (_, media) => (
            <div className={styles.mediaName}>
              <span className={styles.mediaNamePrimary}>{media.jellyfinLibraryName || '-'}</span>
              {(media.ruleName || media.qbCategory) && (
                <span className={styles.mediaNameSecondary}>
                  {[media.ruleName, media.qbCategory ? `[${media.qbCategory}]` : null].filter(Boolean).join(' ')}
                </span>
              )}
            </div>
          ),
        },
        {
          title: '年份',
          dataIndex: 'releaseYear',
          width: 92,
          align: 'center',
          render: value => formatReleaseYear(value),
        },
        {
          title: '季号',
          dataIndex: 'seasonNumber',
          width: 80,
          align: 'center',
          render: (value: string, media) => (media.type === 'movie' || media.type === 'av' ? '-' : formatSeasons(value)),
        },
        {
          title: '创建时间',
          dataIndex: 'createdAt',
          width: 146,
          align: 'center',
          render: (value: string | null) => value
            ? <time className={styles.recordTime} dateTime={value}>{downloadTime(value)}</time>
            : '-',
        },
        {
          title: '保留状态',
          width: 184,
          render: (_, media) => (
            <MediaStatusTag
              media={media}
              retentionEnabled={retentionEnabled}
              fallbackRetentionDays={fallbackRetentionDays}
            />
          ),
        },
        {
          title: '操作',
          width: 236,
          align: 'right',
          render: (_, media) => {
            const busy = busyId === media.id;
            const isAv = media.type === 'av';
            const isMovie = media.type === 'movie';
            const isSingleFilm = isMovie || isAv;
            const yearLabel = formatReleaseYear(media.releaseYear);
            const title = (media.displayName ?? '未命名媒体') + (isAv
              ? ''
              : isMovie
                ? (yearLabel !== '-' ? ' ' + yearLabel : '')
                : ' ' + formatSeasons(media.seasonNumber));
            const deleteConfirm = (
              <Popconfirm
                title={'确认删除「' + title + '」？'}
                description={media.status === 'candidate'
                  ? '将删除该待追更综艺及其已收录的全部候选记录；不保留屏蔽规则，后续 RSS 若再次出现可能重新收录。'
                  : media.status === 'blocked' || media.status === 'cleaned'
                    ? '将清理可能残留的 qBittorrent 任务与目标 Jellyfin 库条目，并彻底删除该条媒体记录。'
                    : '将删除关联的 qBittorrent 任务、本地文件、目标 Jellyfin 库对应条目及本系统所有下载记录；不保留屏蔽规则。'}
                okText="确认删除"
                okButtonProps={{ danger: true }}
                cancelText="取消"
                onConfirm={() => onDelete(media)}
              >
                <Button type="link" size="small" danger loading={busy}>删除</Button>
              </Popconfirm>
            );
            if (media.status === 'candidate') {
              const count = media.candidateCount ?? 0;
              return (
                <div className={styles.mediaActions}>
                  <Button type="link" size="small" aria-label={title + '详情'} onClick={() => showRecords(media)}>详情</Button>
                  <Popconfirm
                    title={'确认追更「' + title + '」？'}
                    description={count > 0
                      ? `将立即把已收录的 ${count} 条候选全部加入下载队列（含全季包时优先全季），并持续自动追更新期。`
                      : '将切换为追更状态，后续新出现的期数与全季包将自动下载。'}
                    okText="确认追更"
                    cancelText="取消"
                    onConfirm={() => onFollow(media)}
                  >
                    <Button type="link" size="small" loading={busy}>追更</Button>
                  </Popconfirm>
                  <Popconfirm
                    title={'确认屏蔽「' + title + '」？'}
                    description="将清空已收录候选，并按中/英文名、季号和年份禁止后续再收录或入库。"
                    okText="确认屏蔽"
                    okButtonProps={{ danger: true }}
                    cancelText="取消"
                    onConfirm={() => onBlock(media)}
                  >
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
                  <Popconfirm
                    title={'取消屏蔽「' + title + '」？'}
                    description={isAv
                      ? '取消屏蔽后，后续新出现的相同番号资源将重新允许入库。'
                      : isMovie
                        ? '取消屏蔽后，后续新出现的同片名电影将重新允许入库。'
                        : '取消屏蔽后，后续新出现的分集或全集将重新允许入库。'}
                    okText="确认"
                    cancelText="取消"
                    onConfirm={() => onUnblock(media)}
                  >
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
                <Popconfirm
                  title={'确认屏蔽「' + title + '」？'}
                  description={isSingleFilm
                    ? (media.status === 'cleaned'
                      ? '将删除关联下载记录与目标 Jellyfin 库残留条目，并禁止后续再入库。'
                      : '将删除关联 qBittorrent 任务、本地文件、下载记录与目标 Jellyfin 库对应条目，并禁止后续再入库。')
                    : (media.status === 'cleaned'
                      ? '将删除关联下载记录与目标 Jellyfin 库残留媒体，并按中/英文名、季号和年份禁止后续再入库。'
                      : '将删除关联分集/全集的 qBittorrent 任务、本地文件、下载记录与目标 Jellyfin 库对应媒体，并禁止后续再入库。')}
                  okText="确认屏蔽"
                  okButtonProps={{ danger: true }}
                  cancelText="取消"
                  onConfirm={() => onBlock(media)}
                >
                  <Button type="link" size="small" danger loading={busy}>屏蔽</Button>
                </Popconfirm>
                {deleteConfirm}
              </div>
            );
          },
        },
      ]}
    />
  );
}

const previewStatusRank: Record<DownloadPreview['status'], number> = {
  matched: 0,
  candidate: 1,
  deferred: 2,
  category_unavailable: 3,
  needs_review: 4,
  analysis_error: 5,
  duplicate: 6,
  blocked: 7,
  filtered: 8,
};

/** 展示多规则匹配预览结果（命中与待追更优先置顶）、汇总计数、命中规则/媒体库/分类与解析出的技术规格。 */
function PreviewList({ items, loading }: { items?: DownloadPreview[]; loading: boolean }) {
  if (loading) return <Spin aria-label="正在生成预览" />;
  if (!items) return null;
  const matchedCount = items.filter(item => item.status === 'matched').length;
  const candidateCount = items.filter(item => item.status === 'candidate').length;
  const sortedItems = [...items].sort((left, right) => previewStatusRank[left.status] - previewStatusRank[right.status]);
  return (
    <>
      {items.length > 0 && (
        <Space size={6} wrap style={{ marginBottom: 10 }}>
          <Tag>{`共 ${items.length} 条`}</Tag>
          <Tag color={matchedCount > 0 ? 'green' : undefined}>{`匹配 ${matchedCount}`}</Tag>
          {candidateCount > 0 && <Tag color="geekblue">{`待追更 ${candidateCount}`}</Tag>}
          <Tag>{`其余 ${items.length - matchedCount - candidateCount}`}</Tag>
        </Space>
      )}
      <List
        dataSource={sortedItems}
        pagination={{ pageSize: 8, hideOnSinglePage: true, showSizeChanger: false }}
      rowKey={item => JSON.stringify([item.feedUid, item.articleId])}
      locale={{ emptyText: '所选订阅源暂无文章' }}
      renderItem={item => {
        const mediaType = item.analysis?.mediaType;
        return (
          <List.Item>
            <Collapse
              size="small"
              className={styles.entry}
              items={[{
                key: item.articleId,
                label: (
                  <span className={styles.entryTitle}>
                    <span>{item.displayName ?? item.title}</span>
                    {mediaType === 'av' && <Tag color="magenta">成人 (AV)</Tag>}
                    {mediaType === 'movie' && <Tag color="purple">电影</Tag>}
                    {mediaType === 'variety' && <Tag color="cyan">综艺</Tag>}
                    {mediaType === 'series' && <Tag color="blue">剧集</Tag>}
                    {mediaType === 'movie' && isMovieCollectionYear(item.analysis?.releaseYear) && <Tag color="orange">合集</Tag>}
                    <Tag color={item.status === 'matched' ? 'green' : item.status === 'candidate' ? 'geekblue' : undefined}>
                      {previewStatus[item.status]}
                    </Tag>
                  </span>
                ),
                children: (
                  <>
                    <p>{item.title}</p>
                    <p>{item.feedName} · {item.reason}</p>
                    {item.analysis && (
                      <p>
                        {[
                          mediaType === 'av'
                            ? `纯正则番号：${item.analysis.name ?? '未提取到'}（全文件下载）`
                            : mediaType === 'movie'
                              ? (isMovieCollectionYear(item.analysis.releaseYear) ? '电影合集（默认全下载）' : '电影（默认全下载）')
                              : downloadEpisodes(
                                item.analysis.seasonNumber,
                                item.episodes || item.analysis.episodes || '',
                                item.analysis.isSeasonPackCandidate,
                              ),
                          item.analysis.releaseYear ? formatReleaseYear(item.analysis.releaseYear) : null,
                          item.analysis.resolution,
                          item.analysis.videoCodec,
                          item.analysis.audioCodec,
                          item.analysis.releaseGroup,
                          ...item.analysis.dynamicRanges,
                        ].filter(Boolean).join(' · ')}
                      </p>
                    )}
                    <Space size={6} wrap>
                      {item.ruleName && <Tag color="processing">{`规则：${item.ruleName}`}</Tag>}
                      {item.jellyfinLibraryName && <Tag>{`媒体库：${item.jellyfinLibraryName}`}</Tag>}
                      {item.category && <Tag>{`qB 分类：${item.category}`}</Tag>}
                      {item.fileStatus && mediaType !== 'movie' && mediaType !== 'av' && <Tag>待核对文件</Tag>}
                    </Space>
                  </>
                ),
              }]}
            />
          </List.Item>
        );
      }}
      />
    </>
  );
}

type InlineFilesState = { loading: boolean; items?: DownloadFile[]; error?: string };

/** 展示队列、下载进度、内联文件清单、待追更候选与整季清理结果；展开单条记录时按需加载文件列表。 */
function RecordList({
  items,
  loading,
  mediaStatus,
  following,
  onFollow,
  retryId,
  recheckId,
  refresh,
  retry,
  recheck,
}: {
  items: DownloadRecord[];
  loading: boolean;
  mediaStatus: DownloadMedia['status'];
  following: boolean;
  onFollow: () => void;
  retryId: string;
  recheckId: string;
  refresh: () => void;
  retry: (id: string) => void;
  recheck: (id: string) => void;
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
    } catch (err) {
      if (!mountedRef.current || fileReqSeq.current[id] !== seq) return;
      setFilesMap(current => ({
        ...current,
        [id]: { ...current[id], loading: false, error: failureMessage(err) },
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

  return (
    <section className={styles.detailRecordsSection} aria-label={isCandidateMedia ? '已收录候选列表' : '下载记录列表'}>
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
          <Button size="small" icon={<ReloadOutlined aria-hidden="true" />} onClick={handleRefresh} loading={loading}>
            刷新
          </Button>
        </Space>
      </div>
      <List
        loading={loading}
        dataSource={items}
        rowKey="id"
        pagination={{ pageSize: 8, hideOnSinglePage: true, showSizeChanger: false }}
        locale={{ emptyText: isCandidateMedia ? '暂无已收录候选' : '暂无下载记录' }}
        renderItem={record => {
          const isAv = record.type === 'av';
          const isMovie = record.type === 'movie';
          const isFullDownload = isMovie || isAv;
          const isSeason = record.type === 'season';
          const status = record.status;
          const isCandidate = status === 'candidate';
          const selectionConfirmed = ['added', 'downloading', 'completed'].includes(status) || record.phase === 'starting';
          const related = items.filter(item => item.replacement?.seasonId === record.id);
          const canShowFiles = Boolean(!isCandidate && record.torrentHash && record.replacement?.status !== 'removed');
          const fileState = filesMap[record.id];
          const selectedCount = fileState?.items?.filter(file => file.priority > 0).length ?? 0;
          const canRecheck = !isCandidate
            && record.replacement?.status !== 'removed'
            && ['submitting', 'needs_review', 'added', 'downloading', 'completed'].includes(status);
          const safeRssLink = record.rssLink && /^https?:\/\//i.test(record.rssLink) ? record.rssLink : null;

          return (
            <List.Item>
              <Collapse
                size="small"
                className={styles.entry}
                onChange={keys => {
                  const open = Array.isArray(keys) ? keys.includes(record.id) : keys === record.id;
                  if (open) {
                    expandedIds.current.add(record.id);
                    if (canShowFiles && !filesMap[record.id]?.loading && !filesMap[record.id]?.items) {
                      void loadRecordFiles(record.id);
                    }
                  } else {
                    expandedIds.current.delete(record.id);
                  }
                }}
                items={[{
                  key: record.id,
                  label: (
                    <span className={styles.entryTitle}>
                      <span>{record.displayName ?? record.rssName ?? '手动添加'}</span>
                      <Tag color={isAv ? 'magenta' : isMovie ? 'purple' : isSeason ? 'processing' : undefined}>
                        {isAv ? '成人 (AV)' : isMovie ? '电影' : isSeason ? '全集' : '分集'}
                      </Tag>
                      {record.replacement?.status !== 'removed' && (
                        <Tag color={isCandidate ? 'geekblue' : undefined}>{downloadStatus[status]}</Tag>
                      )}
                      {record.replacement && (
                        <Tag color={record.replacement.status === 'verified' ? 'green' : undefined}>
                          {replacementStatus[record.replacement.status]}
                        </Tag>
                      )}
                    </span>
                  ),
                  extra: record.createdAt
                    ? <time className={styles.recordTime} dateTime={record.createdAt}>{downloadTime(record.createdAt)}</time>
                    : undefined,
                  children: (
                    <div className={styles.entryBody}>
                      {record.title && <p className={styles.recordRawTitle}>{record.title}</p>}
                      <div className={styles.recordSummaryRow}>
                        <span className={styles.recordSummaryText}>
                          {isFullDownload ? (
                            <><strong>下载方式</strong> {isAv ? '默认全文件下载（保留原番号目录）' : '默认全文件下载'}</>
                          ) : record.episodes ? (
                            <>
                              <strong>{isCandidate ? '已收录期/集号' : selectionConfirmed ? '已选集号' : '计划集号'}</strong>{' '}
                              {downloadEpisodes(record.seasonNumber, record.episodes)}
                            </>
                          ) : isSeason ? (
                            '整季候选（待核对文件）'
                          ) : (
                            '待核对文件'
                          )}
                        </span>
                        {(status === 'failed' || canRecheck) && (
                          <Space size={6} wrap>
                            {status === 'failed' && (
                              <Button size="small" loading={retryId === record.id} onClick={() => retry(record.id)}>
                                重试添加
                              </Button>
                            )}
                            {canRecheck && (
                              <Button size="small" loading={recheckId === record.id} onClick={() => handleRecheck(record.id)}>
                                重新核对
                              </Button>
                            )}
                          </Space>
                        )}
                      </div>
                      <p>
                        {record.source === 'manual' ? '手动添加' : record.rssName}
                        {record.qbCategory ? ` · 分类 ${record.qbCategory}` : ''}
                        {safeRssLink && (
                          <> · <a href={safeRssLink} target="_blank" rel="noreferrer">查看源站详情</a></>
                        )}
                      </p>
                      {record.reason && <p>{record.reason}</p>}
                      {record.message && <Alert type="info" showIcon title={record.message} />}
                      {record.replacement && <p>{record.replacement.reason}</p>}
                      {related.length > 0 && (
                        <ul>
                          {related.map(item => (
                            <li key={item.id}>
                              {downloadEpisodes(item.seasonNumber, item.episodes)} · {item.replacement?.reason}
                            </li>
                          ))}
                        </ul>
                      )}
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
                              <Button
                                type="link"
                                size="small"
                                className={styles.inlineFilesReload}
                                onClick={() => void loadRecordFiles(record.id)}
                              >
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
                                    <Tag color={file.priority > 0 ? 'processing' : undefined}>
                                      {file.priority > 0 ? '选中' : '跳过'}
                                    </Tag>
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
                    </div>
                  ),
                }]}
              />
            </List.Item>
          );
        }}
      />
    </section>
  );
}
