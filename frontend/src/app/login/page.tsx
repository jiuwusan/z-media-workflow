'use client';

import { Alert, Button, Form, Input, Spin } from 'antd';
import { useRouter } from 'next/navigation';
import { useEffect, useState } from 'react';
import { ApiCode, requestApi } from '../api-response';
import styles from '../auth-form.module.css';
import { useSetupStatus } from '../setup/setup-status';

type Credentials = { username: string; password: string };

/** 提供账号密码登录表单，并引导未初始化的站点创建管理员。 */
export default function LoginPage() {
  const router = useRouter();
  const { status, retry } = useSetupStatus();
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    if (status === 'pending') router.replace('/setup');
  }, [router, status]);

  /** 通过同源 API 登录，登录成功后进入工具箱。 */
  async function signIn(credentials: Credentials) {
    setSubmitting(true);
    setError('');
    try {
      const result = await requestApi('/api/auth/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(credentials),
      });

      if (!result) return;
      if (result.code === ApiCode.Success) {
        router.replace('/');
      } else {
        setError(result.message);
      }
    } catch {
      setError('无法连接服务，请稍后重试');
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <main className={`surface ${styles.panel}`}>
      <div className={styles.heading}><h1>登录</h1></div>
      {(status === 'loading' || status === 'pending') && (
        <div className={styles.loading}><Spin aria-label="正在检查初始化状态" /></div>
      )}
      {status === 'unavailable' && (
        <Alert type="error" title="无法读取初始化状态" action={<Button onClick={retry}>重试</Button>} />
      )}
      {status === 'complete' && (
        <>
          {error && <Alert type="error" showIcon title={error} className={styles.error} />}
          <Form<Credentials> layout="vertical" requiredMark={false} onFinish={signIn}>
            <Form.Item
              label="用户名"
              name="username"
              rules={[{ required: true, whitespace: true, message: '请输入用户名' }]}
            >
              <Input autoComplete="username" maxLength={64} autoFocus />
            </Form.Item>
            <Form.Item label="密码" name="password" rules={[{ required: true, message: '请输入密码' }]}>
              <Input.Password autoComplete="current-password" maxLength={128} />
            </Form.Item>
            <Button block size="large" type="primary" htmlType="submit" loading={submitting}>登录</Button>
          </Form>
        </>
      )}
    </main>
  );
}
