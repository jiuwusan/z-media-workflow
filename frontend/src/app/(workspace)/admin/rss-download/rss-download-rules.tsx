'use client';

import {
  ArrowDownOutlined,
  ArrowUpOutlined,
  EyeOutlined,
  PlusOutlined,
  ReloadOutlined,
} from '@ant-design/icons';
import {
  Alert,
  Button,
  Checkbox,
  Drawer,
  Empty,
  Form,
  Input,
  InputNumber,
  Popconfirm,
  Radio,
  Segmented,
  Select,
  Space,
  Switch,
  Table,
  Tag,
  Tooltip,
} from 'antd';
import { useState } from 'react';
import { downloadSpecs, normalizeBlockedWordList } from './rss-download-api';
import type {
  DownloadLibraryOption,
  DownloadOption,
  DownloadRuleInput,
  DownloadRuleItem,
  DownloadSources,
  RssMediaType,
  RssRuleLibraryType,
  RssVarietyMode,
  SpecCategory,
} from './rss-download-api';
import styles from './rss-downloads.module.css';

type RuleDrawerFormValues = {
  name: string;
  enabled: boolean;
  jellyfinLibraryId: string;
  seriesResourceTypes: Array<'series' | 'variety'>;
  movieResourceType: 'movie' | 'av';
  qbCategory: string;
  feedUids: string[];
  selectedOptions: Partial<Record<SpecCategory, string[]>>;
  requiredKeywords: string[];
  blockedWords: string[];
  minReleaseYear: number | null;
  varietyMode: RssVarietyMode;
  retentionDays: number;
};

type RssDownloadRulesProps = {
  rules: DownloadRuleItem[];
  loading: boolean;
  error: string;
  notice?: { type: 'success' | 'info' | 'warning'; text: string };
  onClearNotice: () => void;
  sources?: DownloadSources;
  options: DownloadOption[];
  previewing: boolean;
  onRefresh: () => void;
  onPreviewGlobal: () => void;
  onPreviewRule: (ruleId: string, ruleName: string) => void;
  onPreviewDraft: (draft: DownloadRuleInput) => void;
  onCreateRule: (input: DownloadRuleInput) => Promise<boolean>;
  onUpdateRule: (ruleId: string, input: DownloadRuleInput, categoryChanged: boolean) => Promise<boolean>;
  onToggleRuleState: (rule: DownloadRuleItem, enabled: boolean) => Promise<void>;
  onReorderRules: (ruleIds: string[]) => Promise<void>;
  onDeleteRule: (rule: DownloadRuleItem) => Promise<void>;
};

const varietyModeLabels: Record<RssVarietyMode, string> = {
  candidate: '待追更',
  auto: '自动下载',
  ignore: '忽略',
};

/** 通用标签式关键词输入：回车、失焦或多行粘贴均自动拆分为去重标签，保留词内空格与大小写。 */
export function KeywordsTagInput({
  id,
  value = [],
  onChange,
  disabled,
  placeholder = '输入后按回车添加，支持多行粘贴',
}: {
  id?: string;
  value?: string[];
  onChange?: (next: string[]) => void;
  disabled?: boolean;
  placeholder?: string;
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
      suffix={null}
      allowClear
      disabled={disabled}
      value={value}
      searchValue={draft}
      tokenSeparators={['\r', '\n']}
      placeholder={placeholder}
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
        // 避免中文输入法选词确认回车时误将拼音提交为关键词。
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

/** 分组渲染五类技术参数多选下拉标签控件，严格按选择保存的标签数组顺序决定同作品多版本择优优先级。 */
function TechnicalOptionsSelector({
  value = {},
  onChange,
  options,
  disabled,
}: {
  value?: Partial<Record<SpecCategory, string[]>>;
  onChange?: (next: Partial<Record<SpecCategory, string[]>>) => void;
  options: DownloadOption[];
  disabled?: boolean;
}) {
  const hasAnySelected = downloadSpecs.some(([category]) => Boolean(value[category]?.length));
  if (!options.length && !hasAnySelected) {
    return (
      <Alert
        type="info"
        showIcon
        title="当前字典暂无可选技术参数，可先前往「媒体参数」页签识别一条 RSS 标题自动收录字典。"
      />
    );
  }

  return (
    <div className={styles.specSelectGroups}>
      {downloadSpecs.map(([category, label]) => {
        const entries = options.filter(option => option.category === category);
        const picked = value[category] ?? [];
        const entryMap = new Map(entries.map(entry => [entry.value, entry.displayName]));
        const selectOptions = [
          ...entries.map(entry => ({ label: entry.displayName, value: entry.value })),
          ...picked
            .filter(val => !entryMap.has(val))
            .map(val => ({ label: val, value: val })),
        ];
        return (
          <div key={category} className={styles.specSelectGroup}>
            <div className={styles.specSelectHead}>
              <span>{label}</span>
              <Tag color={picked.length > 0 ? 'processing' : undefined}>
                {picked.length > 0 ? `已选 ${picked.length}` : '不限'}
              </Tag>
            </div>
            <Select<string[]>
              aria-label={label}
              mode="multiple"
              allowClear
              showSearch
              optionFilterProp="label"
              getPopupContainer={trigger => trigger.parentElement ?? document.body}
              disabled={disabled || selectOptions.length === 0}
              value={picked}
              options={selectOptions}
              placeholder={
                selectOptions.length > 0
                  ? `选择${label}（按选择先后顺序决定优先级，留空不限）`
                  : '该类别暂无已收录参数'
              }
              onChange={selectedValues => {
                const next: Partial<Record<SpecCategory, string[]>> = { ...value };
                const list = [...new Set(selectedValues.map(String))];
                if (list.length > 0) next[category] = list;
                else delete next[category];
                onChange?.(next);
              }}
            />
          </div>
        );
      })}
    </div>
  );
}

/** 汇总单条规则已勾选的技术参数可读文本。 */
function summarizeRuleSpecs(rule: DownloadRuleItem, options: DownloadOption[]): string {
  const byCatVal = new Map(options.map(opt => [`${opt.category}:${opt.value.toLowerCase()}`, opt.displayName]));
  const parts: string[] = [];
  for (const [category] of downloadSpecs) {
    const selected = rule.selectedOptions?.[category] ?? [];
    if (!selected.length) continue;
    const names = selected.map(val => byCatVal.get(`${category}:${val.toLowerCase()}`) ?? val);
    parts.push(names.join('/'));
  }
  return parts.length ? parts.join(' · ') : '技术参数不限';
}

/** 「下载规则」页签与「新建 / 编辑规则抽屉」。 */
export function RssDownloadRules({
  rules,
  loading,
  error,
  notice,
  onClearNotice,
  sources,
  options,
  previewing,
  onRefresh,
  onPreviewGlobal,
  onPreviewRule,
  onPreviewDraft,
  onCreateRule,
  onUpdateRule,
  onToggleRuleState,
  onReorderRules,
  onDeleteRule,
}: RssDownloadRulesProps) {
  const [drawerForm] = Form.useForm<RuleDrawerFormValues>();
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [editingRule, setEditingRule] = useState<DownloadRuleItem | null>(null);
  const [drawerError, setDrawerError] = useState('');
  const [savingRule, setSavingRule] = useState(false);
  const [busyRuleId, setBusyRuleId] = useState('');
  const [reordering, setReordering] = useState(false);

  const selectedLibraryId = Form.useWatch('jellyfinLibraryId', drawerForm);
  const selectedMovieType = Form.useWatch('movieResourceType', drawerForm);
  const selectedSeriesTypes = Form.useWatch('seriesResourceTypes', drawerForm);
  const selectedCategoryDraft = Form.useWatch('qbCategory', drawerForm);
  const requiredKeywordsDraft = Form.useWatch('requiredKeywords', drawerForm);
  const blockedWordsDraft = Form.useWatch('blockedWords', drawerForm);

  // 合并在线 Jellyfin 库与当前编辑规则缓存库，保障 Jellyfin 短暂不可达时仍可正常查看与编辑既有规则。
  const availableLibraries: DownloadLibraryOption[] = (() => {
    const base = [...(sources?.libraries ?? [])];
    if (editingRule && !base.some(item => item.id === editingRule.jellyfinLibraryId)) {
      base.push({
        id: editingRule.jellyfinLibraryId,
        name: editingRule.jellyfinLibraryName,
        mediaType: editingRule.jellyfinLibraryType,
      });
    }
    return base;
  })();

  const activeLibrary = availableLibraries.find(item => item.id === selectedLibraryId);
  const activeLibraryType: RssRuleLibraryType | null = activeLibrary?.mediaType ?? null;
  const isAvSelected = activeLibraryType === 'movie' && selectedMovieType === 'av';
  const hasVarietySelected = activeLibraryType === 'series' && Boolean(selectedSeriesTypes?.includes('variety'));
  const categoryChangedOnEdit = Boolean(
    editingRule && selectedCategoryDraft && selectedCategoryDraft.trim() !== editingRule.qbCategory,
  );

  // 合并在线订阅源与编辑规则已存订阅源，避免订阅临时缺失时显示裸 UID。
  const feedOptionsMap = new Map<string, { uid: string; name: string; enabled?: boolean }>();
  for (const feed of sources?.feeds ?? []) feedOptionsMap.set(feed.uid, feed);
  if (editingRule) {
    for (const feed of editingRule.feeds) {
      if (!feedOptionsMap.has(feed.uid)) feedOptionsMap.set(feed.uid, feed);
    }
  }
  const allFeedOptions = [...feedOptionsMap.values()];

  const categoryOptionsSet = new Set(sources?.categories ?? []);
  if (editingRule?.qbCategory) categoryOptionsSet.add(editingRule.qbCategory);
  const allCategoryOptions = [...categoryOptionsSet];

  /** 显式构造全量五类技术参数对象，避免 Ant Design Form setFieldsValue 浅合并残留上一条规则的嵌套键值。 */
  function buildFormSelectedOptions(
    source?: Partial<Record<SpecCategory, string[]>>,
  ): Record<SpecCategory, string[] | undefined> {
    return {
      resolution: source?.resolution?.length ? [...source.resolution] : undefined,
      videoCodec: source?.videoCodec?.length ? [...source.videoCodec] : undefined,
      audioCodec: source?.audioCodec?.length ? [...source.audioCodec] : undefined,
      releaseGroup: source?.releaseGroup?.length ? [...source.releaseGroup] : undefined,
      dynamicRange: source?.dynamicRange?.length ? [...source.dynamicRange] : undefined,
    };
  }

  /** 打开新建规则抽屉（支持从既有规则复制预填）。 */
  function openCreateDrawer(template?: DownloadRuleItem) {
    setEditingRule(null);
    setDrawerError('');
    drawerForm.resetFields();
    if (template) {
      drawerForm.setFieldsValue({
        name: `${template.name} 副本`.slice(0, 128),
        enabled: true,
        jellyfinLibraryId: template.jellyfinLibraryId,
        seriesResourceTypes: template.jellyfinLibraryType === 'series'
          ? (template.resourceTypes.filter((t): t is 'series' | 'variety' => t === 'series' || t === 'variety'))
          : ['series'],
        movieResourceType: template.resourceTypes.includes('av') ? 'av' : 'movie',
        qbCategory: template.qbCategory,
        feedUids: template.feeds.map(feed => feed.uid),
        selectedOptions: buildFormSelectedOptions(template.selectedOptions),
        requiredKeywords: [...template.requiredKeywords],
        blockedWords: [...template.blockedWords],
        minReleaseYear: template.minReleaseYear,
        varietyMode: template.varietyMode,
        retentionDays: template.retentionDays,
      });
    } else {
      const defaultLib = sources?.libraries?.[0];
      const isDefaultSeries = !defaultLib || defaultLib.mediaType === 'series';
      drawerForm.setFieldsValue({
        name: '',
        enabled: true,
        jellyfinLibraryId: defaultLib?.id ?? '',
        seriesResourceTypes: ['series'],
        movieResourceType: 'movie',
        qbCategory: sources?.categories?.[0] ?? '',
        feedUids: (sources?.feeds ?? []).filter(feed => feed.enabled !== false).map(feed => feed.uid),
        selectedOptions: buildFormSelectedOptions(),
        requiredKeywords: [],
        blockedWords: [],
        minReleaseYear: isDefaultSeries ? 1995 : null,
        varietyMode: 'candidate',
        retentionDays: 60,
      });
    }
    setDrawerOpen(true);
  }

  /** 打开编辑规则抽屉并回填完整配置。 */
  function openEditDrawer(rule: DownloadRuleItem) {
    setEditingRule(rule);
    setDrawerError('');
    drawerForm.resetFields();
    drawerForm.setFieldsValue({
      name: rule.name,
      enabled: rule.enabled,
      jellyfinLibraryId: rule.jellyfinLibraryId,
      seriesResourceTypes: rule.jellyfinLibraryType === 'series'
        ? (rule.resourceTypes.filter((t): t is 'series' | 'variety' => t === 'series' || t === 'variety'))
        : ['series'],
      movieResourceType: rule.resourceTypes.includes('av') ? 'av' : 'movie',
      qbCategory: rule.qbCategory,
      feedUids: rule.feeds.map(feed => feed.uid),
      selectedOptions: buildFormSelectedOptions(rule.selectedOptions),
      requiredKeywords: [...rule.requiredKeywords],
      blockedWords: [...rule.blockedWords],
      minReleaseYear: rule.minReleaseYear,
      varietyMode: rule.varietyMode,
      retentionDays: rule.retentionDays,
    });
    setDrawerOpen(true);
  }

  /** 切换 Jellyfin 媒体库时联动重置不兼容的资源类型与默认最低年份。 */
  function handleLibraryChange(nextLibraryId: string) {
    const targetLib = availableLibraries.find(item => item.id === nextLibraryId);
    if (!targetLib) return;
    if (targetLib.mediaType === 'series') {
      const currentSeries = drawerForm.getFieldValue('seriesResourceTypes') as Array<'series' | 'variety'> | undefined;
      if (!currentSeries?.length) drawerForm.setFieldValue('seriesResourceTypes', ['series']);
    } else {
      const currentMovie = drawerForm.getFieldValue('movieResourceType') as 'movie' | 'av' | undefined;
      if (currentMovie !== 'movie' && currentMovie !== 'av') {
        drawerForm.setFieldValue('movieResourceType', 'movie');
      }
    }
  }

  /** 将抽屉表单值校验并组装为标准规则入参。 */
  async function buildRuleInput(): Promise<DownloadRuleInput | null> {
    setDrawerError('');
    const values = await drawerForm.validateFields().catch(() => undefined);
    if (!values) return null;

    const lib = availableLibraries.find(item => item.id === values.jellyfinLibraryId);
    if (!lib) {
      setDrawerError('请选择有效的 Jellyfin 媒体库');
      return null;
    }

    const resourceTypes: RssMediaType[] = lib.mediaType === 'series'
      ? values.seriesResourceTypes
      : [values.movieResourceType];
    if (!resourceTypes?.length) {
      setDrawerError('请至少选择 1 种 RSS 资源类型');
      return null;
    }

    const isAvRule = resourceTypes.length === 1 && resourceTypes[0] === 'av';
    const selectedOptions: Partial<Record<SpecCategory, string[]>> = {};
    let totalSpecs = 0;
    for (const [category] of downloadSpecs) {
      const list = values.selectedOptions?.[category]?.filter(Boolean) ?? [];
      if (list.length > 0) {
        selectedOptions[category] = list;
        totalSpecs += list.length;
      }
    }
    if (!isAvRule && totalSpecs === 0) {
      setDrawerError('常规剧集、综艺或电影规则至少需要选择 1 项媒体技术参数');
      return null;
    }

    const feeds = values.feedUids
      .map(uid => feedOptionsMap.get(uid))
      .filter((item): item is { uid: string; name: string; enabled?: boolean } => Boolean(item))
      .map(({ uid, name }) => ({ uid, name }));
    if (!feeds.length) {
      setDrawerError('请至少选择 1 个 RSS 订阅源');
      return null;
    }

    return {
      name: values.name.trim(),
      enabled: values.enabled,
      jellyfinLibraryId: lib.id,
      jellyfinLibraryName: lib.name,
      resourceTypes,
      feeds,
      qbCategory: values.qbCategory.trim(),
      selectedOptions,
      requiredKeywords: normalizeBlockedWordList(values.requiredKeywords),
      blockedWords: normalizeBlockedWordList(values.blockedWords),
      minReleaseYear: isAvRule ? null : (values.minReleaseYear ?? null),
      varietyMode: resourceTypes.includes('variety') ? values.varietyMode : 'candidate',
      retentionDays: values.retentionDays,
    };
  }

  /** 提交新建或编辑规则。 */
  async function handleSaveRule() {
    const payload = await buildRuleInput();
    if (!payload) return;
    setSavingRule(true);
    try {
      const ok = editingRule
        ? await onUpdateRule(editingRule.id, payload, editingRule.qbCategory !== payload.qbCategory)
        : await onCreateRule(payload);
      if (ok) setDrawerOpen(false);
    } catch (err) {
      setDrawerError(err instanceof Error ? err.message : '保存规则失败，请重试');
    } finally {
      setSavingRule(false);
    }
  }

  /** 对抽屉当前未保存草稿执行实时只读预览。 */
  async function handlePreviewDraft() {
    const payload = await buildRuleInput();
    if (!payload) return;
    onPreviewDraft(payload);
  }

  /** 上移或下移单条规则优先级。 */
  async function moveRule(index: number, delta: -1 | 1) {
    const targetIndex = index + delta;
    if (targetIndex < 0 || targetIndex >= rules.length) return;
    const nextIds = rules.map(rule => rule.id);
    const [moved] = nextIds.splice(index, 1);
    nextIds.splice(targetIndex, 0, moved);
    setReordering(true);
    try {
      await onReorderRules(nextIds);
    } finally {
      setReordering(false);
    }
  }

  const enabledCount = rules.filter(item => item.enabled).length;
  const onlineLibraryIds = sources && !sources.jellyfinError
    ? new Set(sources.libraries.map(item => item.id))
    : null;
  const onlineCategories = sources && !sources.qbittorrentError
    ? new Set(sources.categories)
    : null;
  const onlineFeedKeys = sources && !sources.rssError
    ? new Set(sources.feeds.flatMap(feed => [feed.uid, `name:${feed.name}`]))
    : null;

  return (
    <section className={'surface ' + styles.panel} aria-label="下载规则">
      {error && <Alert className={styles.sourcesAlert} type="error" showIcon title={error} />}
      {notice && (
        <Alert
          className={styles.sourcesAlert}
          type={notice.type}
          showIcon
          closable
          onClose={onClearNotice}
          title={notice.text}
        />
      )}
      {sources?.rssError && (
        <Alert
          className={styles.sourcesAlert}
          type="warning"
          showIcon
          title={`RSS 订阅源读取异常：${sources.rssError}`}
        />
      )}
      {sources?.qbittorrentError && (
        <Alert
          className={styles.sourcesAlert}
          type="warning"
          showIcon
          title={`qBittorrent 分类读取异常：${sources.qbittorrentError}`}
        />
      )}
      {sources?.jellyfinError && (
        <Alert
          className={styles.sourcesAlert}
          type="warning"
          showIcon
          title={`Jellyfin 媒体库读取异常：${sources.jellyfinError}`}
        />
      )}

      <div className={styles.rulesToolbar}>
        <span className={styles.rulesSummary}>
          {rules.length > 0
            ? `共 ${rules.length} 条规则（已启用 ${enabledCount} 条）· 扫描时仅拉取已启用规则选定的订阅源，按优先级自上而下分流匹配`
            : '尚未创建下载规则 · 创建规则后按优先级自上而下匹配所选订阅源'}
        </span>
        <div className={styles.rulesActions}>
          <Button
            icon={<EyeOutlined aria-hidden="true" />}
            loading={previewing}
            disabled={rules.length === 0}
            onClick={onPreviewGlobal}
          >
            全局判定预览
          </Button>
          <Button icon={<ReloadOutlined aria-hidden="true" />} loading={loading} onClick={onRefresh}>
            刷新
          </Button>
          <Button type="primary" icon={<PlusOutlined aria-hidden="true" />} onClick={() => openCreateDrawer()}>
            新建规则
          </Button>
        </div>
      </div>

      {!loading && rules.length === 0 ? (
        <div className={styles.activeEmpty}>
          <Empty description="暂无下载规则，点击新建规则绑定 Jellyfin 媒体库、qBittorrent 分类与 RSS 订阅源">
            <Button type="primary" icon={<PlusOutlined aria-hidden="true" />} onClick={() => openCreateDrawer()}>
              新建第一条规则
            </Button>
          </Empty>
        </div>
      ) : (
        <Table<DownloadRuleItem>
          rowKey="id"
          size="small"
          tableLayout="fixed"
          loading={loading}
          dataSource={rules}
          pagination={false}
          scroll={{ x: 1130 }}
          columns={[
            {
              title: '优先级',
              width: 96,
              render: (_, rule, index) => (
                <div className={styles.rulePriorityCell}>
                  <span className={styles.rulePriorityNumber}>#{index + 1}</span>
                  <span className={styles.ruleOrderButtons}>
                    <Tooltip title="上移优先级">
                      <Button
                        type="text"
                        size="small"
                        aria-label={`上移规则 ${rule.name}`}
                        disabled={index === 0 || reordering || Boolean(busyRuleId)}
                        icon={<ArrowUpOutlined aria-hidden="true" />}
                        onClick={() => void moveRule(index, -1)}
                      />
                    </Tooltip>
                    <Tooltip title="下移优先级">
                      <Button
                        type="text"
                        size="small"
                        aria-label={`下移规则 ${rule.name}`}
                        disabled={index === rules.length - 1 || reordering || Boolean(busyRuleId)}
                        icon={<ArrowDownOutlined aria-hidden="true" />}
                        onClick={() => void moveRule(index, 1)}
                      />
                    </Tooltip>
                  </span>
                </div>
              ),
            },
            {
              title: '规则名称 / Jellyfin 库',
              width: 210,
              render: (_, rule) => {
                const libraryMissing = Boolean(onlineLibraryIds && !onlineLibraryIds.has(rule.jellyfinLibraryId));
                return (
                  <div className={styles.rulePrimaryCell}>
                    <div className={styles.ruleNameLine}>
                      <span>{rule.name}</span>
                    </div>
                    <div className={styles.ruleSubLine}>
                      <span>媒体库：{rule.jellyfinLibraryName}</span>
                      <Tag color={rule.jellyfinLibraryType === 'movie' ? 'purple' : 'blue'}>
                        {rule.jellyfinLibraryType === 'movie' ? '电影库' : '剧集库'}
                      </Tag>
                      {libraryMissing && <Tag color="error">媒体库不存在</Tag>}
                    </div>
                  </div>
                );
              },
            },
            {
              title: '资源类型与 qB 分类',
              width: 196,
              render: (_, rule) => {
                const categoryMissing = Boolean(onlineCategories && !onlineCategories.has(rule.qbCategory));
                return (
                  <div className={styles.rulePrimaryCell}>
                    <div className={styles.ruleTagsLine}>
                      {rule.resourceTypes.map(type => {
                        if (type === 'av') return <Tag key={type} color="magenta">成人 (AV)</Tag>;
                        if (type === 'movie') return <Tag key={type} color="purple">电影</Tag>;
                        if (type === 'variety') {
                          return <Tag key={type} color="cyan">{`综艺 · ${varietyModeLabels[rule.varietyMode]}`}</Tag>;
                        }
                        return <Tag key={type} color="blue">剧集</Tag>;
                      })}
                    </div>
                    <div className={styles.ruleSubLine}>
                      <span>qB 分类：</span>
                      <code className={styles.ruleCode}>{rule.qbCategory}</code>
                      {categoryMissing && <Tag color="warning">分类不存在</Tag>}
                    </div>
                  </div>
                );
              },
            },
            {
              title: 'RSS 订阅源',
              width: 164,
              render: (_, rule) => {
                const missingFeeds = onlineFeedKeys
                  ? rule.feeds.filter(feed => !onlineFeedKeys.has(feed.uid) && !onlineFeedKeys.has(`name:${feed.name}`))
                  : [];
                return (
                  <div className={styles.rulePrimaryCell}>
                    <span>已选 {rule.feeds.length} 个订阅源</span>
                    <div className={styles.ruleSubLine}>
                      <span>{rule.feeds.map(feed => feed.name).join('、')}</span>
                      {missingFeeds.length > 0 && (
                        <Tag color="warning">{missingFeeds.length} 个订阅缺失</Tag>
                      )}
                    </div>
                  </div>
                );
              },
            },
            {
              title: '筛选与保留',
              width: 210,
              render: (_, rule) => {
                const isAv = rule.resourceTypes.includes('av');
                const specText = summarizeRuleSpecs(rule, options);
                const keywordHints: string[] = [];
                if (rule.requiredKeywords.length > 0) {
                  keywordHints.push(`必含: ${rule.requiredKeywords.slice(0, 3).join('/')}${rule.requiredKeywords.length > 3 ? '…' : ''}`);
                }
                if (rule.blockedWords.length > 0) {
                  keywordHints.push(`屏蔽: ${rule.blockedWords.length} 词`);
                }
                const yearHint = isAv
                  ? '明确番号去重'
                  : (rule.minReleaseYear !== null ? `≥ ${rule.minReleaseYear} 年` : '年份不限');
                return (
                  <div className={styles.rulePrimaryCell}>
                    <span className={styles.mediaNameSecondary}>
                      {[specText, ...keywordHints].join(' · ')}
                    </span>
                    <span className={styles.mediaNameSecondary}>
                      {`${yearHint} · 保留 ${rule.retentionDays} 天`}
                    </span>
                  </div>
                );
              },
            },
            {
              title: '启用',
              width: 72,
              align: 'center',
              render: (_, rule) => (
                <Switch
                  size="small"
                  aria-label={`启用规则 ${rule.name}`}
                  checked={rule.enabled}
                  loading={busyRuleId === rule.id}
                  onChange={async checked => {
                    setBusyRuleId(rule.id);
                    try {
                      await onToggleRuleState(rule, checked);
                    } finally {
                      setBusyRuleId('');
                    }
                  }}
                />
              ),
            },
            {
              title: '操作',
              width: 176,
              align: 'right',
              render: (_, rule) => (
                <div className={styles.mediaActions}>
                  <Button
                    type="link"
                    size="small"
                    onClick={() => onPreviewRule(rule.id, rule.name)}
                  >
                    预览
                  </Button>
                  <Button
                    type="link"
                    size="small"
                    onClick={() => openEditDrawer(rule)}
                  >
                    编辑
                  </Button>
                  <Button
                    type="link"
                    size="small"
                    onClick={() => openCreateDrawer(rule)}
                  >
                    复制
                  </Button>
                  <Popconfirm
                    title={`确认删除规则「${rule.name}」？`}
                    description="若该规则仍关联已入库媒体记录，系统将阻止删除；可先停用规则，或先在下载记录中删除关联媒体记录。"
                    okText="确认删除"
                    okButtonProps={{ danger: true }}
                    cancelText="取消"
                    onConfirm={async () => {
                      setBusyRuleId(rule.id);
                      try {
                        await onDeleteRule(rule);
                      } finally {
                        setBusyRuleId('');
                      }
                    }}
                  >
                    <Button type="link" size="small" danger loading={busyRuleId === rule.id}>
                      删除
                    </Button>
                  </Popconfirm>
                </div>
              ),
            },
          ]}
        />
      )}

      <Drawer
        open={drawerOpen}
        forceRender
        placement="right"
        size="min(680px, 100vw)"
        focusable={{ focusTriggerAfterClose: true, trap: true }}
        title={editingRule ? `编辑下载规则 · ${editingRule.name}` : '新建下载规则'}
        onClose={() => {
          if (!savingRule) setDrawerOpen(false);
        }}
        footer={
          <div className={styles.ruleDrawerFooter}>
            <Button
              icon={<EyeOutlined aria-hidden="true" />}
              loading={previewing}
              disabled={savingRule}
              onClick={() => void handlePreviewDraft()}
            >
              草稿判定预览
            </Button>
            <Space>
              <Button disabled={savingRule} onClick={() => setDrawerOpen(false)}>取消</Button>
              <Button type="primary" loading={savingRule} onClick={() => void handleSaveRule()}>
                {editingRule ? '保存修改' : '创建规则'}
              </Button>
            </Space>
          </div>
        }
      >
        <div className={styles.ruleDrawerForm}>
          {drawerError && <Alert type="error" showIcon title={drawerError} />}
          <Form<RuleDrawerFormValues>
            form={drawerForm}
            layout="vertical"
            disabled={savingRule}
          >
            <section className={styles.ruleSection} aria-label="目标库与资源类型">
              <h4 className={styles.ruleSectionTitle}>1. 目标库与资源类型</h4>
              <div className={styles.settingPairs}>
                <Form.Item
                  name="name"
                  label="规则名称"
                  rules={[
                    { required: true, whitespace: true, message: '请填写规则名称' },
                    { max: 128, message: '规则名称不能超过 128 个字符' },
                  ]}
                >
                  <Input allowClear maxLength={128} placeholder="如 4K 杜比电影收藏 / 主力剧集追更" />
                </Form.Item>
                <Form.Item name="enabled" label="启用状态" valuePropName="checked">
                  <Switch checkedChildren="启用" unCheckedChildren="停用" />
                </Form.Item>
              </div>

              <Form.Item
                name="jellyfinLibraryId"
                label="Jellyfin 媒体库"
                rules={[{ required: true, message: '请选择目标 Jellyfin 媒体库' }]}
                extra="根据所选媒体库类型（剧集库 tvshows / 电影库 movies）自动过滤允许勾选的 RSS 资源类型。"
              >
                <Select
                  placeholder="选择目标 Jellyfin 媒体库"
                  getPopupContainer={trigger => trigger.parentElement ?? document.body}
                  onChange={handleLibraryChange}
                  options={availableLibraries.map(lib => ({
                    value: lib.id,
                    label: `${lib.name}（${lib.mediaType === 'movie' ? '电影库' : '剧集库'}）`,
                  }))}
                />
              </Form.Item>

              {activeLibraryType === 'series' && (
                <Form.Item
                  name="seriesResourceTypes"
                  label="RSS 资源类型（由剧集库过滤，可多选）"
                  rules={[{ required: true, message: '请至少选择 1 种资源类型' }]}
                >
                  <Checkbox.Group
                    options={[
                      { label: '剧集', value: 'series' },
                      { label: '综艺', value: 'variety' },
                    ]}
                  />
                </Form.Item>
              )}

              {activeLibraryType === 'movie' && (
                <Form.Item
                  name="movieResourceType"
                  label="RSS 资源类型（电影库下二选一单选，禁止混选）"
                  rules={[{ required: true, message: '请选择电影库资源类型' }]}
                  extra={isAvSelected
                    ? '成人 (AV) 仅通过纯正则表达式提取明确番号（全链路不调用 AI），无明确番号自动跳过下载。'
                    : '常规电影默认全文件下载，并为独立顶层目录规范化片名前缀。'}
                >
                  <Radio.Group
                    options={[
                      { label: '电影', value: 'movie' },
                      { label: '成人 (AV)（须有明确番号）', value: 'av' },
                    ]}
                  />
                </Form.Item>
              )}
            </section>

            <section className={styles.ruleSection} aria-label="qB 分类与订阅源">
              <h4 className={styles.ruleSectionTitle}>2. qBittorrent 分类与 RSS 订阅源</h4>
              <Form.Item
                name="qbCategory"
                label="qBittorrent 分类"
                rules={[{ required: true, whitespace: true, message: '请选择 qBittorrent 保存分类' }]}
                extra={activeLibraryType === 'series'
                  ? '单分类统一管理：分集自动归入 <剧名>.Mixed 混合目录，与整季包同分类物理隔离；所有纳管种子开启自动 Torrent 管理。'
                  : '默认全文件下载并开启自动 Torrent 管理（Auto TMM），保存路径跟随所选分类自动管理。'}
              >
                <Select
                  showSearch
                  placeholder="选择 qBittorrent 保存分类"
                  getPopupContainer={trigger => trigger.parentElement ?? document.body}
                  options={allCategoryOptions.map(category => ({ value: category, label: category }))}
                />
              </Form.Item>
              {categoryChangedOnEdit && (
                <Alert
                  className={styles.sourcesAlert}
                  type="info"
                  showIcon
                  title="保存后将同步把本规则关联存活种子的 qBittorrent 分类更新为新分类（自动 Torrent 管理触发保存路径移动），并在下次媒体识别检查时自动清理旧 Jellyfin 条目与重识别新路径。"
                />
              )}

              <Form.Item
                name="feedUids"
                label={
                  <span className={styles.ruleLabelBar}>
                    <span>RSS 订阅源（必选，可多选）</span>
                    {allFeedOptions.length > 0 && (
                      <span className={styles.ruleLabelLinks}>
                        <Button
                          type="link"
                          size="small"
                          onClick={() => drawerForm.setFieldValue('feedUids', allFeedOptions.map(item => item.uid))}
                        >
                          全选当前订阅
                        </Button>
                        <Button
                          type="link"
                          size="small"
                          onClick={() => drawerForm.setFieldValue('feedUids', [])}
                        >
                          清空
                        </Button>
                      </span>
                    )}
                  </span>
                }
                rules={[{ required: true, type: 'array', min: 1, message: '请至少选择 1 个 RSS 订阅源' }]}
                extra="后续在「RSS 管理」新添加的订阅源不会自动混入已有规则，需在对应规则中显式勾选。"
              >
                <Select
                  mode="multiple"
                  allowClear
                  placeholder="选择一个或多个根目录 RSS 订阅源"
                  getPopupContainer={trigger => trigger.parentElement ?? document.body}
                  options={allFeedOptions.map(feed => ({
                    value: feed.uid,
                    label: feed.enabled === false ? `${feed.name}（已停用）` : feed.name,
                  }))}
                />
              </Form.Item>
            </section>

            <section className={styles.ruleSection} aria-label="筛选与策略">
              <h4 className={styles.ruleSectionTitle}>3. 筛选条件与保留策略</h4>
              <Form.Item
                name="selectedOptions"
                label={isAvSelected
                  ? '媒体技术参数（可选，留空表示不限）'
                  : '媒体技术参数（必选，至少选择 1 项）'}
                extra="同一类别内满足任一所选标签即可（OR），已选择的不同类别之间需同时满足（AND），留空类别不限制；同一类别按选择保存的标签先后顺序决定多版本择优优先级。"
              >
                <TechnicalOptionsSelector options={options} />
              </Form.Item>

              <Form.Item
                name="requiredKeywords"
                label={
                  <span className={styles.blockedWordsLabel}>
                    <span>必含关键词（可选，满足任一即可）</span>
                    {Boolean(requiredKeywordsDraft?.length) && (
                      <span className={styles.blockedWordsCount}>共 {requiredKeywordsDraft?.length} 个</span>
                    )}
                  </span>
                }
                extra="留空表示不限制；配置多个关键词时，RSS 标题命中其中任意一个（区分大小写）即放行。"
              >
                <KeywordsTagInput placeholder="如 中字、NF、特效字幕（回车添加标签，留空不限制）" />
              </Form.Item>

              <Form.Item
                name="blockedWords"
                label={
                  <span className={styles.blockedWordsLabel}>
                    <span>规则附加屏蔽词（可选）</span>
                    {Boolean(blockedWordsDraft?.length) && (
                      <span className={styles.blockedWordsCount}>共 {blockedWordsDraft?.length} 个</span>
                    )}
                  </span>
                }
                extra="仅作用于本规则（区分大小写）：命中任一屏蔽词时跳过当前规则，不影响后续其他规则评估。"
              >
                <KeywordsTagInput placeholder="如 水印、有碼、VR（回车添加标签，留空不限制）" />
              </Form.Item>

              {hasVarietySelected && (
                <Form.Item
                  name="varietyMode"
                  label="新综艺处理策略"
                  extra="仅对尚未追更的新综艺生效；已开启追更的综艺将继续自动下载新期。"
                >
                  <Segmented
                    aria-label="规则新综艺处理策略"
                    options={[
                      { value: 'candidate', label: '收录待追更（默认）' },
                      { value: 'auto', label: '自动下载' },
                      { value: 'ignore', label: '直接忽略' },
                    ]}
                  />
                </Form.Item>
              )}

              <div className={styles.settingPairs}>
                <Form.Item
                  name="minReleaseYear"
                  label="最低发行年份"
                  extra={isAvSelected ? '成人 (AV) 资源忽略年份筛选。' : '留空不限制；早于该年份的资源跳过本规则。'}
                >
                  <InputNumber
                    min={1900}
                    max={2100}
                    precision={0}
                    disabled={isAvSelected}
                    placeholder={isAvSelected ? '对 AV 不限制' : '留空不限制'}
                    className={styles.number}
                  />
                </Form.Item>
                <Form.Item
                  name="retentionDays"
                  label="完结保留天数（天）"
                  rules={[{ required: true, message: '请填写完结保留天数' }]}
                  extra="开启定时清理后，本规则关联的已完结媒体满该天数自动定向清理。"
                >
                  <InputNumber min={1} max={3650} precision={0} className={styles.number} />
                </Form.Item>
              </div>
            </section>
          </Form>
        </div>
      </Drawer>
    </section>
  );
}
