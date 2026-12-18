'use client';

import { Alert, Button, Form, Input, Spin } from 'antd';
import { useRouter } from 'next/navigation';
import { useEffect, useState } from 'react';
import { ApiCode, requestApi } from '../api-response';
import { newPasswordHint, newPasswordRules } from '../new-password-rules';
import { useSetupStatus } from './setup-status';
import styles from '../auth-form.module.css';

type Credentials = { username: string; password: string };

/** 处理首次管理员创建流程，成功后进入登录页。 */
export default function SetupPage() {
  const router = useRouter();
  const { status, retry } = useSetupStatus();
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    if (status === 'complete') router.replace('/login');
  }, [router, status]);

  /** 通过同源 API 提交首位管理员信息，并显示成功或错误结果。 */
  async function createAdmin(credentials: Credentials) {
    setError('');
    setSubmitting(true);
    try {
      const result = await requestApi('/api/setup/admin', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(credentials),
      });
      if (!result) return;
      if (result.code === ApiCode.Success) {
        router.replace('/login');
        return;
      }

      setError(result.message);
      if (result.code === ApiCode.Conflict) retry();
    } catch {
      setError('无法连接服务，请稍后重试');
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <main className={`surface ${styles.panel}`}>
      <div className={styles.heading}>
        <h1>创建管理员</h1>
        <p className="page-description">首次使用时，请创建管理账号。</p>
      </div>
      {status === 'unavailable' && (
        <Alert type="error" title="无法读取初始化状态" action={<Button onClick={retry}>重试</Button>} />
      )}
      {(status === 'loading' || status === 'complete') && (
        <div className={styles.loading}><Spin aria-label="正在检查初始化状态" /></div>
      )}
      {status === 'pending' && (
        <>
          {error && <Alert type="error" showIcon title={error} className={styles.error} />}
          <Form<Credentials> layout="vertical" onFinish={createAdmin} requiredMark={false}>
            <Form.Item
              label="用户名"
              name="username"
              rules={[{ required: true, whitespace: true, message: '请输入用户名' }]}
            >
              <Input autoComplete="username" maxLength={64} autoFocus />
            </Form.Item>
            <Form.Item
              label="密码"
              name="password"
              extra={newPasswordHint}
              rules={newPasswordRules}
            >
              <Input.Password autoComplete="new-password" maxLength={128} />
            </Form.Item>
            <Button block size="large" type="primary" htmlType="submit" loading={submitting}>创建管理员</Button>
          </Form>
        </>
      )}
    </main>
  );
}
