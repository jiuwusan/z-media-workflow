'use client';

import { MoreOutlined, PlusOutlined } from '@ant-design/icons';
import { Alert, Button, Drawer, Dropdown, Empty, Form, Input, Modal } from 'antd';
import { useState } from 'react';
import type { RssFeed, RssWrite } from './rss';
import styles from './rss.module.css';

export type FeedEdit = { kind: 'add' } | { kind: 'url' | 'remove'; feed: RssFeed };
type EditValues = { url?: string };
type EditProps = {
  edit: FeedEdit;
  onClose: () => void;
  onSave: (write: RssWrite) => Promise<boolean>;
};

/** 构造新增、修改地址或删除请求。 */
function feedWrite(edit: FeedEdit, values: EditValues): RssWrite {
  switch (edit.kind) {
    case 'add': return { method: 'POST', path: '/feeds', body: { url: values.url ?? '' } };
    case 'url': return { method: 'PATCH', path: '/feeds/url', body: { name: edit.feed.name, url: values.url ?? '' } };
    case 'remove': return { method: 'DELETE', path: '/feeds', body: { name: edit.feed.name } };
  }
}

/** 展示订阅维护入口，移动端使用保留文章滚动位置的全屏抽屉。 */
export function FeedManager({ desktop, open, feeds, onClose, onEdit }: {
  desktop: boolean;
  open: boolean;
  feeds: RssFeed[];
  onClose: () => void;
  onEdit: (value: FeedEdit) => void;
}) {
  const content = (
    <>
      <div className={styles.managerToolbar}>
        <Button type="primary" icon={<PlusOutlined aria-hidden="true" />} onClick={() => onEdit({ kind: 'add' })}>新增订阅</Button>
      </div>
      {feeds.length === 0 ? <Empty description="暂无订阅" image={Empty.PRESENTED_IMAGE_SIMPLE} /> : (
        <ul className={styles.managerList}>
          {feeds.map(feed => (
            <li key={feed.name}>
              <div className={styles.managerDetails}><strong>{feed.name}</strong><span>{feed.url}</span></div>
              <Dropdown trigger={['click']} menu={{
                items: [
                  { key: 'url', label: '修改地址' },
                  { key: 'remove', label: '删除', danger: true },
                ],
                onClick: ({ key }) => onEdit({ kind: key === 'url' ? 'url' : 'remove', feed }),
              }}>
                <Button icon={<MoreOutlined aria-hidden="true" />} aria-label={`订阅操作：${feed.name}`}>更多</Button>
              </Dropdown>
            </li>
          ))}
        </ul>
      )}
    </>
  );
  return desktop
    ? <Modal title="管理订阅" open={open} onCancel={onClose} footer={null} width={620}>{content}</Modal>
    : <Drawer title="管理订阅" open={open} placement="right" size="100%" onClose={onClose}>{content}</Drawer>;
}

const editTitle = { add: '新增订阅', url: '修改订阅地址', remove: '删除订阅' } as const;

/** 维护单个订阅，在失败时保留输入和操作上下文。 */
export function FeedEditor({ edit, onClose, onSave }: EditProps) {
  const [form] = Form.useForm<EditValues>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const removing = edit.kind === 'remove';

  /** 提交当前操作，成功后退出编辑，再由页面回读订阅列表。 */
  async function submit(values: EditValues = {}) {
    setBusy(true);
    setError('');
    try {
      if (await onSave(feedWrite(edit, values))) onClose();
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : '操作失败，请重试');
    } finally {
      setBusy(false);
    }
  }

  return (
    <Modal
      title={editTitle[edit.kind]}
      open
      zIndex={1100}
      onCancel={() => { if (!busy) onClose(); }}
      onOk={() => { if (removing) void submit(); else form.submit(); }}
      okText={removing ? '删除' : '保存'}
      cancelText="取消"
      confirmLoading={busy}
      okButtonProps={{ danger: removing }}
      cancelButtonProps={{ disabled: busy }}
      closable={!busy}
    >
      {error && <Alert type="error" showIcon title={error} className={styles.alert} />}
      {removing ? <p className={styles.confirmation}>确定删除订阅「{edit.feed.name}」吗？</p> : (
        <Form<EditValues>
          layout="vertical"
          form={form}
          initialValues={edit.kind === 'add' ? {} : { url: edit.feed.url }}
          onFinish={submit}
          disabled={busy}
        >
          <Form.Item name="url" label="订阅地址" rules={[{ required: true, whitespace: true, message: '请输入订阅地址' }]}>
            <Input inputMode="url" placeholder="https://" />
          </Form.Item>
        </Form>
      )}
    </Modal>
  );
}
