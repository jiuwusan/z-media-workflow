'use client';

import { PlusOutlined } from '@ant-design/icons';
import { Alert, Button, Drawer, Empty, Form, Input, InputNumber, Modal, Switch, Tag } from 'antd';
import { useState } from 'react';
import { maskFeedUrlForDisplay } from './rss';
import type { RssFeed, RssWrite } from './rss';
import styles from './rss.module.css';

export type FeedEdit =
  | { kind: 'add' }
  | { kind: 'edit' | 'remove'; feed: RssFeed };

type EditValues = {
  url: string;
  name?: string;
  maxArticles: number;
  enabled: boolean;
};

type EditProps = {
  edit: FeedEdit;
  onClose: () => void;
  onSave: (write: RssWrite) => Promise<boolean>;
};

/** 构造新增、编辑或删除订阅源的请求载荷。 */
function feedWrite(edit: FeedEdit, values: EditValues): RssWrite {
  if (edit.kind === 'remove') {
    return { method: 'DELETE', path: `/feeds/${edit.feed.id}` };
  }
  const trimmedName = values.name?.trim() ?? '';
  if (edit.kind === 'add') {
    return {
      method: 'POST',
      path: '/feeds',
      body: {
        url: values.url.trim(),
        ...(trimmedName ? { name: trimmedName } : {}),
        maxArticles: values.maxArticles,
        enabled: values.enabled,
      },
    };
  }
  return {
    method: 'PATCH',
    path: `/feeds/${edit.feed.id}`,
    body: {
      url: values.url.trim(),
      name: trimmedName,
      maxArticles: values.maxArticles,
      enabled: values.enabled,
    },
  };
}

/** 校验订阅名称不包含英文逗号或控制字符（兼容 qBittorrent 单标签约束）。 */
async function validateFeedName(_: unknown, raw: string | undefined, required: boolean) {
  const trimmed = raw?.trim() ?? '';
  if (!trimmed) {
    if (required) throw new Error('请输入订阅名称');
    return;
  }
  if (trimmed.length > 128) throw new Error('订阅名称不能超过 128 个字符');
  if (trimmed.includes(',')) throw new Error('订阅名称同时作为 qBittorrent 标签，不能包含英文逗号 ,');
  if (/[\u0000-\u001f\u007f]/u.test(trimmed)) throw new Error('订阅名称包含不支持的控制字符');
}

/** 展示自管订阅源维护入口，桌面端为弹窗，移动端为保留文章滚动位置的全屏抽屉。 */
export function FeedManager({ desktop, open, feeds, disabled, onClose, onEdit, onSave }: {
  desktop: boolean;
  open: boolean;
  feeds: RssFeed[];
  disabled?: boolean;
  onClose: () => void;
  onEdit: (value: FeedEdit) => void;
  onSave: (write: RssWrite) => Promise<boolean>;
}) {
  const [togglingId, setTogglingId] = useState('');
  const [toggleError, setToggleError] = useState('');

  /** 在管理列表中一键切换订阅源启停状态。 */
  async function handleToggle(feed: RssFeed, enabled: boolean) {
    setTogglingId(feed.id);
    setToggleError('');
    try {
      await onSave({
        method: 'PATCH',
        path: `/feeds/${feed.id}`,
        body: { enabled },
      });
    } catch (failure) {
      setToggleError(failure instanceof Error ? failure.message : '切换启用状态失败，请重试');
    } finally {
      setTogglingId('');
    }
  }

  const content = (
    <>
      <div className={styles.managerToolbar}>
        <span className={styles.managerHint}>共 {feeds.length} 个订阅源</span>
        <Button
          type="primary"
          icon={<PlusOutlined aria-hidden="true" />}
          disabled={disabled}
          onClick={() => onEdit({ kind: 'add' })}
        >
          新增订阅
        </Button>
      </div>
      {toggleError && <Alert type="error" showIcon closable onClose={() => setToggleError('')} title={toggleError} className={styles.alert} />}
      {feeds.length === 0 ? <Empty description="暂无订阅" image={Empty.PRESENTED_IMAGE_SIMPLE} /> : (
        <ul className={styles.managerList}>
          {feeds.map(feed => (
            <li key={feed.id}>
              <div className={styles.managerDetails}>
                <div className={styles.managerTitleRow}>
                  <strong>{feed.name}</strong>
                  <Tag color={feed.enabled ? 'success' : undefined}>{feed.enabled ? '已启用' : '已停用'}</Tag>
                  <Tag color={feed.maxArticles !== 100 ? 'processing' : undefined}>保留 {feed.maxArticles} 篇</Tag>
                  {feed.hasError && <Tag color="error">异常</Tag>}
                </div>
                <span className={styles.managerUrl}>{maskFeedUrlForDisplay(feed.url)}</span>
                {feed.hasError && feed.lastError && (
                  <span className={styles.managerErrorText}>{feed.lastError}</span>
                )}
              </div>
              <div className={styles.managerItemActions}>
                <Switch
                  size="small"
                  checked={feed.enabled}
                  loading={togglingId === feed.id}
                  disabled={disabled && togglingId !== feed.id}
                  aria-label={`启用订阅：${feed.name}`}
                  onChange={checked => void handleToggle(feed, checked)}
                />
                <Button size="small" disabled={disabled} onClick={() => onEdit({ kind: 'edit', feed })}>
                  编辑
                </Button>
                <Button size="small" danger disabled={disabled} onClick={() => onEdit({ kind: 'remove', feed })}>
                  删除
                </Button>
              </div>
            </li>
          ))}
        </ul>
      )}
    </>
  );
  return desktop
    ? <Modal title="管理订阅" open={open} onCancel={onClose} footer={null} width={680}>{content}</Modal>
    : <Drawer title="管理订阅" open={open} placement="right" size="100%" onClose={onClose}>{content}</Drawer>;
}

const editTitle = { add: '新增订阅', edit: '编辑订阅', remove: '删除订阅' } as const;

/** 新增、编辑或删除单个自管订阅源，失败时保留用户输入与上下文错误提示。 */
export function FeedEditor({ edit, onClose, onSave }: EditProps) {
  const [form] = Form.useForm<EditValues>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const removing = edit.kind === 'remove';
  const adding = edit.kind === 'add';

  /** 提交当前操作，成功后退出弹窗并由外层回读本地最新订阅快照。 */
  async function submit(values: EditValues = { url: '', maxArticles: 100, enabled: true }) {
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
      okText={removing ? '删除' : adding ? '保存并拉取' : '保存'}
      cancelText="取消"
      confirmLoading={busy}
      okButtonProps={{ danger: removing }}
      cancelButtonProps={{ disabled: busy }}
      closable={!busy}
    >
      {error && <Alert type="error" showIcon title={error} className={styles.alert} />}
      {removing ? (
        <p className={styles.confirmation}>
          确定删除订阅「{edit.feed.name}」吗？删除后将一并清理该订阅本地缓存的 {edit.feed.articles.length} 篇文章。
        </p>
      ) : (
        <Form<EditValues>
          layout="vertical"
          form={form}
          initialValues={adding
            ? { url: '', name: '', maxArticles: 100, enabled: true }
            : {
              url: edit.feed.url,
              name: edit.feed.name,
              maxArticles: edit.feed.maxArticles ?? 100,
              enabled: edit.feed.enabled,
            }}
          onFinish={values => void submit(values)}
          disabled={busy}
        >
          <Form.Item
            name="url"
            label="订阅地址"
            rules={[
              { required: true, whitespace: true, message: '请输入订阅地址' },
              {
                validator: async (_, val: string | undefined) => {
                  const text = val?.trim() ?? '';
                  if (!text) return;
                  if (!/^https?:\/\//iu.test(text) || !URL.canParse(text)) {
                    throw new Error('请输入有效的 http:// 或 https:// 订阅地址');
                  }
                },
              },
            ]}
            extra={adding ? '保存时将即时请求一次该地址校验 RSS / Atom XML 格式并拉取首批文章。' : '修改地址时将即时拉取校验新 XML；仅修改名称、保留篇数或启用状态不会请求上游站点。'}
          >
            <Input inputMode="url" placeholder="https://" />
          </Form.Item>

          <Form.Item
            name="name"
            label={adding ? '订阅名称（选填，留空自动提取频道标题）' : '订阅名称'}
            rules={[
              ...(adding ? [] : [{ required: true, whitespace: true, message: '请输入订阅名称' }]),
              { validator: (_, val) => validateFeedName(_, val, !adding) },
            ]}
            extra="同时作为 qBittorrent 种子归属标签，不可包含英文逗号 ,；重命名后会自动同步至关联下载规则。"
          >
            <Input
              maxLength={128}
              placeholder={adding ? '留空自动提取 XML <title>' : '请输入唯一订阅名称'}
            />
          </Form.Item>

          <div className={styles.editorRow}>
            <Form.Item
              name="maxArticles"
              label="单源保留篇数"
              rules={[
                { required: true, message: '请填写单源保留篇数' },
                { type: 'number', min: 10, max: 1000, message: '保留篇数须为 10–1000 的整数' },
              ]}
              extra="范围 10–1000 篇（默认 100），超出后按发布时间滚动清理旧文章。"
            >
              <InputNumber min={10} max={1000} precision={0} className={styles.editorNumber} />
            </Form.Item>

            <Form.Item
              name="enabled"
              label="启用自动同步与扫描"
              valuePropName="checked"
              extra="停用后跳过定时同步、同步全部与下载规则扫描。"
            >
              <Switch checkedChildren="启用" unCheckedChildren="停用" />
            </Form.Item>
          </div>
        </Form>
      )}
    </Modal>
  );
}
