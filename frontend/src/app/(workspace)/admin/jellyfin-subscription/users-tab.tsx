'use client';

import {
  FolderOpenOutlined,
  KeyOutlined,
  PlusOutlined,
  ReloadOutlined,
  UserAddOutlined,
} from '@ant-design/icons';
import {
  Alert,
  Button,
  Checkbox,
  Form,
  Input,
  Modal,
  Popconfirm,
  Select,
  Switch,
  Table,
  Tag,
  Tooltip,
  message,
} from 'antd';
import type { ColumnsType } from 'antd/es/table';
import Link from 'next/link';
import { useState } from 'react';
import { failureText, subscriptionRequest } from './jellyfin-subscription-api';
import type {
  JellyfinLibrarySummary,
  ManagedJellyfinUserItem,
  UnmanagedJellyfinUserItem,
} from './jellyfin-subscription-api';
import styles from './jellyfin-subscription.module.css';

type Props = {
  jellyfinAvailable: boolean;
  libraries: JellyfinLibrarySummary[];
  users: ManagedJellyfinUserItem[];
  loading: boolean;
  onRefresh: () => Promise<void>;
  onUsersChanged: () => Promise<void>;
};

type CreateUserFormValues = {
  username: string;
  password: string;
  note?: string;
  enableAllFolders: boolean;
  enabledFolders?: string[];
};

type AdoptUserFormValues = {
  jellyfinUserId: string;
  password: string;
  resetPassword: boolean;
  note?: string;
};

type LibrariesFormValues = {
  enableAllFolders: boolean;
  enabledFolders?: string[];
};

type ResetPasswordFormValues = {
  password: string;
};

/** 「用户与媒体库」页签：管理本地托管 Jellyfin 普通用户及其可访问媒体库权限。 */
export function UsersTab({ jellyfinAvailable, libraries, users, loading, onRefresh, onUsersChanged }: Props) {
  const [messageApi, contextHolder] = message.useMessage();
  const [error, setError] = useState('');

  const [createOpen, setCreateOpen] = useState(false);
  const [creating, setCreating] = useState(false);
  const [createForm] = Form.useForm<CreateUserFormValues>();
  const createAllFolders = Form.useWatch('enableAllFolders', createForm);

  const [adoptOpen, setAdoptOpen] = useState(false);
  const [adopting, setAdopting] = useState(false);
  const [unmanagedLoading, setUnmanagedLoading] = useState(false);
  const [unmanagedUsers, setUnmanagedUsers] = useState<UnmanagedJellyfinUserItem[]>([]);
  const [adoptForm] = Form.useForm<AdoptUserFormValues>();
  const adoptResetPassword = Form.useWatch('resetPassword', adoptForm);

  const [libraryTarget, setLibraryTarget] = useState<ManagedJellyfinUserItem | null>(null);
  const [savingLibraries, setSavingLibraries] = useState(false);
  const [librariesForm] = Form.useForm<LibrariesFormValues>();
  const editAllFolders = Form.useWatch('enableAllFolders', librariesForm);

  const [passwordTarget, setPasswordTarget] = useState<ManagedJellyfinUserItem | null>(null);
  const [resettingPassword, setResettingPassword] = useState(false);
  const [passwordForm] = Form.useForm<ResetPasswordFormValues>();

  const libraryNameMap = new Map(libraries.map(item => [item.id, item.name]));

  /** 打开「新建用户」弹窗。 */
  function openCreateModal() {
    setError('');
    createForm.setFieldsValue({
      username: '',
      password: '',
      note: '',
      enableAllFolders: true,
      enabledFolders: [],
    });
    setCreateOpen(true);
  }

  /** 提交新建 Jellyfin 普通用户并纳管入库。 */
  async function handleCreate(values: CreateUserFormValues) {
    setCreating(true);
    try {
      await subscriptionRequest('users', {
        method: 'POST',
        body: {
          username: values.username.trim(),
          password: values.password,
          note: values.note?.trim() || null,
          enableAllFolders: values.enableAllFolders,
          enabledFolders: values.enableAllFolders ? [] : (values.enabledFolders ?? []),
        },
      });
      setCreateOpen(false);
      messageApi.success(`已创建并纳管用户 ${values.username.trim()}`);
      await onUsersChanged();
    } catch (err) {
      messageApi.error(failureText(err));
    } finally {
      setCreating(false);
    }
  }

  /** 打开「纳管已有用户」弹窗并实时加载未纳管的 Jellyfin 普通用户。 */
  async function openAdoptModal() {
    setError('');
    adoptForm.setFieldsValue({
      jellyfinUserId: undefined,
      password: '',
      resetPassword: false,
      note: '',
    });
    setAdoptOpen(true);
    setUnmanagedLoading(true);
    try {
      const list = await subscriptionRequest<UnmanagedJellyfinUserItem[]>('jellyfin/unmanaged-users');
      setUnmanagedUsers(list ?? []);
    } catch (err) {
      setUnmanagedUsers([]);
      messageApi.error(failureText(err));
    } finally {
      setUnmanagedLoading(false);
    }
  }

  /** 提交纳管已有 Jellyfin 普通用户。 */
  async function handleAdopt(values: AdoptUserFormValues) {
    setAdopting(true);
    try {
      await subscriptionRequest('users/adopt', {
        method: 'POST',
        body: {
          jellyfinUserId: values.jellyfinUserId,
          password: values.password,
          resetPassword: Boolean(values.resetPassword),
          note: values.note?.trim() || null,
        },
      });
      setAdoptOpen(false);
      messageApi.success('已成功纳管该 Jellyfin 用户');
      await onUsersChanged();
    } catch (err) {
      messageApi.error(failureText(err));
    } finally {
      setAdopting(false);
    }
  }

  /** 打开「配置媒体库」弹窗，加载当前实时权限。 */
  function openLibrariesModal(user: ManagedJellyfinUserItem) {
    setLibraryTarget(user);
    librariesForm.setFieldsValue({
      enableAllFolders: Boolean(user.enableAllFolders),
      enabledFolders: user.enabledFolders ?? [],
    });
  }

  /** 提交媒体库访问权限更新（仅更新 EnableAllFolders 与 EnabledFolders）。 */
  async function handleSaveLibraries(values: LibrariesFormValues) {
    if (!libraryTarget) return;
    setSavingLibraries(true);
    try {
      await subscriptionRequest(`users/${libraryTarget.id}/libraries`, {
        method: 'PUT',
        body: {
          enableAllFolders: values.enableAllFolders,
          enabledFolders: values.enableAllFolders ? [] : (values.enabledFolders ?? []),
        },
      });
      setLibraryTarget(null);
      messageApi.success(`已更新 ${libraryTarget.username} 的可访问媒体库权限`);
      await onUsersChanged();
    } catch (err) {
      messageApi.error(failureText(err));
    } finally {
      setSavingLibraries(false);
    }
  }

  /** 打开「重置密码」弹窗。 */
  function openPasswordModal(user: ManagedJellyfinUserItem) {
    setPasswordTarget(user);
    passwordForm.setFieldsValue({ password: '' });
  }

  /** 提交密码重置并自动同步关联的启用订阅。 */
  async function handleResetPassword(values: ResetPasswordFormValues) {
    if (!passwordTarget) return;
    setResettingPassword(true);
    try {
      const result = await subscriptionRequest<{ id: string; syncedSubscriptions: number }>(
        `users/${passwordTarget.id}/password`,
        {
          method: 'POST',
          body: { password: values.password },
        },
      );
      setPasswordTarget(null);
      const synced = result?.syncedSubscriptions ?? 0;
      messageApi.success(
        synced > 0
          ? `密码已重置，并自动同步发布 ${synced} 条关联的启用订阅`
          : `已重置 ${passwordTarget.username} 的密码`,
      );
      await onUsersChanged();
    } catch (err) {
      messageApi.error(failureText(err));
    } finally {
      setResettingPassword(false);
    }
  }

  /** 移除本地托管用户记录（不删除 Jellyfin 侧账号）。 */
  async function handleDeleteUser(user: ManagedJellyfinUserItem) {
    setError('');
    try {
      await subscriptionRequest(`users/${user.id}`, { method: 'DELETE' });
      messageApi.success(`已从托管列表移除 ${user.username}（Jellyfin 账号已保留）`);
      await onUsersChanged();
    } catch (err) {
      setError(failureText(err));
    }
  }

  /** 渲染媒体库权限摘要。 */
  function renderLibrariesSummary(user: ManagedJellyfinUserItem) {
    if (!jellyfinAvailable) return <span className={styles.mutedHint}>Jellyfin 暂不可达</span>;
    if (user.existsInJellyfin === false) return <Tag color="error" variant="filled">Jellyfin 中不存在</Tag>;
    if (user.enableAllFolders) return <Tag color="cyan" variant="filled">全部媒体库</Tag>;
    if (!user.enabledFolders.length) return <Tag color="warning" variant="filled">未授权任何媒体库</Tag>;
    const names = user.enabledFolders.map(id => libraryNameMap.get(id) ?? id.slice(0, 8));
    const preview = names.slice(0, 3).join('、') + (names.length > 3 ? ` 等 ${names.length} 个` : '');
    return (
      <span className={styles.primarySub}>
        {preview}（已选 {user.enabledFolders.length}/{libraries.length || user.enabledFolders.length}）
      </span>
    );
  }

  const columns: ColumnsType<ManagedJellyfinUserItem> = [
    {
      title: '托管用户',
      key: 'username',
      render: (_, record) => (
        <div className={styles.primaryCell}>
          <div className={styles.inlineTags}>
            <span className={styles.primaryTitle}>{record.username}</span>
            {record.existsInJellyfin === false && <Tag color="error" variant="filled">Jellyfin 中不存在</Tag>}
            {record.isDisabled === true && <Tag color="warning" variant="filled">已禁用</Tag>}
          </div>
          {record.note && <span className={styles.primarySub}>{record.note}</span>}
        </div>
      ),
    },
    {
      title: '可访问媒体库',
      key: 'libraries',
      render: (_, record) => renderLibrariesSummary(record),
    },
    {
      title: '关联订阅',
      dataIndex: 'linkedSubscriptionCount',
      key: 'linkedSubscriptionCount',
      width: 110,
      render: (count: number) => (
        <Tag color={count > 0 ? 'processing' : 'default'} variant="filled">{count} 条订阅</Tag>
      ),
    },
    {
      title: '操作',
      key: 'actions',
      align: 'right',
      render: (_, record) => {
        const remoteMissing = !jellyfinAvailable || record.existsInJellyfin === false;
        return (
          <div className={styles.rowActions}>
            <Button
              type="link"
              size="small"
              icon={<FolderOpenOutlined aria-hidden="true" />}
              disabled={remoteMissing}
              onClick={() => openLibrariesModal(record)}
            >
              配置媒体库
            </Button>
            <Button
              type="link"
              size="small"
              icon={<KeyOutlined aria-hidden="true" />}
              disabled={remoteMissing}
              onClick={() => openPasswordModal(record)}
            >
              重置密码
            </Button>
            {record.linkedSubscriptionCount > 0 ? (
              <Tooltip title="该用户仍被订阅引用，请先删除或改绑关联订阅">
                <Button type="link" size="small" danger disabled>移除</Button>
              </Tooltip>
            ) : (
              <Popconfirm
                title={`从托管列表移除「${record.username}」？`}
                description="仅从本系统移除托管记录，不会删除 Jellyfin 侧的用户账号与观影记录。"
                okText="确认移除"
                cancelText="取消"
                okButtonProps={{ danger: true }}
                onConfirm={() => void handleDeleteUser(record)}
              >
                <Button type="link" size="small" danger>移除</Button>
              </Popconfirm>
            )}
          </div>
        );
      },
    },
  ];

  return (
    <div className={`${styles.panel} surface`}>
      {contextHolder}
      <div className={styles.toolbar}>
        <span className={styles.toolbarMeta}>
          仅本表中的托管普通用户会出现在订阅候选列表中（共 {users.length} 个托管用户）
        </span>
        <div className={styles.toolbarActions}>
          <Button icon={<ReloadOutlined aria-hidden="true" />} onClick={() => void onRefresh()} loading={loading}>
            刷新
          </Button>
          <Button
            icon={<UserAddOutlined aria-hidden="true" />}
            disabled={!jellyfinAvailable}
            onClick={() => void openAdoptModal()}
          >
            纳管已有用户
          </Button>
          <Button
            type="primary"
            icon={<PlusOutlined aria-hidden="true" />}
            disabled={!jellyfinAvailable}
            onClick={openCreateModal}
          >
            新建用户
          </Button>
        </div>
      </div>

      {!jellyfinAvailable && (
        <Alert
          className={styles.alert}
          type="warning"
          showIcon
          title="当前无法连接全局 Jellyfin 服务"
          description={
            <span>
              请先在 <Link href="/admin/system-config">系统配置</Link> 中配置并检查 Jellyfin 服务地址与 API Key 后，再执行新建、纳管或权限调整。
            </span>
          }
        />
      )}

      {error && <Alert className={styles.alert} type="error" title={error} showIcon />}

      <Table
        rowKey="id"
        columns={columns}
        dataSource={users}
        loading={loading}
        pagination={false}
        scroll={{ x: 'max-content' }}
        locale={{ emptyText: '暂无托管用户，请点击右上角「新建用户」或「纳管已有用户」' }}
      />

      {/* 新建 Jellyfin 普通用户弹窗 */}
      <Modal
        title="新建 Jellyfin 用户"
        open={createOpen}
        onCancel={() => setCreateOpen(false)}
        onOk={() => createForm.submit()}
        confirmLoading={creating}
        okText="创建并纳管"
        cancelText="取消"
        destroyOnHidden
      >
        <Form form={createForm} layout="vertical" onFinish={values => void handleCreate(values)}>
          <Form.Item
            label="用户名"
            name="username"
            rules={[{ required: true, whitespace: true, message: '请输入 Jellyfin 用户名' }]}
          >
            <Input maxLength={128} placeholder="例如 mom 或 living" />
          </Form.Item>
          <Form.Item
            label="初始密码"
            name="password"
            rules={[{ required: true, message: '请输入初始密码' }]}
          >
            <Input.Password maxLength={1024} placeholder="供订阅下发使用的登录密码" autoComplete="new-password" />
          </Form.Item>
          <Form.Item label="备注（可选）" name="note">
            <Input maxLength={255} placeholder="例如 妈妈手机、客厅电视" />
          </Form.Item>
          <Form.Item label="允许访问全部媒体库" name="enableAllFolders" valuePropName="checked">
            <Switch />
          </Form.Item>
          {!createAllFolders && (
            <Form.Item label="指定可访问媒体库" name="enabledFolders">
              <Checkbox.Group className={styles.libraryGrid}>
                {libraries.map(lib => (
                  <Checkbox key={lib.id} value={lib.id}>
                    {lib.name}{lib.collectionType ? `（${lib.collectionType}）` : ''}
                  </Checkbox>
                ))}
              </Checkbox.Group>
            </Form.Item>
          )}
        </Form>
      </Modal>

      {/* 纳管已有 Jellyfin 用户弹窗 */}
      <Modal
        title="纳管已有 Jellyfin 用户"
        open={adoptOpen}
        onCancel={() => setAdoptOpen(false)}
        onOk={() => adoptForm.submit()}
        confirmLoading={adopting}
        okText="确认纳管"
        cancelText="取消"
        destroyOnHidden
      >
        <Form form={adoptForm} layout="vertical" onFinish={values => void handleAdopt(values)}>
          <Form.Item
            label="选择未纳管的普通用户"
            name="jellyfinUserId"
            rules={[{ required: true, message: '请选择要纳管的 Jellyfin 用户' }]}
            extra="已自动过滤管理员账号和当前已在托管列表中的用户。"
          >
            <Select
              loading={unmanagedLoading}
              placeholder={unmanagedUsers.length ? '请选择 Jellyfin 普通用户' : '暂无可纳管的普通用户'}
              options={unmanagedUsers.map(item => ({
                value: item.jellyfinUserId,
                label: item.isDisabled ? `${item.username}（已禁用）` : item.username,
              }))}
            />
          </Form.Item>
          <Form.Item
            label="同时重置该用户在 Jellyfin 中的密码"
            name="resetPassword"
            valuePropName="checked"
          >
            <Switch />
          </Form.Item>
          <Form.Item
            label={adoptResetPassword ? '新密码（将直接重置到 Jellyfin）' : '当前登录密码（将向 Jellyfin 实时校验）'}
            name="password"
            rules={[{ required: true, message: '请输入密码' }]}
          >
            <Input.Password
              maxLength={1024}
              placeholder={adoptResetPassword ? '输入要设置的新密码' : '输入该用户当前的 Jellyfin 登录密码'}
              autoComplete="new-password"
            />
          </Form.Item>
          <Form.Item label="备注（可选）" name="note">
            <Input maxLength={255} placeholder="例如 家庭成员称呼" />
          </Form.Item>
        </Form>
      </Modal>

      {/* 配置媒体库权限弹窗 */}
      <Modal
        title={libraryTarget ? `配置媒体库权限 · ${libraryTarget.username}` : '配置媒体库权限'}
        open={Boolean(libraryTarget)}
        onCancel={() => setLibraryTarget(null)}
        onOk={() => librariesForm.submit()}
        confirmLoading={savingLibraries}
        okText="保存权限"
        cancelText="取消"
        destroyOnHidden
      >
        <Form form={librariesForm} layout="vertical" onFinish={values => void handleSaveLibraries(values)}>
          <Alert
            className={styles.alert}
            type="info"
            showIcon
            title="保存时仅更新可访问媒体库配置（EnableAllFolders / EnabledFolders），保留该用户在 Jellyfin 的其余所有权限字段。"
          />
          <Form.Item label="允许访问全部媒体库" name="enableAllFolders" valuePropName="checked">
            <Switch />
          </Form.Item>
          {!editAllFolders && (
            <Form.Item label="选择允许访问的媒体库" name="enabledFolders">
              <Checkbox.Group className={styles.libraryGrid}>
                {libraries.map(lib => (
                  <Checkbox key={lib.id} value={lib.id}>
                    {lib.name}{lib.collectionType ? `（${lib.collectionType}）` : ''}
                  </Checkbox>
                ))}
              </Checkbox.Group>
            </Form.Item>
          )}
        </Form>
      </Modal>

      {/* 重置密码弹窗 */}
      <Modal
        title={passwordTarget ? `重置密码 · ${passwordTarget.username}` : '重置密码'}
        open={Boolean(passwordTarget)}
        onCancel={() => setPasswordTarget(null)}
        onOk={() => passwordForm.submit()}
        confirmLoading={resettingPassword}
        okText="确认重置"
        cancelText="取消"
        destroyOnHidden
      >
        <Form form={passwordForm} layout="vertical" onFinish={values => void handleResetPassword(values)}>
          <Alert
            className={styles.alert}
            type="info"
            showIcon
            title="重置后将同步更新 Jellyfin 密码与本地托管凭据，并为关联该用户的所有启用订阅自动发布新版本。"
          />
          <Form.Item
            label="新密码"
            name="password"
            rules={[{ required: true, message: '请输入新密码' }]}
          >
            <Input.Password maxLength={1024} placeholder="请输入新的 Jellyfin 登录密码" autoComplete="new-password" />
          </Form.Item>
        </Form>
      </Modal>
    </div>
  );
}
