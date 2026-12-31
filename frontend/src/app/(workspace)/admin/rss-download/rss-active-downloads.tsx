'use client';

import { ExclamationCircleOutlined, ReloadOutlined } from '@ant-design/icons';
import { Alert, Button, Empty, Progress, Segmented, Switch, Table, Tag, Tooltip } from 'antd';
import { useState } from 'react';
import {
  downloadEpisodes,
  formatByteSize,
  formatDownloadPercent,
  formatEta,
  formatReleaseYear,
  formatSeasons,
  formatTransferSpeed,
  isMovieCollectionYear,
  mediaTitleParts,
} from './rss-download-api';
import type { ActiveDownloadItem, ActiveDownloadsResponse } from './rss-download-api';
import styles from './rss-downloads.module.css';

type ActiveFilter = 'all' | 'downloading' | 'preparing' | 'needs_review';

type ActiveStateBadge = {
  label: string;
  color?: 'processing' | 'warning' | 'error' | 'success';
};

type RssActiveDownloadsProps = {
  data?: ActiveDownloadsResponse;
  loading: boolean;
  refreshing: boolean;
  error: string;
  autoRefresh: boolean;
  recheckId: string;
  onAutoRefreshChange: (enabled: boolean) => void;
  onRefresh: () => void;
  onShowFiles: (item: ActiveDownloadItem) => void;
  onRecheck: (id: string) => void;
  onOpenMedia: (item: ActiveDownloadItem) => void;
  onSwitchToRecords: () => void;
};

/** 归类活跃任务所属筛选分组，与后端 summary 统计口径保持一致。 */
function activeGroup(item: ActiveDownloadItem): Exclude<ActiveFilter, 'all'> {
  if (item.status === 'needs_review') return 'needs_review';
  if (item.status === 'pending' || item.status === 'submitting') return 'preparing';
  return 'downloading';
}

/** 结合本系统队列阶段与 qBittorrent 细粒度状态生成展示标签。 */
function describeActiveState(item: ActiveDownloadItem): ActiveStateBadge {
  if (item.status === 'needs_review') return { label: '待核对', color: 'error' };
  if (item.status === 'pending') return { label: '排队中' };
  if (item.status === 'submitting') {
    if (item.phase === 'files') return { label: '选集中', color: 'processing' };
    if (item.phase === 'starting') return { label: '启动中', color: 'processing' };
    return { label: '等待确认', color: 'processing' };
  }

  switch (item.torrentState) {
    case 'downloading':
    case 'forcedDL':
      return { label: '下载中', color: 'processing' };
    case 'stalledDL':
      return { label: '等待做种/无速度', color: 'warning' };
    case 'queuedDL':
      return { label: '排队下载' };
    case 'metaDL':
    case 'forcedMetaDL':
      return { label: '获取元数据', color: 'processing' };
    case 'checkingDL':
    case 'checkingUP':
    case 'checkingResumeData':
    case 'allocating':
      return { label: '校验中', color: 'processing' };
    case 'moving':
      return { label: '移动文件中', color: 'processing' };
    case 'stoppedDL':
    case 'pausedDL':
    case 'stoppedUP':
    case 'pausedUP':
      return { label: '已暂停', color: 'warning' };
    case 'uploading':
    case 'stalledUP':
    case 'queuedUP':
    case 'forcedUP':
      return { label: '做种中', color: 'success' };
    case 'error':
    case 'missingFiles':
      return { label: '任务异常', color: 'error' };
    default:
      return item.status === 'downloading' ? { label: '下载中', color: 'processing' } : { label: '已添加' };
  }
}

/** 组合任务主标题中的媒体年份（电影）或季集标识（剧集）；成人(AV)以番号为主标题无需附加季集。 */
function taskMetaLabel(item: ActiveDownloadItem): string {
  if (item.type === 'av') return '';
  if (item.type === 'movie') {
    const year = formatReleaseYear(item.releaseYear);
    return year === '-' ? '' : year;
  }
  if (item.episodes) return downloadEpisodes(item.seasonNumber, item.episodes, item.type === 'season');
  const season = formatSeasons(item.seasonNumber);
  if (season === '-') return item.type === 'season' ? '全集' : '集号待确认';
  return item.type === 'season' ? `${season} 全集` : season;
}

/** 「下载中」页签：实时查看本系统托管的下载中、准备中与待核对任务。 */
export function RssActiveDownloads({
  data,
  loading,
  refreshing,
  error,
  autoRefresh,
  recheckId,
  onAutoRefreshChange,
  onRefresh,
  onShowFiles,
  onRecheck,
  onOpenMedia,
  onSwitchToRecords,
}: RssActiveDownloadsProps) {
  const [filter, setFilter] = useState<ActiveFilter>('all');
  const items = data?.items ?? [];
  const summary = data?.summary ?? {
    totalCount: 0,
    downloadingCount: 0,
    preparingCount: 0,
    needsReviewCount: 0,
    totalDlSpeed: 0,
  };
  const filteredItems = filter === 'all' ? items : items.filter(item => activeGroup(item) === filter);

  return (
    <section className={'surface ' + styles.panel} aria-label="下载中任务">
      {error && <Alert className={styles.sourcesAlert} type="error" showIcon title={error} />}
      {data && !data.qbAvailable && (
        <Alert
          className={styles.sourcesAlert}
          type="warning"
          showIcon
          title="qBittorrent 暂不可达，当前仅显示队列状态"
        />
      )}

      <div className={styles.activeToolbar}>
        <div className={styles.activeSummary}>
          {summary.totalCount > 0 ? (
            <>
              <strong>共 {summary.totalCount} 个任务</strong>
              {data?.qbAvailable !== false && (
                <span className={styles.activeSpeedTotal}>总速度 {formatTransferSpeed(summary.totalDlSpeed)}</span>
              )}
            </>
          ) : (
            <span className={styles.activeSummaryMuted}>当前暂无活跃下载任务</span>
          )}
        </div>

        <div className={styles.activeControls}>
          <Segmented<ActiveFilter>
            size="small"
            aria-label="筛选下载中任务状态"
            value={filter}
            onChange={setFilter}
            options={[
              { value: 'all', label: summary.totalCount > 0 ? `全部 (${summary.totalCount})` : '全部' },
              { value: 'downloading', label: summary.downloadingCount > 0 ? `下载中 (${summary.downloadingCount})` : '下载中' },
              { value: 'preparing', label: summary.preparingCount > 0 ? `准备中 (${summary.preparingCount})` : '准备中' },
              { value: 'needs_review', label: summary.needsReviewCount > 0 ? `待核对 (${summary.needsReviewCount})` : '待核对' },
            ]}
          />
          <label className={styles.autoRefreshToggle}>
            <Switch size="small" checked={autoRefresh} onChange={onAutoRefreshChange} />
            <span>自动刷新 5s</span>
          </label>
          <Button icon={<ReloadOutlined aria-hidden="true" />} onClick={onRefresh} loading={refreshing}>
            刷新
          </Button>
        </div>
      </div>

      {!loading && items.length === 0 ? (
        <div className={styles.activeEmpty}>
          <Empty description="当前暂无下载中或待核对任务">
            <Button onClick={onSwitchToRecords}>查看下载记录</Button>
          </Empty>
        </div>
      ) : (
        <Table<ActiveDownloadItem>
          rowKey="id"
          size="small"
          tableLayout="fixed"
          loading={loading}
          dataSource={filteredItems}
          pagination={{ pageSize: 15, hideOnSinglePage: true, showSizeChanger: false }}
          scroll={{ x: 860 }}
          locale={{ emptyText: '当前筛选条件下暂无任务' }}
          columns={[
            {
              title: '任务 / 媒体',
              className: styles.nameCell,
              render: (_, item) => {
                const { primary } = mediaTitleParts(item);
                const mediaLabel = primary ?? item.rssName ?? '未命名媒体';
                const sourceLabel = item.source === 'manual' ? '手动添加' : (item.rssName ?? 'RSS 订阅');
                const metaLabel = taskMetaLabel(item);
                const isCollection = item.type === 'movie' && isMovieCollectionYear(item.releaseYear);
                const typeTag = item.type === 'av'
                  ? <Tag color="magenta">成人 (AV)</Tag>
                  : item.type === 'movie'
                    ? <><Tag color="purple">电影</Tag>{isCollection && <Tag color="orange">合集</Tag>}</>
                    : item.type === 'season'
                      ? <Tag color="processing">全集</Tag>
                      : <Tag>分集</Tag>;
                const routeParts = [
                  item.jellyfinLibraryName ? `库: ${item.jellyfinLibraryName}` : null,
                  item.qbCategory ? `分类: ${item.qbCategory}` : null,
                  sourceLabel,
                ].filter(Boolean).join(' · ');
                return (
                  <div className={styles.activeTaskCell}>
                    <div className={styles.activeTaskTitleRow}>
                      <span className={styles.mediaNamePrimary}>{mediaLabel}</span>
                      {metaLabel && <span className={styles.activeEpisodeText}>{metaLabel}</span>}
                      {typeTag}
                    </div>
                    <div className={styles.mediaNameSecondary}>
                      {item.title ? `${item.title} · ${routeParts}` : routeParts}
                    </div>
                  </div>
                );
              },
            },
            {
              title: '状态',
              width: 158,
              render: (_, item) => {
                const badge = describeActiveState(item);
                const isIssue = item.status === 'needs_review';
                return (
                  <div className={styles.activeStateCell}>
                    <span className={styles.statusCell}>
                      <Tag color={badge.color}>{badge.label}</Tag>
                      {item.message && (
                        <Tooltip title={item.message}>
                          <ExclamationCircleOutlined
                            className={isIssue ? styles.activeErrorIcon : styles.statusNoteIcon}
                            aria-label={item.message}
                          />
                        </Tooltip>
                      )}
                    </span>
                    {isIssue && item.message && (
                      <span className={styles.activeStateNote}>{item.message}</span>
                    )}
                  </div>
                );
              },
            },
            {
              title: '进度 / 大小',
              width: 196,
              render: (_, item) => {
                if (item.downloadProgress === null) {
                  const stageHint = item.message
                    || (item.status === 'pending' ? '等待队列处理' : '等待任务就绪');
                  return <span className={styles.mediaNameSecondary}>{stageHint}</span>;
                }
                const percent = formatDownloadPercent(item.downloadProgress);
                return (
                  <div className={styles.activeProgressCell}>
                    <Progress
                      percent={percent}
                      size="small"
                      status={item.status === 'needs_review' ? 'exception' : undefined}
                    />
                    {item.totalSize !== null && (
                      <span className={styles.activeMetricSub}>
                        {formatByteSize(item.downloadedSize)} / {formatByteSize(item.totalSize)}
                      </span>
                    )}
                  </div>
                );
              },
            },
            {
              title: '速度 / 剩余',
              width: 144,
              render: (_, item) => {
                if (item.dlSpeed === null) return <span className={styles.mediaNameSecondary}>-</span>;
                return (
                  <div className={styles.activeSpeedCell}>
                    <span className={styles.activeSpeedValue}>{formatTransferSpeed(item.dlSpeed)}</span>
                    <span className={styles.activeMetricSub}>{formatEta(item.eta)}</span>
                  </div>
                );
              },
            },
            {
              title: '操作',
              width: 196,
              align: 'right',
              render: (_, item) => {
                const canRecheck = ['submitting', 'needs_review', 'added', 'downloading'].includes(item.status);
                return (
                  <div className={styles.mediaActions}>
                    {item.torrentHash && (
                      <Button type="link" size="small" onClick={() => onShowFiles(item)}>
                        查看文件
                      </Button>
                    )}
                    {canRecheck && (
                      <Button
                        type="link"
                        size="small"
                        loading={recheckId === item.id}
                        onClick={() => onRecheck(item.id)}
                      >
                        重新核对
                      </Button>
                    )}
                    <Button type="link" size="small" onClick={() => onOpenMedia(item)}>
                      详情
                    </Button>
                  </div>
                );
              },
            },
          ]}
        />
      )}
    </section>
  );
}
