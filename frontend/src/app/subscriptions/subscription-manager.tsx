'use client';

import { Alert, Button, Empty, Form, Input, Modal } from 'antd';
import { useState } from 'react';
import { articleLink, INITIAL_LOAD_ERROR, responseErrorMessage, type SubscriptionFeed } from './subscription-data';

const endpoint = '/api/subscriptions';
const dateFormat = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'medium', timeStyle: 'short', timeZone: 'Asia/Shanghai' });

type FeedFields = { url: string; path?: string };
type Action = 'reload' | 'add' | 'delete' | 'refresh';
type Notice = { type: 'success' | 'error' | 'warning'; text: string };

const actionError: Record<Action, string> = {
  reload: INITIAL_LOAD_ERROR,
  add: '暂时无法添加订阅，请稍后重试。',
  delete: '暂时无法删除订阅，请稍后重试。',
  refresh: '暂时无法刷新订阅，请稍后重试。',
};

async function request(url: string, fallback: string, options?: RequestInit) {
  let response: Response;
  try {
    response = await fetch(url, { cache: 'no-store', ...options });
  } catch {
    throw new Error(fallback);
  }
  if (response.status === 401) {
    window.location.replace('/login');
    return null;
  }
  if (!response.ok) throw new Error(await responseErrorMessage(response, fallback));
  return response;
}

export function SubscriptionManager({ initialFeeds, initialError }: {
  initialFeeds: SubscriptionFeed[] | null;
  initialError?: string;
}) {
  const [feeds, setFeeds] = useState(initialFeeds);
  const [selectedPath, setSelectedPath] = useState(initialFeeds?.[0]?.path);
  const [action, setAction] = useState<Action | null>(null);
  const [notice, setNotice] = useState<Notice | undefined>(initialError ? { type: 'error', text: initialError } : undefined);
  const [dialog, setDialog] = useState<'add' | 'delete' | null>(null);
  const [dialogError, setDialogError] = useState<string>();
  const busy = action !== null;
  const selected = feeds?.find((feed) => feed.path === selectedPath) ?? feeds?.[0];

  async function loadFeeds(preferredPath = selected?.path) {
    const response = await request(endpoint, actionError.reload);
    if (!response) return;
    const { feeds: current } = await response.json() as { feeds: SubscriptionFeed[] };
    setFeeds(current);
    setSelectedPath(current.find((feed) => feed.path === preferredPath)?.path ?? current[0]?.path);
  }

  async function reloadFeeds() {
    setAction('reload');
    setNotice(undefined);
    try {
      await loadFeeds();
    } catch (error) {
      setNotice({ type: 'error', text: error instanceof Error ? error.message : actionError.reload });
    } finally {
      setAction(null);
    }
  }

  function openDialog(next: 'add' | 'delete') {
    setDialogError(undefined);
    setDialog(next);
  }

  async function changeFeed(kind: Exclude<Action, 'reload'>, fields: FeedFields | { path: string }) {
    setAction(kind);
    setNotice(undefined);
    setDialogError(undefined);
    try {
      const response = await request(kind === 'refresh' ? `${endpoint}/refresh` : endpoint, actionError[kind], {
        method: kind === 'delete' ? 'DELETE' : 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(fields),
      });
      if (!response) return;

      if (kind === 'refresh') {
        setNotice({ type: 'success', text: '已向 qBittorrent 请求刷新。稍后可重新读取列表查看更新。' });
        return;
      }

      setDialog(null);
      if (kind === 'delete') setFeeds((current) => current?.filter((feed) => feed.path !== fields.path) ?? null);
      const result = kind === 'add' ? '订阅已添加。' : '订阅已删除。';
      try {
        await loadFeeds(kind === 'add' ? fields.path : undefined);
        setNotice({ type: 'success', text: result });
      } catch {
        setNotice({ type: 'warning', text: `${result}暂时无法重新读取列表，请重试。` });
      }
    } catch (error) {
      const text = error instanceof Error ? error.message : actionError[kind];
      if (kind === 'refresh') setNotice({ type: 'error', text });
      else setDialogError(text);
    } finally {
      setAction(null);
    }
  }

  function addFeed({ url, path }: FeedFields) {
    const fullPath = path?.trim();
    return changeFeed('add', { url: url.trim(), ...(fullPath ? { path: fullPath } : {}) });
  }

  return (
    <>
      {notice && (
        <Alert className="setup-error" type={notice.type} title={notice.text} showIcon
          role={notice.type === 'error' ? 'alert' : 'status'} />
      )}
      <div className="subscriptions-grid">
        <section className="setup-panel subscriptions-panel" aria-labelledby="subscriptions-list-heading" aria-busy={busy}>
          <div className="subscriptions-panel-header">
            <h2 id="subscriptions-list-heading">订阅列表{feeds && <span className="item-count">{feeds.length}</span>}</h2>
            <div className="configuration-actions">
              <Button type="primary" disabled={busy} onClick={() => openDialog('add')}>添加订阅</Button>
              <Button loading={action === 'reload'} disabled={busy} onClick={() => void reloadFeeds()}>重新读取列表</Button>
            </div>
          </div>
          {feeds?.length ? (
            <ul className="subscription-items">
              {feeds.map((feed) => (
                <li key={feed.path}>
                  <Button className="subscription-select" type={feed.path === selected?.path ? 'default' : 'text'}
                    aria-pressed={feed.path === selected?.path} disabled={busy} onClick={() => setSelectedPath(feed.path)}>
                    <span className="subscription-select-label">
                      <strong>{feed.name}</strong>
                      {feed.path !== feed.name && <span className="subscription-secondary">{feed.path}</span>}
                    </span>
                  </Button>
                </li>
              ))}
            </ul>
          ) : (
            feeds && <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="暂无订阅" />
          )}
        </section>
        <section className="setup-panel subscriptions-panel" aria-labelledby="subscription-articles-heading" aria-busy={busy}>
          <div className="subscriptions-panel-header">
            <h2 id="subscription-articles-heading">
              {selected ? selected.name : '文章'}
              {selected && <span className="item-count">{selected.articles.length} 篇</span>}
            </h2>
            {selected && (
              <div className="configuration-actions">
                <Button loading={action === 'refresh'} disabled={busy}
                  onClick={() => void changeFeed('refresh', { path: selected.path })}>刷新订阅</Button>
                <Button danger disabled={busy} onClick={() => openDialog('delete')}>删除订阅</Button>
              </div>
            )}
          </div>
          {selected?.articles.length ? (
            <ul className="subscription-articles">
              {selected.articles.map((article) => {
                const link = articleLink(article.link);
                const time = article.date ? Date.parse(article.date) : NaN;
                return (
                  <li key={article.id}>
                    {link ? <a href={link} target="_blank" rel="noopener noreferrer">{article.title}</a> : article.title}
                    {Number.isFinite(time) && (
                      <time className="subscription-secondary" dateTime={new Date(time).toISOString()}>
                        {dateFormat.format(time)}
                      </time>
                    )}
                  </li>
                );
              })}
            </ul>
          ) : (
            <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description={selected ? '暂无文章' : '选择订阅后查看文章'} />
          )}
        </section>
      </div>
      <Modal title="添加 RSS 订阅" open={dialog === 'add'} okText="添加订阅" cancelText="取消" destroyOnHidden
        okButtonProps={{ htmlType: 'submit', form: 'add-rss-subscription' }}
        confirmLoading={action === 'add'} cancelButtonProps={{ disabled: busy }} closable={!busy} keyboard={!busy}
        mask={{ closable: !busy }} onCancel={() => setDialog(null)}>
        <Form<FeedFields> id="add-rss-subscription" layout="vertical" preserve={false} disabled={busy} onFinish={addFeed}>
          <Form.Item name="url" label="RSS 地址"
            rules={[
              { required: true, whitespace: true, message: '请输入 RSS 地址。' },
              { pattern: /^\s*https?:\/\//i, message: '请输入以 http:// 或 https:// 开头的地址。' },
            ]}>
            <Input type="password" autoComplete="new-password" inputMode="url" maxLength={4096} />
          </Form.Item>
          <Form.Item name="path" label="完整路径（选填）" extra="用反斜杠分隔文件夹与订阅名称，留空由 qBittorrent 命名。">
            <Input placeholder="动漫\每周更新" autoComplete="off" maxLength={1024} />
          </Form.Item>
        </Form>
        {dialogError && <Alert type="error" title={dialogError} showIcon role="alert" />}
      </Modal>
      <Modal title="删除 RSS 订阅" open={dialog === 'delete'} okText="删除订阅" cancelText="取消"
        okButtonProps={{ danger: true }} confirmLoading={action === 'delete'} cancelButtonProps={{ disabled: busy }}
        closable={!busy} keyboard={!busy} mask={{ closable: !busy }} onCancel={() => setDialog(null)}
        onOk={() => selected && changeFeed('delete', { path: selected.path })}>
        <p className="subscription-delete-message">确定删除「{selected?.path}」？已下载的文件会保留。</p>
        {dialogError && <Alert type="error" title={dialogError} showIcon role="alert" />}
      </Modal>
    </>
  );
}
