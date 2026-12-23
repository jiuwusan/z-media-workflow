'use client';

import { CheckOutlined, FilterOutlined, ReloadOutlined, SettingOutlined } from '@ant-design/icons';
import { Alert, Button, Drawer, Empty, Grid, Result, Spin } from 'antd';
import { useCallback, useEffect, useRef, useState } from 'react';
import { ApiCode, requestApi } from '../../../api-response';
import { withBasePath } from '../../../base-path';
import { ArticlePreview, cleanDescription } from './article-preview';
import type { ArticlePreviewData } from './article-preview';
import { FeedEditor, FeedManager } from './feed-manager';
import type { FeedEdit } from './feed-manager';
import { listArticles, writeRss } from './rss';
import type { RssArticle, RssFeed, RssWrite } from './rss';
import styles from './rss.module.css';

const dateLabel = new Intl.DateTimeFormat('zh-CN', { year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false });

/** 按接口返回顺序显示订阅来源，供桌面栏和手机抽屉复用。 */
function SourceList({ feeds, selected, onSelect }: {
  feeds: RssFeed[];
  selected: string | null;
  onSelect: (name: string) => void;
}) {
  return (
    <ul className={styles.sourceList}>
      {feeds.map(({ name }) => (
        <li key={name}>
          <button type="button" aria-pressed={selected === name} onClick={() => onSelect(name)}>{name}</button>
        </li>
      ))}
    </ul>
  );
}

/** 管理员浏览 qBittorrent 已保存的结果并维护根目录订阅。 */
function RssArticles() {
  const desktop = Boolean(Grid.useBreakpoint().md);
  const [feeds, setFeeds] = useState<RssFeed[]>();
  const [source, setSource] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<{ code?: number; message: string }>();
  const [articleError, setArticleError] = useState('');
  const [writing, setWriting] = useState(false);
  const [manager, setManager] = useState(false);
  const [sourcePicker, setSourcePicker] = useState(false);
  const [edit, setEdit] = useState<FeedEdit>();
  const [preview, setPreview] = useState<ArticlePreviewData>();
  const readRequest = useRef<AbortController | null>(null);
  const activeWrite = useRef(false);

  /** 刷新 qBittorrent 已保存的结果并保留有效来源。 */
  const load = useCallback(() => {
    readRequest.current?.abort();
    const controller = new AbortController();
    readRequest.current = controller;
    return requestApi<{ items: RssFeed[] }>('/api/rss', { cache: 'no-store', signal: controller.signal }).then(response => {
      if (!response || controller.signal.aborted) return;
      if (response.code === ApiCode.Success && Array.isArray(response.data?.items)) {
        const items = response.data.items;
        setFeeds(items);
        setSource(current => items.some(feed => feed.name === current) ? current : items[0]?.name ?? null);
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

  /** 开始一次用户触发的刷新，已有文章保留到新列表读取成功。 */
  function refresh() {
    setLoading(true);
    setLoadError(undefined);
    return load();
  }

  /** 提交写入并回读最新列表，统一拦截重复操作。 */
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

  /** 更新单篇或整源已读状态，展示本次操作的失败原因。 */
  async function markRead(name: string, articleId?: string) {
    setArticleError('');
    try {
      await save({ method: 'PATCH', path: '/articles/read', body: { name, articleId } });
    } catch (error) {
      setArticleError(error instanceof Error ? error.message : '标记已读失败，请重试');
    }
  }

  /** 选择来源并收起手机抽屉。 */
  function chooseSource(name: string) {
    setSource(name);
    setSourcePicker(false);
  }

  /** 打开文章正文预览，保留当前列表和来源筛选。 */
  function openArticle(article: RssArticle, feedName: string) {
    setPreview({ title: article.title, source: feedName, html: cleanDescription(article.description) });
  }

  if (loadError?.code === ApiCode.Forbidden) {
    return <div className="surface"><Result status={403} title={loadError.message} extra={<Button href={withBasePath('/')}>返回首页</Button>} /></div>;
  }

  const articles = listArticles(feeds?.find(feed => feed.name === source));
  return (
    <div className={styles.page}>
      <header className={styles.subscriptionToolbar}>
        {feeds && (
          <div className={styles.actions}>
            <Button icon={<SettingOutlined aria-hidden="true" />} onClick={() => setManager(true)}>管理订阅</Button>
            <Button type="primary" icon={<ReloadOutlined aria-hidden="true" />} loading={loading} disabled={writing} onClick={() => void refresh()}>刷新列表</Button>
          </div>
        )}
      </header>
      {loadError && (
        <Alert type="error" showIcon title={loadError.message}
          action={<Button size="small" loading={loading} disabled={writing} onClick={() => void refresh()}>重试</Button>} />
      )}
      {articleError && <Alert type="error" showIcon title={articleError} />}
      {!feeds && loading && <Spin aria-label="正在读取 RSS 订阅" />}
      {feeds && (
        <>
          {feeds.length > 0 && (
            <div className={styles.mobileSources}>
              <Button icon={<FilterOutlined aria-hidden="true" />} aria-haspopup="dialog"
                aria-expanded={sourcePicker} onClick={() => setSourcePicker(true)}>
                <span className={styles.sourceButtonLabel}>{source ? `订阅来源 · ${source}` : '订阅来源'}</span>
              </Button>
            </div>
          )}
          <div className={styles.layout} data-has-feeds={feeds.length > 0}>
            {!!feeds.length && (
              <aside className={`surface ${styles.sources}`} aria-label="订阅来源">
                <h2>订阅来源</h2>
                <SourceList feeds={feeds} selected={source} onSelect={chooseSource} />
              </aside>
            )}
            <section className={`surface ${styles.articles}`} aria-labelledby="rss-articles">
              <header className={styles.articleHeader}>
                <h2 id="rss-articles">{source ?? '订阅文章'}</h2>
                <span className={styles.count} aria-live="polite">{articles.length} 篇</span>
                {source !== null && (
                  <Button size="small" icon={<CheckOutlined aria-hidden="true" />} disabled={writing || loading}
                    onClick={() => void markRead(source)}>整源标为已读</Button>
                )}
              </header>
              {articles.length === 0 ? (
                <div className={styles.emptyState}>
                  <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description={feeds.length ? '暂无文章' : '暂无订阅'}>
                    {feeds.length
                      ? <Button loading={loading} disabled={writing} onClick={() => void refresh()}>刷新列表</Button>
                      : <Button type="primary" onClick={() => setEdit({ kind: 'add' })}>新增订阅</Button>}
                  </Empty>
                </div>
              ) : (
                <ul className={styles.articleList}>
                  {articles.map(({ article, source: feedName, timestamp }) => {
                    const date = Number.isFinite(timestamp) ? new Date(timestamp) : null;
                    const read = article.isRead === true;
                    return (
                      <li key={JSON.stringify([feedName, article.id])} className={styles.article} data-read={read}>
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
                            <span>{feedName}</span><span aria-hidden="true">·</span>
                            {date ? <time dateTime={date.toISOString()}>{dateLabel.format(date)}</time> : <span aria-label="发布时间未知">—</span>}
                          </div>
                        </div>
                        <div className={styles.articleActions}>
                          <span className={styles.readState}>{read ? '已读' : '未读'}</span>
                          {!read && <Button type="link" size="small" disabled={writing || loading}
                            aria-label={`标为已读：${article.title}`} onClick={() => void markRead(feedName, article.id)}>标为已读</Button>}
                        </div>
                      </li>
                    );
                  })}
                </ul>
              )}
            </section>
          </div>
          <Drawer title="订阅来源" placement="bottom" size="min(420px, 64dvh)" open={sourcePicker && !desktop} onClose={() => setSourcePicker(false)}>
            <SourceList feeds={feeds} selected={source} onSelect={chooseSource} />
          </Drawer>
          <FeedManager desktop={desktop} open={manager} feeds={feeds} onClose={() => setManager(false)} onEdit={setEdit} />
          {edit && <FeedEditor edit={edit} onClose={() => setEdit(undefined)} onSave={save} />}
          <ArticlePreview article={preview} onClose={() => setPreview(undefined)} />
        </>
      )}
    </div>
  );
}

/** RSS 管理入口展示订阅来源与文章。 */
export default function RssPage() {
  return (
    <main className={'workspace ' + styles.page}>
      <h1>RSS 管理</h1>
      <RssArticles />
    </main>
  );
}
