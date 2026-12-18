'use client';

import { EditOutlined, KeyOutlined, NotificationOutlined, SendOutlined } from '@ant-design/icons';
import { Alert, Badge, Button, Form, Input, Modal } from 'antd';
import { useState } from 'react';
import { ApiCode, requestApi } from '../../../api-response';
import type { NotificationServiceConfig } from './system-config';
import styles from './system-config.module.css';

type TestResult = {
  ok: boolean;
  reason?: string;
  results: { channel: string; ok: boolean; reason?: string }[];
};
type NotificationForm = { baseUrl?: string; apiKey?: string };
const headers = { 'Content-Type': 'application/json', 'X-Media-Workflow-Request': '1' };

/** 配置并测试项目的 z-webhook 连接。 */
export function NotificationConfig({ config, onSave }: {
  config: NotificationServiceConfig;
  onSave: (next: NotificationServiceConfig) => void;
}) {
  const [form] = Form.useForm<NotificationForm>();
  const [editing, setEditing] = useState(false);
  const [saving, setSaving] = useState(false);
  const [sending, setSending] = useState(false);
  const [error, setError] = useState('');
  const [test, setTest] = useState<TestResult>();
  const configured = Boolean(config.baseUrl && config.hasApiKey);

  function openEditor() {
    form.setFieldsValue({ baseUrl: config.baseUrl ?? '', apiKey: '' });
    setError('');
    setEditing(true);
  }

  async function save(values: NotificationForm) {
    setSaving(true);
    setError('');
    try {
      const result = await requestApi<NotificationServiceConfig>('/api/system-config/webhook', {
        method: 'PUT', headers,
        body: JSON.stringify({ ...values, baseUrl: values.baseUrl?.trim() ?? '', apiKey: values.apiKey?.trim() || undefined }),
      });
      if (!result) return;
      if (result.code !== ApiCode.Success || !result.data) {
        setError(result.code === ApiCode.Success ? '保存结果缺少配置' : result.message);
        return;
      }
      form.setFieldValue('apiKey', '');
      setTest(undefined);
      onSave(result.data);
      setEditing(false);
    } catch {
      setError('保存失败，请稍后重试');
    } finally {
      setSaving(false);
    }
  }

  async function sendTest() {
    setSending(true);
    setTest(undefined);
    try {
      const result = await requestApi<TestResult>('/api/system-config/webhook/test', { method: 'POST', headers, body: '{}' });
      if (!result) return;
      setTest(result.code === ApiCode.Success && result.data
        ? result.data
        : { ok: false, results: [], reason: result.code === ApiCode.Success ? '测试响应缺少结果' : result.message });
    } catch {
      setTest({ ok: false, results: [], reason: '发送测试消息失败，请稍后重试' });
    } finally {
      setSending(false);
    }
  }

  return (
    <article className={`surface ${styles.card}`} data-service="webhook">
      <header className={styles.cardHeader}>
        <div className={styles.identity}>
          <span className={styles.serviceIcon}><NotificationOutlined aria-hidden="true" /></span>
          <h2>通知服务</h2>
        </div>
        <span className={styles.status} aria-live="polite">
          <Badge status={configured ? 'success' : 'default'} text={configured ? '已配置' : '未配置'} />
        </span>
      </header>
      <dl className={styles.fields}>
        <div className={styles.address}><dt>服务地址</dt><dd><code>{config.baseUrl ?? '-'}</code></dd></div>
        <div className={styles.field}>
          <dt>API Key</dt>
          <dd><span className={styles.credential} data-configured={config.hasApiKey}><KeyOutlined aria-hidden="true" />{config.hasApiKey ? '已设置' : '未设置'}</span></dd>
        </div>
      </dl>
      {test && (
        <div aria-live="polite">
          <p className={test.ok ? styles.testSuccess : styles.failure}>{test.ok ? '测试成功' : test.reason ?? '测试失败'}</p>
          {test.results.length > 0 && <ul>
            {test.results.map((row, index) => <li key={index}>{row.channel} · {row.ok ? '成功' : row.reason ?? '失败'}</li>)}
          </ul>}
        </div>
      )}
      <footer className={styles.cardFooter}>
        <div className={styles.actions}>
          <Button icon={<EditOutlined aria-hidden="true" />} type={configured ? 'default' : 'primary'}
            disabled={sending} onClick={openEditor}>{configured ? '编辑' : '配置'}</Button>
          {configured && <Button icon={<SendOutlined aria-hidden="true" />} type="text"
            onClick={() => void sendTest()} loading={sending}>发送测试消息</Button>}
        </div>
      </footer>
      <Modal title="配置通知服务" open={editing} okText="保存" onOk={() => form.submit()}
        onCancel={() => { form.setFieldValue('apiKey', ''); setEditing(false); }}
        confirmLoading={saving} closable={!saving} keyboard={!saving} mask={{ closable: !saving }}
        cancelButtonProps={{ disabled: saving }} forceRender>
        {error && <Alert className={styles.formError} type="error" showIcon title={error} />}
        <Form form={form} layout="vertical" onFinish={save} disabled={saving} requiredMark={false}>
          <Form.Item name="baseUrl" label="服务地址">
            <Input placeholder="http://z-webhook:3100" maxLength={2048} />
          </Form.Item>
          <Form.Item name="apiKey" label="API Key" extra={config.hasApiKey ? '留空保留当前 Key。' : undefined}>
            <Input.Password autoComplete="new-password" placeholder="请输入 z-webhook 签发的 API Key" maxLength={47} />
          </Form.Item>
        </Form>
      </Modal>
    </article>
  );
}
