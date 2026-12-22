'use client';

import {
  CopyOutlined,
  DeleteOutlined,
  EditOutlined,
  HistoryOutlined,
  KeyOutlined,
  PauseCircleOutlined,
  PlayCircleOutlined,
  PlusOutlined,
  ReloadOutlined,
} from '@ant-design/icons';
import {
  Alert,
  Button,
  Drawer,
  Form,
  Input,
  InputNumber,
  Modal,
  Popconfirm,
  Radio,
  Select,
  Spin,
  Table,
  Tag,
  message,
} from 'antd';
import type { ColumnsType } from 'antd/es/table';
import { useCallback, useEffect, useState } from 'react';
import {
  bitrateOptions,
  copyTextToClipboard,
  failureText,
  formatBitrate,
  formatResolution,
  formatSubscriptionTime,
  isHttpAccess,
  resolutionOptions,
  resolveFullSubscriptionLink,
  subscriptionRequest,
} from './jellyfin-subscription-api';
import type {
  JellyfinSubscriptionResolution,
  JellyfinSubscriptionSettingsSummary,
  ManagedJellyfinUserItem,
  SubscriptionFeedbackItem,
  SubscriptionListItem,
  SubscriptionVersionItem,
} from './jellyfin-subscription-api';
import styles from './jellyfin-subscription.module.css';

type Props = {
  settings: JellyfinSubscriptionSettingsSummary | null;
  managedUsers: ManagedJellyfinUserItem[];
  onGoToUsersTab: () => void;
  onDataMutated: () => Promise<void>;
  refreshToken: number;
};

type SubscriptionFormValues = {
  label: string;
  userId: string;
  useProxy: boolean;
  resolution: JellyfinSubscriptionResolution;
  totalBitrateBps: number;
  refreshIntervalSeconds: number;
  minClientVersionCode: number;
  token?: string;
  note?: string;
};

type RotateTokenFormValues = {
  mode: 'random' | 'custom';
  token?: string;
};

/** 映射客户端设备反馈状态对应的 Tag 配色。 */
function feedbackStatusColor(status: SubscriptionFeedbackItem['status']): string {
  switch (status) {
    case 'applied':
      return 'success';
    case 'synced':
      return 'processing';
    case 'pending':
      return 'warning';
    case 'error':
      return 'error';
  }
}

/** 「订阅列表」页签：订阅 CRUD、复制链接、令牌轮换、版本历史回滚与设备反馈排查。 */
export function SubscriptionsTab({
  settings,
  managedUsers,
  onGoToUsersTab,
  onDataMutated,
  refreshToken,
}: Props) {
  const [messageApi, contextHolder] = message.useMessage();
  const [subscriptions, setSubscriptions] = useState<SubscriptionListItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');

  const [editorOpen, setEditorOpen] = useState(false);
  const [editingSub, setEditingSub] = useState<SubscriptionListItem | null>(null);
  const [savingSub, setSavingSub] = useState(false);
  const [editorForm] = Form.useForm<SubscriptionFormValues>();
  const formUseProxy = Form.useWatch('useProxy', editorForm);

  const [drawerSubId, setDrawerSubId] = useState<string | null>(null);
  const [drawerLoading, setDrawerLoading] = useState(false);
  const [versions, setVersions] = useState<SubscriptionVersionItem[]>([]);
  const [feedbacks, setFeedbacks] = useState<SubscriptionFeedbackItem[]>([]);
  const [revealedLink, setRevealedLink] = useState<string | null>(null);
  const [togglingState, setTogglingState] = useState(false);
  const [rollingBackRevision, setRollingBackRevision] = useState<number | null>(null);

  const [rotateOpen, setRotateOpen] = useState(false);
  const [rotatingToken, setRotatingToken] = useState(false);
  const [rotateForm] = Form.useForm<RotateTokenFormValues>();
  const rotateMode = Form.useWatch('mode', rotateForm);

  const [createdLinkModal, setCreatedLinkModal] = useState<{ label: string; link: string } | null>(null);

  const activeSub = subscriptions.find(item => item.id === drawerSubId) ?? null;
  const availableManagedUsers = managedUsers.filter(user => user.existsInJellyfin !== false);
  const hasGlobalProxy = Boolean(settings?.proxy);

  /** 拉取订阅列表。 */
  const loadSubscriptions = useCallback(async () => {
    setLoading(true);
    setError('');
    try {
      const list = await subscriptionRequest<SubscriptionListItem[]>('subscriptions');
      if (list) setSubscriptions(list);
    } catch (err) {
      setError(failureText(err));
    } finally {
      setLoading(false);
    }
  }, []);

  /** 拉取右侧抽屉所需的历史版本与设备反馈。 */
  const loadDrawerDetails = useCallback(async (id: string) => {
    setDrawerLoading(true);
    try {
      const [verList, fbList] = await Promise.all([
        subscriptionRequest<SubscriptionVersionItem[]>(`subscriptions/${id}/versions`),
        subscriptionRequest<SubscriptionFeedbackItem[]>(`subscriptions/${id}/feedback`),
      ]);
      setVersions(verList ?? []);
      setFeedbacks(fbList ?? []);
    } catch (err) {
      messageApi.error(failureText(err));
    } finally {
      setDrawerLoading(false);
    }
  }, [messageApi]);

  useEffect(() => {
    const controller = new AbortController();
    async function fetchList() {
      try {
        const list = await subscriptionRequest<SubscriptionListItem[]>('subscriptions', { signal: controller.signal });
        if (!controller.signal.aborted && list) {
          setSubscriptions(list);
          setError('');
        }
      } catch (err) {
        if (!controller.signal.aborted) setError(failureText(err));
      } finally {
        if (!controller.signal.aborted) setLoading(false);
      }
    }
    void fetchList();
    return () => controller.abort();
  }, [refreshToken]);

  useEffect(() => {
    if (!drawerSubId) return;
    const controller = new AbortController();
    async function fetchDrawer(id: string) {
      try {
        const [verList, fbList] = await Promise.all([
          subscriptionRequest<SubscriptionVersionItem[]>(`subscriptions/${id}/versions`, { signal: controller.signal }),
          subscriptionRequest<SubscriptionFeedbackItem[]>(`subscriptions/${id}/feedback`, { signal: controller.signal }),
        ]);
        if (!controller.signal.aborted) {
          setVersions(verList ?? []);
          setFeedbacks(fbList ?? []);
        }
      } catch (err) {
        if (!controller.signal.aborted) messageApi.error(failureText(err));
      } finally {
        if (!controller.signal.aborted) setDrawerLoading(false);
      }
    }
    void fetchDrawer(drawerSubId);
    return () => controller.abort();
  }, [drawerSubId, messageApi]);

  /** 打开指定订阅的详情抽屉并清空上次展开的临时链接。 */
  function openDrawer(id: string) {
    setRevealedLink(null);
    setDrawerLoading(true);
    setDrawerSubId(id);
  }

  /** 复制完整订阅链接到剪贴板，并在 HTTP 环境下给出公网提示。 */
  async function copyFullLink(relativeLink: string, showInDrawer = false) {
    const fullUrl = resolveFullSubscriptionLink(relativeLink);
    if (showInDrawer) setRevealedLink(fullUrl);
    const copied = await copyTextToClipboard(fullUrl);
    if (copied) {
      messageApi.success(
        isHttpAccess()
          ? '订阅链接已复制（当前为 HTTP 地址，建议仅限局域网使用，公网请改用 HTTPS）'
          : '订阅链接已复制到剪贴板',
      );
    } else {
      messageApi.info('浏览器未允许自动复制，请手动复制下方链接');
    }
  }

  /** 按需请求后端获取该订阅链接并复制。 */
  async function handleCopySubscriptionLink(sub: SubscriptionListItem, showInDrawer = false) {
    try {
      const data = await subscriptionRequest<{ link: string }>(`subscriptions/${sub.id}/link`, { method: 'POST' });
      if (!data) return;
      await copyFullLink(data.link, showInDrawer);
    } catch (err) {
      messageApi.error(failureText(err));
    }
  }

  /** 打开新建订阅弹窗。 */
  function openCreateModal() {
    setEditingSub(null);
    editorForm.setFieldsValue({
      label: '',
      userId: availableManagedUsers[0]?.id,
      useProxy: hasGlobalProxy,
      resolution: '1080p',
      totalBitrateBps: 4_000_000,
      refreshIntervalSeconds: 900,
      minClientVersionCode: 72,
      token: '',
      note: '',
    });
    setEditorOpen(true);
  }

  /** 打开编辑订阅弹窗。 */
  function openEditModal(sub: SubscriptionListItem) {
    setEditingSub(sub);
    editorForm.setFieldsValue({
      label: sub.label,
      userId: sub.userId,
      useProxy: sub.useProxy,
      resolution: sub.resolution,
      totalBitrateBps: sub.totalBitrateBps,
      refreshIntervalSeconds: sub.refreshIntervalSeconds,
      minClientVersionCode: sub.minClientVersionCode,
      token: '',
      note: '',
    });
    setEditorOpen(true);
  }

  /** 保存新建或编辑后的订阅（保存即自动发布新版本）。 */
  async function handleSaveSubscription(values: SubscriptionFormValues) {
    setSavingSub(true);
    try {
      if (editingSub) {
        const result = await subscriptionRequest<{ subscription: SubscriptionListItem; published: boolean }>(
          `subscriptions/${editingSub.id}`,
          {
            method: 'PUT',
            body: {
              label: values.label.trim(),
              userId: values.userId,
              useProxy: values.useProxy,
              resolution: values.resolution,
              totalBitrateBps: values.totalBitrateBps,
              refreshIntervalSeconds: values.refreshIntervalSeconds,
              minClientVersionCode: values.minClientVersionCode,
              note: values.note?.trim() || undefined,
            },
          },
        );
        setEditorOpen(false);
        messageApi.success(
          result?.published
            ? `订阅已保存并自动发布为 v${result.subscription.currentRevision}`
            : '订阅名称已更新（配置快照无变化，未递增版本）',
        );
        await Promise.all([loadSubscriptions(), onDataMutated()]);
        if (drawerSubId === editingSub.id) await loadDrawerDetails(editingSub.id);
      } else {
        const result = await subscriptionRequest<{ subscription: SubscriptionListItem; link: string }>(
          'subscriptions',
          {
            method: 'POST',
            body: {
              label: values.label.trim(),
              userId: values.userId,
              useProxy: values.useProxy,
              resolution: values.resolution,
              totalBitrateBps: values.totalBitrateBps,
              refreshIntervalSeconds: values.refreshIntervalSeconds,
              minClientVersionCode: values.minClientVersionCode,
              token: values.token?.trim() || undefined,
            },
          },
        );
        setEditorOpen(false);
        await Promise.all([loadSubscriptions(), onDataMutated()]);
        if (result) {
          setCreatedLinkModal({
            label: result.subscription.label,
            link: resolveFullSubscriptionLink(result.link),
          });
        }
      }
    } catch (err) {
      messageApi.error(failureText(err));
    } finally {
      setSavingSub(false);
    }
  }

  /** 切换订阅启停状态。 */
  async function handleToggleState(sub: SubscriptionListItem) {
    setTogglingState(true);
    try {
      await subscriptionRequest(`subscriptions/${sub.id}/state`, {
        method: 'PATCH',
        body: { enabled: !sub.enabled },
      });
      messageApi.success(sub.enabled ? '订阅已停用，客户端下次拉取将收到停用状态' : '订阅已重新启用');
      await Promise.all([loadSubscriptions(), onDataMutated()]);
    } catch (err) {
      messageApi.error(failureText(err));
    } finally {
      setTogglingState(false);
    }
  }

  /** 删除订阅及其版本历史与反馈。 */
  async function handleDeleteSubscription(sub: SubscriptionListItem) {
    try {
      await subscriptionRequest(`subscriptions/${sub.id}`, { method: 'DELETE' });
      setDrawerSubId(null);
      messageApi.success(`已删除订阅「${sub.label}」`);
      await Promise.all([loadSubscriptions(), onDataMutated()]);
    } catch (err) {
      messageApi.error(failureText(err));
    }
  }

  /** 打开重置/自定义令牌弹窗。 */
  function openRotateTokenModal() {
    rotateForm.setFieldsValue({ mode: 'random', token: '' });
    setRotateOpen(true);
  }

  /** 提交随机轮换或自定义令牌。 */
  async function handleRotateToken(values: RotateTokenFormValues) {
    if (!activeSub) return;
    setRotatingToken(true);
    try {
      const result = await subscriptionRequest<{ id: string; link: string }>(
        `subscriptions/${activeSub.id}/token`,
        {
          method: 'POST',
          body: { token: values.mode === 'custom' ? (values.token ?? '').trim() : '' },
        },
      );
      setRotateOpen(false);
      if (result) {
        await copyFullLink(result.link, true);
      }
    } catch (err) {
      messageApi.error(failureText(err));
    } finally {
      setRotatingToken(false);
    }
  }

  /** 将历史版本回滚并发布为 currentRevision + 1。 */
  async function handleRollback(targetRevision: number) {
    if (!activeSub) return;
    setRollingBackRevision(targetRevision);
    try {
      const result = await subscriptionRequest<{ subscription: SubscriptionListItem; revision: number }>(
        `subscriptions/${activeSub.id}/rollback`,
        {
          method: 'POST',
          body: { targetRevision, expectedRevision: activeSub.currentRevision },
        },
      );
      messageApi.success(`已回滚至 v${targetRevision} 并发布为新版本 v${result?.revision ?? activeSub.currentRevision + 1}`);
      await Promise.all([loadSubscriptions(), loadDrawerDetails(activeSub.id), onDataMutated()]);
    } catch (err) {
      messageApi.error(failureText(err));
    } finally {
      setRollingBackRevision(null);
    }
  }

  const columns: ColumnsType<SubscriptionListItem> = [
    {
      title: '使用者 / 账号',
      key: 'label',
      render: (_, record) => (
        <div className={styles.primaryCell}>
          <span className={styles.primaryTitle}>{record.label}</span>
          <span className={styles.primarySub}>
            Jellyfin: {record.jellyfinUsername ?? '未知账号'}
            {record.userNote ? ` · ${record.userNote}` : ''}
          </span>
        </div>
      ),
    },
    {
      title: '连接与画质',
      key: 'connection',
      render: (_, record) => (
        <div className={styles.inlineTags}>
          <Tag color={record.useProxy ? 'cyan' : 'default'} variant="filled">
            {record.useProxy ? '全局代理' : '直连'}
          </Tag>
          <span>{formatResolution(record.resolution)} · {formatBitrate(record.totalBitrateBps)}</span>
        </div>
      ),
    },
    {
      title: '版本',
      dataIndex: 'currentRevision',
      key: 'currentRevision',
      width: 78,
      render: (revision: number) => <span>v{revision}</span>,
    },
    {
      title: '状态',
      dataIndex: 'enabled',
      key: 'enabled',
      width: 90,
      render: (enabled: boolean) => (
        <Tag color={enabled ? 'success' : 'error'} variant="filled">{enabled ? '启用' : '已停用'}</Tag>
      ),
    },
    {
      title: '最近反馈',
      key: 'latestFeedback',
      render: (_, record) => {
        const fb = record.latestFeedback;
        if (!fb) return <span className={styles.mutedHint}>暂无反馈</span>;
        return (
          <div className={styles.primaryCell}>
            <div className={styles.inlineTags}>
              <span>{fb.platform} · v{fb.versionCode} · 配置 v{fb.revision}</span>
              <Tag color={feedbackStatusColor(fb.status)} variant="filled">{fb.status}</Tag>
            </div>
            <span className={styles.timeText}>{formatSubscriptionTime(fb.seenAt)}</span>
          </div>
        );
      },
    },
    {
      title: '操作',
      key: 'actions',
      align: 'right',
      render: (_, record) => (
        <div className={styles.rowActions}>
          <Button type="link" size="small" onClick={() => openDrawer(record.id)}>详情</Button>
          <Button
            type="link"
            size="small"
            icon={<CopyOutlined aria-hidden="true" />}
            onClick={() => void handleCopySubscriptionLink(record)}
          >
            复制链接
          </Button>
        </div>
      ),
    },
  ];

  return (
    <div className={`${styles.panel} surface`}>
      {contextHolder}
      <div className={styles.toolbar}>
        <span className={styles.toolbarMeta}>个人订阅（{subscriptions.length}）</span>
        <div className={styles.toolbarActions}>
          <Button icon={<ReloadOutlined aria-hidden="true" />} onClick={() => void loadSubscriptions()} loading={loading}>
            刷新
          </Button>
          <Button
            type="primary"
            icon={<PlusOutlined aria-hidden="true" />}
            disabled={!availableManagedUsers.length || !settings?.effectiveBaseUrl}
            onClick={openCreateModal}
          >
            新建订阅
          </Button>
        </div>
      </div>

      {!availableManagedUsers.length && (
        <Alert
          className={styles.alert}
          type="info"
          showIcon
          title="尚无可用的托管用户"
          description="新建订阅前，请先在「用户与媒体库」页签新建或纳管至少一个 Jellyfin 普通用户。"
          action={<Button size="small" onClick={onGoToUsersTab}>前往用户与媒体库</Button>}
        />
      )}

      {error && <Alert className={styles.alert} type="error" title={error} showIcon />}

      <Table
        rowKey="id"
        columns={columns}
        dataSource={subscriptions}
        loading={loading}
        pagination={false}
        scroll={{ x: 'max-content' }}
        locale={{ emptyText: '暂无个人订阅，点击右上角「新建订阅」即可生成客户端订阅链接' }}
      />

      {/* 新建 / 编辑订阅弹窗 */}
      <Modal
        title={editingSub ? `编辑订阅 · ${editingSub.label}` : '新建订阅'}
        open={editorOpen}
        onCancel={() => setEditorOpen(false)}
        onOk={() => editorForm.submit()}
        confirmLoading={savingSub}
        okText={editingSub ? '保存并自动发布' : '创建并发布 v1'}
        cancelText="取消"
        destroyOnHidden
      >
        <Form form={editorForm} layout="vertical" onFinish={values => void handleSaveSubscription(values)}>
          <Form.Item
            label="订阅名称"
            name="label"
            rules={[{ required: true, whitespace: true, message: '请填写订阅名称（如使用者或设备名称）' }]}
          >
            <Input maxLength={120} placeholder="例如 妈妈手机、客厅平板" />
          </Form.Item>

          <Form.Item
            label="绑定托管用户"
            name="userId"
            rules={[{ required: true, message: '请选择托管用户' }]}
            extra="仅展示「用户与媒体库」中已纳管的普通用户，无需重复输入密码。"
          >
            <Select
              placeholder="请选择托管用户"
              options={managedUsers.map(user => ({
                value: user.id,
                disabled: user.existsInJellyfin === false && user.id !== editingSub?.userId,
                label:
                  user.username
                  + (user.note ? `（${user.note}）` : '')
                  + (user.existsInJellyfin === false ? ' [Jellyfin 中不存在]' : ''),
              }))}
            />
          </Form.Item>

          <Form.Item
            label="连接方式"
            name="useProxy"
            extra={
              !hasGlobalProxy
                ? '尚未在「连接与代理」中配置全局代理，当前仅可选择直连模式。'
                : formUseProxy
                  ? `使用全局代理：${settings?.proxy?.host}:${settings?.proxy?.port}`
                  : '直连模式（connection.proxy = null），最低客户端构建号自动不低于 72。'
            }
          >
            <Radio.Group>
              <Radio value={false}>直连模式</Radio>
              <Radio value={true} disabled={!hasGlobalProxy}>使用全局代理</Radio>
            </Radio.Group>
          </Form.Item>

          <div className={styles.settingPairs}>
            <Form.Item label="分辨率上限" name="resolution" rules={[{ required: true }]}>
              <Select options={[...resolutionOptions]} />
            </Form.Item>
            <Form.Item label="总码率上限" name="totalBitrateBps" rules={[{ required: true }]}>
              <Select options={[...bitrateOptions]} />
            </Form.Item>
            <Form.Item
              label="检查间隔（秒）"
              name="refreshIntervalSeconds"
              rules={[{ required: true, message: '请填写 300–86400 之间的整数' }]}
            >
              <InputNumber className={styles.fullWidth} min={300} max={86400} precision={0} />
            </Form.Item>
            <Form.Item
              label="最低客户端构建号"
              name="minClientVersionCode"
              rules={[{ required: true, message: '请填写正整数构建号' }]}
            >
              <InputNumber className={styles.fullWidth} min={formUseProxy ? 1 : 72} max={999999} precision={0} />
            </Form.Item>
          </div>

          {!editingSub ? (
            <Form.Item
              label="自定义订阅令牌（可选）"
              name="token"
              extra="留空自动生成 43 位高熵随机令牌；手动指定需为 16–128 位 URL 安全字符（字母、数字及 . _ ~ -）。"
            >
              <Input maxLength={128} placeholder="留空自动生成" />
            </Form.Item>
          ) : (
            <Form.Item
              label="本次变更备注（可选）"
              name="note"
              extra="仅当配置快照有实质变更时递增版本并记录此备注；仅修改订阅名称不递增版本。"
            >
              <Input maxLength={255} placeholder="例如 调整为 4K 直连" />
            </Form.Item>
          )}
        </Form>
      </Modal>

      {/* 创建成功后的订阅链接弹窗 */}
      <Modal
        title={createdLinkModal ? `订阅已创建 · ${createdLinkModal.label}` : '订阅已创建'}
        open={Boolean(createdLinkModal)}
        onCancel={() => setCreatedLinkModal(null)}
        footer={[
          <Button key="close" onClick={() => setCreatedLinkModal(null)}>关闭</Button>,
          <Button
            key="copy"
            type="primary"
            icon={<CopyOutlined aria-hidden="true" />}
            onClick={() => {
              if (createdLinkModal) void copyFullLink(createdLinkModal.link);
            }}
          >
            复制订阅链接
          </Button>,
        ]}
      >
        {createdLinkModal && (
          <div className={styles.drawerBody}>
            <div className={styles.linkBox}>
              <span className={styles.drawerCardTitle}>客户端订阅链接（请勿公开转发）</span>
              <p className={styles.linkText}>{createdLinkModal.link}</p>
            </div>
            {isHttpAccess() && (
              <Alert
                type="warning"
                showIcon
                title="当前正通过 HTTP 访问，复制的链接仅适合局域网直连；公网使用建议通过 HTTPS 反代访问。"
              />
            )}
          </div>
        )}
      </Modal>

      {/* 右侧订阅详情抽屉 */}
      <Drawer
        title={
          activeSub ? (
            <div className={styles.inlineTags}>
              <span>{activeSub.label}</span>
              <Tag color="processing" variant="filled">v{activeSub.currentRevision}</Tag>
              <Tag color={activeSub.enabled ? 'success' : 'error'} variant="filled">
                {activeSub.enabled ? '启用' : '已停用'}
              </Tag>
            </div>
          ) : '订阅详情'
        }
        placement="right"
        size={520}
        open={Boolean(activeSub)}
        onClose={() => setDrawerSubId(null)}
      >
        {activeSub && (
          <div className={styles.drawerBody}>
            <div className={styles.drawerActions}>
              <Button
                type="primary"
                icon={<CopyOutlined aria-hidden="true" />}
                onClick={() => void handleCopySubscriptionLink(activeSub, true)}
              >
                复制链接
              </Button>
              <Button icon={<EditOutlined aria-hidden="true" />} onClick={() => openEditModal(activeSub)}>
                编辑
              </Button>
              <Button icon={<KeyOutlined aria-hidden="true" />} onClick={openRotateTokenModal}>
                重置令牌
              </Button>
              <Button
                icon={
                  activeSub.enabled
                    ? <PauseCircleOutlined aria-hidden="true" />
                    : <PlayCircleOutlined aria-hidden="true" />
                }
                loading={togglingState}
                onClick={() => void handleToggleState(activeSub)}
              >
                {activeSub.enabled ? '停用' : '启用'}
              </Button>
              <Popconfirm
                title={`确认删除订阅「${activeSub.label}」？`}
                description="将同时删除该订阅的历史版本与设备反馈，但不会删除托管用户和 Jellyfin 账号。"
                okText="确认删除"
                cancelText="取消"
                okButtonProps={{ danger: true }}
                onConfirm={() => void handleDeleteSubscription(activeSub)}
              >
                <Button danger icon={<DeleteOutlined aria-hidden="true" />}>删除</Button>
              </Popconfirm>
            </div>

            {revealedLink && (
              <div className={styles.linkBox}>
                <div className={styles.drawerListHead}>
                  <span className={styles.drawerCardTitle}>订阅链接（支持反代至任意路径）</span>
                  <Button size="small" onClick={() => void copyFullLink(revealedLink)}>再次复制</Button>
                </div>
                <p className={styles.linkText}>{revealedLink}</p>
                {isHttpAccess() && (
                  <span className={styles.mutedHint}>
                    提示：当前通过 HTTP 访问，公网场景建议改为 HTTPS 地址后导入客户端。
                  </span>
                )}
              </div>
            )}

            <div className={styles.drawerCard}>
              <span className={styles.drawerCardTitle}>当前生效配置（密码已隐藏）</span>
              <span className={styles.primarySub}>
                Jellyfin 账号：{activeSub.jellyfinUsername ?? '未知'} ·
                {' '}{activeSub.useProxy ? '全局代理' : '直连模式'} ·
                {' '}{formatResolution(activeSub.resolution)} / {formatBitrate(activeSub.totalBitrateBps)}
              </span>
              <span className={styles.primarySub}>
                检查间隔：{activeSub.refreshIntervalSeconds} 秒 · 最低客户端构建号：{activeSub.minClientVersionCode}
              </span>
              <span className={styles.timeText}>
                最近更新：{formatSubscriptionTime(activeSub.updatedAt)}
              </span>
            </div>

            <div className={styles.drawerCard}>
              <div className={styles.drawerListHead}>
                <span className={styles.drawerCardTitle}>
                  <HistoryOutlined aria-hidden="true" /> 版本历史（{versions.length}）
                </span>
                <Button size="small" onClick={() => void loadDrawerDetails(activeSub.id)} loading={drawerLoading}>
                  刷新
                </Button>
              </div>
              {drawerLoading ? (
                <Spin />
              ) : versions.length ? (
                <div className={styles.drawerList}>
                  {versions.map(ver => {
                    const isCurrent = ver.revision === activeSub.currentRevision;
                    return (
                      <div key={ver.id} className={styles.drawerListItem}>
                        <div className={styles.drawerListHead}>
                          <div className={styles.inlineTags}>
                            <strong>v{ver.revision}</strong>
                            {isCurrent && <Tag color="cyan" variant="filled">当前</Tag>}
                            <span>{ver.note || '配置变更'}</span>
                          </div>
                          {!isCurrent && (
                            <Popconfirm
                              title={`回滚至 v${ver.revision}？`}
                              description={`将以 v${ver.revision} 的快照发布为新版本 v${activeSub.currentRevision + 1}，保证客户端版本号严格递增。`}
                              okText="确认回滚"
                              cancelText="取消"
                              onConfirm={() => void handleRollback(ver.revision)}
                            >
                              <Button
                                size="small"
                                loading={rollingBackRevision === ver.revision}
                              >
                                回滚
                              </Button>
                            </Popconfirm>
                          )}
                        </div>
                        <span className={styles.primarySub}>
                          {ver.summary.useProxy ? `全局代理 (${ver.summary.proxyHost}:${ver.summary.proxyPort})` : '直连'} ·
                          {' '}{ver.summary.jellyfinUsername} ·
                          {' '}{formatResolution(ver.summary.resolution)} / {formatBitrate(ver.summary.totalBitrateBps)}
                        </span>
                        <span className={styles.timeText}>{formatSubscriptionTime(ver.createdAt)}</span>
                      </div>
                    );
                  })}
                </div>
              ) : (
                <span className={styles.mutedHint}>暂无历史版本</span>
              )}
            </div>

            <div className={styles.drawerCard}>
              <span className={styles.drawerCardTitle}>最近设备反馈（最多保留 50 条）</span>
              {drawerLoading ? (
                <Spin />
              ) : feedbacks.length ? (
                <div className={styles.drawerList}>
                  {feedbacks.map(fb => (
                    <div key={fb.id} className={styles.drawerListItem}>
                      <div className={styles.drawerListHead}>
                        <div className={styles.inlineTags}>
                          <strong>{fb.platform}</strong>
                          <span>客户端 v{fb.versionCode} · 配置 v{fb.revision}</span>
                          <Tag color={feedbackStatusColor(fb.status)} variant="filled">{fb.status}</Tag>
                          {fb.errorCode && <Tag color="error" variant="filled">{fb.errorCode}</Tag>}
                        </div>
                        <span className={styles.timeText}>{formatSubscriptionTime(fb.seenAt)}</span>
                      </div>
                      <span className={styles.mutedHint}>设备：{fb.deviceId}</span>
                    </div>
                  ))}
                </div>
              ) : (
                <span className={styles.mutedHint}>尚无客户端设备上报反馈</span>
              )}
            </div>
          </div>
        )}
      </Drawer>

      {/* 重置 / 自定义令牌弹窗 */}
      <Modal
        title={activeSub ? `重置订阅令牌 · ${activeSub.label}` : '重置订阅令牌'}
        open={rotateOpen}
        onCancel={() => setRotateOpen(false)}
        onOk={() => rotateForm.submit()}
        confirmLoading={rotatingToken}
        okText="确认更新令牌"
        cancelText="取消"
        destroyOnHidden
      >
        <Form form={rotateForm} layout="vertical" onFinish={values => void handleRotateToken(values)}>
          <Alert
            className={styles.alert}
            type="warning"
            showIcon
            title="更新令牌后，旧订阅链接将立即失效（客户端返回 1401），版本号保持不变。"
          />
          <Form.Item label="令牌生成方式" name="mode">
            <Radio.Group>
              <Radio value="random">自动生成 43 位随机令牌</Radio>
              <Radio value="custom">手动指定自定义令牌</Radio>
            </Radio.Group>
          </Form.Item>
          {rotateMode === 'custom' && (
            <Form.Item
              label="自定义令牌"
              name="token"
              rules={[
                { required: true, whitespace: true, message: '请输入 16–128 位 URL 安全字符' },
                {
                  pattern: /^[A-Za-z0-9._~-]{16,128}$/,
                  message: '仅允许 16–128 位字母、数字及 . _ ~ - 字符',
                },
              ]}
            >
              <Input maxLength={128} placeholder="16–128 位 URL 安全字符" />
            </Form.Item>
          )}
        </Form>
      </Modal>
    </div>
  );
}
