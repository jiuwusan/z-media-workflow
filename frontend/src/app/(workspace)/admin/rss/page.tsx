'use client';

import {
  CheckOutlined,
  FilterOutlined,
  ReloadOutlined,
  SettingOutlined,
  SyncOutlined,
} from '@ant-design/icons';
import { Alert, Button, Drawer, Empty, Grid, Result, Spin, Tag } from 'antd';
import { useCallback, useEffect, useRef, useState } from 'react';
import { ApiCode, requestApi } from '../../../api-response';
import { withBasePath } from '../../../base-path';
import { ArticlePreview, cleanDescription } from './article-preview';
import type { ArticlePreviewData } from './article-preview';
import { FeedEditor, FeedManager } from './feed-manager';
import type { FeedEdit } from './feed-manager';
import {
  countUnreadArticles,
  formatRelativeSyncTime,
  listArticles,
  syncRssFeeds,
  writeRss,
} from './rss';
import type { RssArticle, RssFeed, RssSyncSummary, RssWrite } from './rss';
import styles from './rss.module.css';

const dateLabel = new Intl.DateTimeFormat('zh-CN', {
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  hour12: false,
});

/** 格式化订阅源面板顶部的最近成功同步时间。 */
function formatSyncedLabel(lastSyncedAt?: string | null): string {
  if (!lastSyncedAt) return '尚未同步';
  const parsed = new Date(lastSyncedAt);
  if (!Number.isFinite(parsed.getTime())) return '尚未同步';
  return `最近同步 ${dateLabel.format(parsed).replaceAll('/', '-')}`;
}

/** 根据后端返回的同步统计生成简明反馈提示。 */
function describeSyncSummary(summary: RssSyncSummary, singleFeed: boolean): {
  type: 'success' | 'info' | 'warning';
  text: string;
} {
  if (summary.total === 0) {
    return { type: 'info', text: '当前没有已启用的订阅源可同步' };
  }
  if (singleFeed) {
    const item = summary.items[0];
    if (!item) return { type: 'info', text: '未找到目标订阅源' };
    if (item.status === 'skipped_cooldown') {
      return { type: 'info', text: `「${item.name}」已在 60 秒内同步，已跳过重复拉取` };
    }
    if (item.status === 'failed') {
      return { type: 'warning', text: `「${item.name}」同步失败：${item.message ?? '上游响应异常'}` };
    }
    return { type: 'success', text: `「${item.name}」同步完成（当前缓存 ${item.articleCount} 篇）` };
  }
  if (summary.synced === 0 && summary.failed === 0 && summary.skippedCooldown > 0) {
    return { type: 'info', text: `全部 ${summary.skippedCooldown} 个启用订阅源均已在 60 秒内同步，已跳过重复拉取` };
  }
  const parts: string[] = [];
  if (summary.synced > 0) parts.push(`成功更新 ${summary.synced} 个`);
  if (summary.skippedCooldown > 0) parts.push(`60 秒冷却跳过 ${summary.skippedCooldown} 个`);
  if (summary.failed > 0) {
    const failedNames = summary.items
      .filter(item => item.status === 'failed')
      .map(item => item.message ? `${item.name}（${item.message}）` : item.name)
      .join('；');
    parts.push(`失败 ${summary.failed} 个${failedNames ? `：${failedNames}` : ''}`);
  }
  return {
    type: summary.failed > 0 ? 'warning' : 'success',
    text: `同步完成：${parts.join('，')}`,
  };
}

/** 按接口返回顺序显示订阅来源、未读计数及同步健康状态，供桌面侧栏与手机底部抽屉复用。 */
function SourceList({ feeds, selectedId, onSelect }: {
  feeds: RssFeed[];
  selectedId: string | null;
  onSelect: (feedId: string) => void;
}) {
  return (
    <ul className={styles.sourceList}>
      {feeds.map(feed => {
        const unread = countUnreadArticles(feed);
        const relativeSync = formatRelativeSyncTime(feed.lastSyncedAt);
        const subtitle = !feed.enabled
          ? `已停用 · ${relativeSync}`
          : feed.hasError && feed.lastError
            ? `${feed.lastError} · ${relativeSync}`
            : relativeSync;
        return (
          <li key={feed.id}>
            <button
              type="button"
              aria-pressed={selectedId === feed.id}
              data-disabled={!feed.enabled}
              onClick={() => onSelect(feed.id)}
            >
              <span className={styles.sourceRowTop}>
                <span className={styles.sourceName}>{feed.name}</span>
                {feed.hasError ? (
                  <span className={`${styles.sourceBadge} ${styles.sourceBadgeError}`}>异常</span>
                ) : !feed.enabled ? (
                  <span className={`${styles.sourceBadge} ${styles.sourceBadgeMuted}`}>停用</span>
                ) : (
                  <span
                    className={`${styles.sourceBadge} ${unread > 0 ? styles.sourceBadgeUnread : styles.sourceBadgeMuted}`}
                    aria-label={`未读 ${unread} 篇`}
                  >
                    {unread}
                  </span>
                )}
              </span>
              <span className={styles.sourceRowSub}>{subtitle}</span>
            </button>
          </li>
        );
      })}
    </ul>
  );
}

/** 管理员浏览本地自管 RSS 缓存文章并维护订阅源与上游同步。 */
function RssArticles() {
  const desktop = Boolean(Grid.useBreakpoint().md);
  const [feeds, setFeeds] = useState<RssFeed[]>();
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<{ code?: number; message: string }>();
  const [notice, setNotice] = useState<{ type: 'success' | 'info' | 'warning' | 'error'; text: string }>();
  const [writing, setWriting] = useState(false);
  const [syncingMode, setSyncingMode] = useState<'all' | string | null>(null);
  const [manager, setManager] = useState(false);
  const [sourcePicker, setSourcePicker] = useState(false);
  const [edit, setEdit] = useState<FeedEdit>();
  const [preview, setPreview] = useState<ArticlePreviewData>();
  const readRequest = useRef<AbortController | null>(null);
  const activeWrite = useRef(false);

  /** 纯本地读取 MariaDB 已持久化的订阅源与缓存文章，保留当前选中订阅 ID。 */
  const load = useCallback(() => {
    readRequest.current?.abort();
    const controller = new AbortController();
    readRequest.current = controller;
    return requestApi<{ items: RssFeed[] }>('/api/rss', { cache: 'no-store', signal: controller.signal }).then(response => {
      if (!response || controller.signal.aborted) return;
      if (response.code === ApiCode.Success && Array.isArray(response.data?.items)) {
        const items = response.data.items;
        setFeeds(items);
        setSelectedId(current => items.some(feed => feed.id === current) ? current : items[0]?.id ?? null);
      } else {
        setLoadError({ code: response.code, message: response.code === ApiCode.Success ? '订阅响应格式无效' : response.message });
      }
    }).catch(() => {
      if (!controller.signal.aborted) setLoadError({ message: '暂时无法读取 RSS 订阅，请重试' });
    }).finally(() => {
      if (!controller.signal.aborted) setLoading(false);
    });
  }, []);

  useEffect(() => {
    void load();
    return () => readRequest.current?.abort();
  }, [load]);

  /** 纯本地刷新：重读数据库缓存列表，绝不向上游 PT 站发起 HTTP 请求。 */
  function refresh() {
    setLoading(true);
    setLoadError(undefined);
    return load();
  }

  /** 提交订阅维护或已读写入并回读最新本地快照，统一拦截并发写操作。 */
  async function save(write: RssWrite) {
    if (activeWrite.current) return false;
    activeWrite.current = true;
    setWriting(true);
    try {
      const saved = await writeRss(write);
      if (saved) await refresh();
      return saved;
    } finally {
      activeWrite.current = false;
      setWriting(false);
    }
  }

  /** 显式触发上游 XML 同步（单源或全部启用源），完成后回读本地列表并展示冷却/更新摘要。 */
  async function triggerSync(feedId?: string) {
    if (activeWrite.current) return;
    activeWrite.current = true;
    setSyncingMode(feedId ?? 'all');
    setNotice(undefined);
    try {
      const summary = await syncRssFeeds(feedId);
      await refresh();
      if (summary) {
        setNotice(describeSyncSummary(summary, Boolean(feedId)));
      }
    } catch (failure) {
      setNotice({
        type: 'error',
        text: failure instanceof Error ? failure.message : '同步订阅失败，请重试',
      });
    } finally {
      activeWrite.current = false;
      setSyncingMode(null);
    }
  }

  /** 纯本地标记单篇或整源文章为已读。 */
  async function markRead(feedId: string, articleId?: string) {
    setNotice(undefined);
    try {
      await save({ method: 'PATCH', path: '/articles/read', body: { feedId, articleId } });
    } catch (error) {
      setNotice({
        type: 'error',
        text: error instanceof Error ? error.message : '标记已读失败，请重试',
      });
    }
  }

  /** 切换当前查看的订阅源并收起手机底部抽屉。 */
  function chooseSource(feedId: string) {
    setSelectedId(feedId);
    setSourcePicker(false);
  }

  /** 打开经 DOMPurify 消毒后的文章正文预览抽屉。 */
  function openArticle(article: RssArticle, feedName: string) {
    setPreview({ title: article.title, source: feedName, html: cleanDescription(article.description) });
  }

  if (loadError?.code === ApiCode.Forbidden) {
    return <div className="surface"><Result status={403} title={loadError.message} extra={<Button href={withBasePath('/')}>返回首页</Button>} /></div>;
  }

  const busy = writing || syncingMode !== null;
  const currentFeed = feeds?.find(feed => feed.id === selectedId);
  const currentUnread = countUnreadArticles(currentFeed);
  const articles = listArticles(currentFeed);

  return (
    <div className={styles.page}>
      <header className={styles.subscriptionToolbar}>
        {feeds && (
          <div className={styles.actions}>
            <Button icon={<SettingOutlined aria-hidden="true" />} onClick={() => setManager(true)}>
              管理订阅
            </Button>
            <Button
              icon={<ReloadOutlined aria-hidden="true" />}
              loading={loading && syncingMode === null}
              disabled={busy}
              onClick={() => void refresh()}
            >
              刷新列表
            </Button>
            <Button
              type="primary"
              icon={<SyncOutlined aria-hidden="true" />}
              loading={syncingMode === 'all'}
              disabled={busy || feeds.length === 0}
              onClick={() => void triggerSync()}
            >
              同步全部
            </Button>
          </div>
        )}
      </header>
      {loadError && (
        <Alert
          type="error"
          showIcon
          title={loadError.message}
          action={<Button size="small" loading={loading} disabled={busy} onClick={() => void refresh()}>重试</Button>}
        />
      )}
      {notice && (
        <Alert
          type={notice.type}
          showIcon
          closable
          onClose={() => setNotice(undefined)}
          title={notice.text}
        />
      )}
      {!feeds && loading && <Spin aria-label="正在读取 RSS 订阅" />}
      {feeds && (
        <>
          {feeds.length > 0 && (
            <div className={styles.mobileSources}>
              <Button
                icon={<FilterOutlined aria-hidden="true" />}
                aria-haspopup="dialog"
                aria-expanded={sourcePicker}
                onClick={() => setSourcePicker(true)}
              >
                <span className={styles.sourceButtonLabel}>
                  {currentFeed ? `订阅来源 · ${currentFeed.name} (${currentUnread})` : '订阅来源'}
                </span>
              </Button>
            </div>
          )}
          <div className={styles.layout} data-has-feeds={feeds.length > 0}>
            {!!feeds.length && (
              <aside className={`surface ${styles.sources}`} aria-label="订阅来源">
                <div className={styles.sourcesHead}>
                  <h2>订阅来源</h2>
                  <span className={styles.sourceCount}>{feeds.length} 个源</span>
                </div>
                <SourceList feeds={feeds} selectedId={selectedId} onSelect={chooseSource} />
              </aside>
            )}
            <section className={`surface ${styles.articles}`} aria-labelledby="rss-articles">
              <header className={styles.articleHeader}>
                <div className={styles.articleHeaderInfo}>
                  <h2 id="rss-articles">{currentFeed?.name ?? '订阅文章'}</h2>
                  {currentFeed && (
                    <Tag color={currentFeed.enabled ? 'success' : undefined}>
                      {currentFeed.enabled ? '已启用' : '已停用'}
                    </Tag>
                  )}
                  <span className={styles.count} aria-live="polite">
                    {currentFeed
                      ? `${articles.length} 篇（未读 ${currentUnread}） · ${formatSyncedLabel(currentFeed.lastSyncedAt)}`
                      : `${articles.length} 篇`}
                  </span>
                </div>
                {currentFeed && (
                  <div className={styles.articleHeaderActions}>
                    <Button
                      size="small"
                      icon={<SyncOutlined aria-hidden="true" />}
                      loading={syncingMode === currentFeed.id}
                      disabled={busy || loading}
                      onClick={() => void triggerSync(currentFeed.id)}
                    >
                      同步本源
                    </Button>
                    <Button
                      size="small"
                      icon={<CheckOutlined aria-hidden="true" />}
                      disabled={busy || loading || currentUnread === 0}
                      onClick={() => void markRead(currentFeed.id)}
                    >
                      整源标为已读
                    </Button>
                  </div>
                )}
              </header>
              {currentFeed?.hasError && currentFeed.lastError && (
                <div className={styles.feedAlertWrap}>
                  <Alert
                    type="warning"
                    showIcon
                    title={`最近同步异常：${currentFeed.lastError}（下方仍保留本地已缓存文章）`}
                  />
                </div>
              )}
              {articles.length === 0 ? (
                <div className={styles.emptyState}>
                  <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description={feeds.length ? '暂无缓存文章' : '暂无订阅'}>
                    {feeds.length && currentFeed ? (
                      <Button
                        icon={<SyncOutlined aria-hidden="true" />}
                        loading={syncingMode === currentFeed.id}
                        disabled={busy || loading}
                        onClick={() => void triggerSync(currentFeed.id)}
                      >
                        同步本源
                      </Button>
                    ) : (
                      <Button type="primary" onClick={() => setEdit({ kind: 'add' })}>新增订阅</Button>
                    )}
                  </Empty>
                </div>
              ) : (
                <ul className={styles.articleList}>
                  {articles.map(({ article, source: feedName, timestamp }) => {
                    const date = Number.isFinite(timestamp) ? new Date(timestamp) : null;
                    const read = article.isRead === true;
                    return (
                      <li key={`${currentFeed?.id ?? feedName}:${article.id}`} className={styles.article} data-read={read}>
                        <div className={styles.articleMain}>
                          <button
                            type="button"
                            className={styles.title}
                            aria-haspopup="dialog"
                            onClick={() => openArticle(article, feedName)}
                          >
                            {article.title}
                          </button>
                          <div className={styles.articleMeta}>
                            <span>{feedName}</span>
                            <span aria-hidden="true">·</span>
                            {date
                              ? <time dateTime={date.toISOString()}>{dateLabel.format(date).replaceAll('/', '-')}</time>
                              : <span aria-label="发布时间未知">—</span>}
                            {article.category && (
                              <>
                                <span aria-hidden="true">·</span>
                                <span>{article.category}</span>
                              </>
                            )}
                          </div>
                        </div>
                        <div className={styles.articleActions}>
                          <span className={styles.readState}>{read ? '已读' : '未读'}</span>
                          {!read && currentFeed && (
                            <Button
                              type="link"
                              size="small"
                              disabled={busy || loading}
                              aria-label={`标为已读：${article.title}`}
                              onClick={() => void markRead(currentFeed.id, article.id)}
                            >
                              标为已读
                            </Button>
                          )}
                        </div>
                      </li>
                    );
                  })}
                </ul>
              )}
            </section>
          </div>
          <Drawer
            title="订阅来源"
            placement="bottom"
            size="min(420px, 64dvh)"
            open={sourcePicker && !desktop}
            onClose={() => setSourcePicker(false)}
          >
            <SourceList feeds={feeds} selectedId={selectedId} onSelect={chooseSource} />
          </Drawer>
          <FeedManager
            desktop={desktop}
            open={manager}
            feeds={feeds}
            disabled={busy}
            onClose={() => setManager(false)}
            onEdit={setEdit}
            onSave={save}
          />
          {edit && <FeedEditor edit={edit} onClose={() => setEdit(undefined)} onSave={save} />}
          <ArticlePreview article={preview} onClose={() => setPreview(undefined)} />
        </>
      )}
    </div>
  );
}

/** RSS 管理入口展示本地自管订阅来源与缓存文章。 */
export default function RssPage() {
  return (
    <main className={'workspace ' + styles.page}>
      <h1>RSS 管理</h1>
      <RssArticles />
    </main>
  );
}
