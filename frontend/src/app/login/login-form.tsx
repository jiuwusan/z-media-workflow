'use client';

import { Alert, Button, Form, Input } from 'antd';
import { useState } from 'react';

type LoginFields = { username: string; password: string };

const loginErrors: Partial<Record<number, string>> = {
  400: '请检查用户名和密码的格式。',
  401: '用户名或密码错误。',
  429: '登录尝试过于频繁，请稍后重试。',
};

export function LoginForm() {
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState('');

  async function login(credentials: LoginFields) {
    setSubmitting(true);
    setError('');
    try {
      const response = await fetch('/api/auth/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(credentials),
      });
      if (response.ok) {
        window.location.replace('/configuration');
        return;
      }
      setError(loginErrors[response.status] ?? '暂时无法登录，请稍后重试。');
    } catch {
      setError('无法连接后端，请重试。');
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <section className="setup-panel" aria-label="管理员登录">
      {error && <Alert className="setup-error" title={error} type="error" showIcon role="alert" />}
      <Form<LoginFields> layout="vertical" onFinish={login} disabled={submitting}>
        <Form.Item name="username" label="用户名" rules={[{ required: true, whitespace: true }]}>
          <Input autoComplete="username" maxLength={32} />
        </Form.Item>
        <Form.Item name="password" label="密码" rules={[{ required: true }]}>
          <Input.Password autoComplete="current-password" maxLength={128} />
        </Form.Item>
        <Button type="primary" htmlType="submit" loading={submitting} block>登录</Button>
      </Form>
    </section>
  );
}
