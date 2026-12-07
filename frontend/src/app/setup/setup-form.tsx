'use client';

import { Alert, Button, Form, Input } from 'antd';
import { useState } from 'react';

type SetupFields = {
  username: string;
  password: string;
  confirmation: string;
};

export function SetupForm() {
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState('');
  const [initializedElsewhere, setInitializedElsewhere] = useState(false);

  async function createAdministrator({ username, password }: SetupFields) {
    setError('');
    setSubmitting(true);
    try {
      const response = await fetch('/api/setup', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username, password }),
      });

      if (response.ok) {
        window.location.replace('/');
        return;
      }
      if (response.status === 409) {
        setInitializedElsewhere(true);
        return;
      }
      if (response.status === 429) {
        setError('正在创建管理员，请稍后重试。');
      } else if (response.status === 400) {
        setError('请检查用户名和密码的格式。');
      } else {
        setError('暂时无法创建管理员，请稍后重试。');
      }
    } catch {
      setError('无法连接后端，请重试。');
    } finally {
      setSubmitting(false);
    }
  }

  if (initializedElsewhere) {
    return (
      <section className="connection" aria-label="初始化已完成">
        <p role="status">管理员已由另一个请求创建。</p>
        <Button href="/">返回首页</Button>
      </section>
    );
  }

  return (
    <section className="setup-panel" aria-label="首次运行配置">
      <p className="setup-intro">首次运行，请设置用于管理媒体工作流的账号。</p>
      {error && <Alert className="setup-error" title={error} type="error" showIcon role="alert" />}
      <Form<SetupFields> layout="vertical" onFinish={createAdministrator} disabled={submitting}>
        <Form.Item name="username" label="用户名" rules={[
          { required: true, message: '请输入用户名。' },
          {
            transform: (value: string | undefined) => value?.trim(),
            pattern: /^[\p{L}\p{N}_.-]{2,32}$/u,
            message: '请输入 2 至 32 位字母、数字、下划线、点或连字符。',
          },
        ]}>
          <Input autoComplete="username" maxLength={32} />
        </Form.Item>
        <Form.Item name="password" label="密码" rules={[
          { required: true, whitespace: true, min: 8, max: 128, message: '请输入 8 至 128 个字符的密码。' },
        ]}>
          <Input.Password autoComplete="new-password" maxLength={128} />
        </Form.Item>
        <Form.Item name="confirmation" label="确认密码" dependencies={['password']} rules={[
          { required: true, message: '请再次输入密码。' },
          ({ getFieldValue }) => ({
            validator(_, value: string | undefined) {
              return !value || getFieldValue('password') === value
                ? Promise.resolve()
                : Promise.reject(new Error('两次输入的密码不一致。'));
            },
          }),
        ]}>
          <Input.Password autoComplete="new-password" maxLength={128} />
        </Form.Item>
        <Button type="primary" htmlType="submit" loading={submitting} block>创建管理员</Button>
      </Form>
    </section>
  );
}
