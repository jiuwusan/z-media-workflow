'use client';

import { DownOutlined } from '@ant-design/icons';
import { Alert, Badge, Button, Dropdown, Flex, Form, Input, Modal, Result, Select, Table } from 'antd';
import type { TableColumnsType } from 'antd';
import { useEffect, useState } from 'react';
import { ApiCode, requestApi } from '../../../api-response';
import { newPasswordHint, newPasswordRules } from '../../../new-password-rules';
import formStyles from '../../../auth-form.module.css';
import styles from './users.module.css';

const roleNames = { admin: '管理员', user: '普通用户' } as const;
type UserRole = keyof typeof roleNames;
type User = { id: number; username: string; role: UserRole; isDisabled: boolean; isDeleted: boolean };
type NewUser = { username: string; password: string; role: UserRole };
type StatusAction = 'disable' | 'enable' | 'delete';
const statusActions = {
  disable: { label: '禁用', description: '禁用后，该账号将无法登录，现有会话也会失效。' },
  enable: { label: '启用', description: '启用后，该账号可以重新登录。' },
  delete: { label: '删除', description: '删除后，该账号的会话将立即失效。系统会保留其记录。' },
} as const;

/** 根据账号标记展示可用、禁用或删除状态。 */
function renderStatus(_: unknown, user: User) {
  if (user.isDeleted) return <Badge status="default" text="已删除" />;
  if (user.isDisabled) return <Badge status="warning" text="已禁用" />;
  return <Badge status="success" text="可用" />;
}

const columns: TableColumnsType<User> = [
  {
    title: '用户名',
    dataIndex: 'username',
    ellipsis: true,
    render: (username: string) => <span className={styles.username}>{username}</span>,
  },
  { title: '角色', dataIndex: 'role', width: 96, render: (role: UserRole) => roleNames[role] },
  { title: '状态', key: 'status', width: 96, render: renderStatus },
];

/** 展示管理员的用户列表，并允许创建账号。 */
export default function UsersPage() {
  const [users, setUsers] = useState<User[]>();
  const [viewerId, setViewerId] = useState<number>();
  const [page, setPage] = useState(1);
  const [loadError, setLoadError] = useState<{ code?: number; message: string }>();
  const [loadAttempt, setLoadAttempt] = useState(0);
  const [creating, setCreating] = useState(false);
  const [createError, setCreateError] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [pendingAction, setPendingAction] = useState<{ user: User; action: StatusAction }>();
  const [actionError, setActionError] = useState('');
  const [changingStatus, setChangingStatus] = useState(false);

  useEffect(() => {
    const controller = new AbortController();

    /** 读取管理员身份和列表，按账号 ID 识别当前用户。 */
    async function loadUsers() {
      try {
        const options = { cache: 'no-store', signal: controller.signal } as const;
        const [result, viewer] = await Promise.all([
          requestApi<User[]>('/api/users', options),
          requestApi<Pick<User, 'id'>>('/api/auth/me', options),
        ]);
        if (!result || !viewer || controller.signal.aborted) return;
        if (result.code !== ApiCode.Success || !Array.isArray(result.data)) {
          setLoadError({ code: result.code, message: result.code === ApiCode.Success ? '列表响应缺少用户信息' : result.message });
          return;
        }
        if (viewer.code !== ApiCode.Success || !viewer.data?.id) {
          setLoadError({ message: viewer.code === ApiCode.Success ? '无法识别当前登录账号' : viewer.message });
          return;
        }
        setViewerId(viewer.data.id);
        setUsers(result.data);
      } catch {
        if (!controller.signal.aborted) setLoadError({ message: '无法读取用户列表，请重试' });
      }
    }

    void loadUsers();
    return () => controller.abort();
  }, [loadAttempt]);

  /** 清理错误提示并重新请求列表。 */
  function retry() {
    setLoadError(undefined);
    setLoadAttempt(attempt => attempt + 1);
  }

  /** 清理上一轮提交错误并打开创建表单。 */
  function openCreate() {
    setCreateError('');
    setCreating(true);
  }

  /** 提交新账号，保留失败提示或将成功创建的账号加入列表。 */
  async function createUser(values: NewUser) {
    setCreateError('');
    setSubmitting(true);
    try {
      const result = await requestApi<User>('/api/users', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Media-Workflow-Request': '1' },
        body: JSON.stringify(values),
      });
      if (!result) return;
      if (result.code === ApiCode.Success && result.data) {
        const created = result.data;
        setUsers(current => [created, ...(current ?? [])]);
        setPage(1);
        setCreating(false);
      } else {
        setCreateError(result.code === ApiCode.Success ? '创建响应缺少用户信息' : result.message);
      }
    } catch {
      setCreateError('无法连接服务，请稍后重试');
    } finally {
      setSubmitting(false);
    }
  }

  /** 打开账号状态确认框，并清除上一项操作的错误提示。 */
  function openStatusAction(user: User, action: StatusAction) {
    setActionError('');
    setPendingAction({ user, action });
  }

  /** 提交账号状态变更，更新列表并重新校验当前会话。 */
  async function changeStatus() {
    if (!pendingAction) return;
    const { user, action } = pendingAction;
    setActionError('');
    setChangingStatus(true);
    try {
      const headers = { 'X-Media-Workflow-Request': '1' };
      const result = await requestApi<User>(
        action === 'delete' ? `/api/users/${user.id}` : `/api/users/${user.id}/status`,
        action === 'delete'
          ? { method: 'DELETE', headers }
          : {
            method: 'PATCH',
            headers: { ...headers, 'Content-Type': 'application/json' },
            body: JSON.stringify({ disabled: action === 'disable' }),
          },
      );
      if (!result) return;
      if (result.code === ApiCode.Success && result.data) {
        const updated = result.data;
        setUsers(current => current?.map(entry => entry.id === updated.id ? updated : entry));
        setPendingAction(undefined);
        setLoadAttempt(attempt => attempt + 1);
      } else {
        setActionError(result.code === ApiCode.Success ? '状态响应缺少用户信息' : result.message);
      }
    } catch {
      setActionError('无法连接服务，请稍后重试');
    } finally {
      setChangingStatus(false);
    }
  }

  /** 根据账号当前状态展示可用的管理操作。 */
  function renderActions(_: unknown, user: User) {
    if (viewerId === undefined || user.id === viewerId || user.isDeleted) return '-';
    const action = user.isDisabled ? 'enable' : 'disable';
    return (
      <Dropdown
        trigger={['click']}
        menu={{
          items: [
            { key: action, label: statusActions[action].label, onClick: () => openStatusAction(user, action) },
            { key: 'delete', label: '删除', danger: true, onClick: () => openStatusAction(user, 'delete') },
          ],
        }}
      >
        <Button size="small" type="text" aria-label={`${user.username}的操作`}>
          操作<DownOutlined aria-hidden="true" />
        </Button>
      </Dropdown>
    );
  }

  if (loadError?.code === ApiCode.Forbidden) {
    return (
      <main className="workspace">
        <div className="surface">
          <Result status={403} title={loadError.message} extra={<Button href="/">返回首页</Button>} />
        </div>
      </main>
    );
  }

  return (
    <main className="workspace">
      <div className={styles.heading}>
        <div>
          <h1>用户管理</h1>
          {users && <p className="page-description">{users.length} 个账号</p>}
        </div>
        {users && <Button type="primary" onClick={openCreate}>创建用户</Button>}
      </div>
      {loadError ? (
        <Alert type="error" showIcon title={loadError.message} action={<Button onClick={retry}>重试</Button>} />
      ) : (
        <div className={`surface ${styles.directory}`}>
          <Table<User>
            columns={[...columns, { title: '操作', key: 'actions', width: 92, render: renderActions }]}
            dataSource={users}
            rowKey="id"
            loading={!users}
            pagination={{ current: page, onChange: setPage, hideOnSinglePage: true }}
            scroll={{ x: 385 }}
          />
        </div>
      )}
      <Modal
        title="创建用户"
        open={creating}
        onCancel={() => setCreating(false)}
        closable={!submitting}
        mask={{ closable: !submitting }}
        keyboard={!submitting}
        destroyOnHidden
        footer={null}
      >
        {createError && <Alert type="error" showIcon title={createError} className={formStyles.error} />}
        <Form<NewUser>
          className={styles.modalForm}
          layout="vertical"
          onFinish={createUser}
          disabled={submitting}
          preserve={false}
          requiredMark={false}
        >
          <Form.Item label="用户名" name="username" rules={[{ required: true, whitespace: true, message: '请输入用户名' }]}>
            <Input autoComplete="off" maxLength={64} autoFocus />
          </Form.Item>
          <Form.Item label="初始密码" name="password" extra={newPasswordHint} rules={newPasswordRules}>
            <Input.Password autoComplete="new-password" maxLength={128} />
          </Form.Item>
          <Form.Item label="角色" name="role" rules={[{ required: true, message: '请选择角色' }]}>
            <Select<UserRole> options={[
              { value: 'user', label: roleNames.user },
              { value: 'admin', label: roleNames.admin },
            ]} />
          </Form.Item>
          <Flex justify="end" gap={8}>
            <Button onClick={() => setCreating(false)}>取消</Button>
            <Button type="primary" htmlType="submit" loading={submitting}>创建</Button>
          </Flex>
        </Form>
      </Modal>
      <Modal
        title={pendingAction && `${statusActions[pendingAction.action].label}用户`}
        open={Boolean(pendingAction)}
        onOk={changeStatus}
        onCancel={() => setPendingAction(undefined)}
        okText={pendingAction && statusActions[pendingAction.action].label}
        okButtonProps={{ danger: pendingAction?.action !== 'enable' }}
        cancelButtonProps={{ disabled: changingStatus }}
        confirmLoading={changingStatus}
        closable={!changingStatus}
        mask={{ closable: !changingStatus }}
        keyboard={!changingStatus}
        destroyOnHidden
      >
        {pendingAction && (
          <div className={styles.modalForm}>
            {actionError && <Alert type="error" showIcon title={actionError} className={formStyles.error} />}
            <p className={styles.targetUser}>{pendingAction.user.username}</p>
            <p className="page-description">{statusActions[pendingAction.action].description}</p>
          </div>
        )}
      </Modal>
    </main>
  );
}
