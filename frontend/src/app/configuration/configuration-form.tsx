'use client';

import { Alert, Button, Form, Input } from 'antd';
import { useState } from 'react';

const services = [
  { key: 'qbittorrent', label: 'qBittorrent', initial: 'qB' },
  { key: 'jellyfin', label: 'Jellyfin', initial: 'J' },
  { key: 'deepseek', label: 'DeepSeek', initial: 'D' },
] as const;

type ServiceKey = (typeof services)[number]['key'];
type ServiceFields = { url: string; model?: string; apiKey?: string };
type Fields = Record<ServiceKey, ServiceFields>;
type ServiceConfiguration = { url: string; apiKeyConfigured: boolean };
export type Configuration = Record<ServiceKey, ServiceConfiguration> & {
  deepseek: ServiceConfiguration & { model: string };
};

function formValues(configuration: Configuration): Fields {
  return {
    qbittorrent: { url: configuration.qbittorrent.url, apiKey: '' },
    jellyfin: { url: configuration.jellyfin.url, apiKey: '' },
    deepseek: { url: configuration.deepseek.url, model: configuration.deepseek.model, apiKey: '' },
  };
}

export function ConfigurationForm({ initial }: { initial: Configuration }) {
  const [form] = Form.useForm<Fields>();
  const [current, setCurrent] = useState(initial);
  const [action, setAction] = useState<'save' | 'logout' | null>(null);
  const [notice, setNotice] = useState<{ type: 'success' | 'error'; text: string }>();

  async function save(values: Fields) {
    const changes: Partial<Record<ServiceKey, Partial<ServiceFields>>> = {};
    for (const { key } of services) {
      const { url, model, apiKey } = values[key];
      const fields: Partial<ServiceFields> = {};
      if (url.trim() !== current[key].url) fields.url = url.trim();
      if (key === 'deepseek' && model?.trim() !== current.deepseek.model) fields.model = model?.trim() ?? '';
      if (apiKey?.trim()) fields.apiKey = apiKey.trim();
      if (Object.keys(fields).length) changes[key] = fields;
    }
    if (!Object.keys(changes).length) {
      setNotice({ type: 'success', text: '配置已是最新。' });
      return;
    }

    setAction('save');
    setNotice(undefined);
    try {
      const response = await fetch('/api/configuration', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(changes),
      });
      if (response.status === 401) {
        window.location.replace('/login');
        return;
      }
      if (!response.ok) {
        if (response.status === 400) {
          const error = await response.json() as { message?: string };
          setNotice({ type: 'error', text: error.message ?? '请检查配置格式。' });
        } else {
          setNotice({ type: 'error', text: '暂时无法保存配置，请稍后重试。' });
        }
        return;
      }

      const saved = await response.json() as Configuration;
      setCurrent(saved);
      form.setFieldsValue(formValues(saved));
      setNotice({ type: 'success', text: '配置已保存。' });
    } catch {
      setNotice({ type: 'error', text: '无法连接后端，请重试。' });
    } finally {
      setAction(null);
    }
  }

  async function logout() {
    setAction('logout');
    setNotice(undefined);
    try {
      const response = await fetch('/api/auth/logout', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{}',
      });
      if (response.ok) {
        window.location.replace('/login');
        return;
      }
      setNotice({ type: 'error', text: '暂时无法退出登录，请稍后重试。' });
    } catch {
      setNotice({ type: 'error', text: '无法连接后端，请重试。' });
    } finally {
      setAction(null);
    }
  }

  return (
    <Form<Fields> form={form} layout="vertical" initialValues={formValues(initial)} onFinish={save} disabled={action !== null}>
      <div className="configuration-grid">
        {services.map(({ key, label, initial }) => (
          <section key={key} className="setup-panel configuration-group" aria-labelledby={`${key}-heading`}>
            <header className="configuration-card-heading">
              <span className={`service-icon service-icon-${key}`} aria-hidden="true">{initial}</span>
              <h2 id={`${key}-heading`}>{label}</h2>
              <span className="service-status" data-configured={current[key].apiKeyConfigured}>
                {current[key].apiKeyConfigured ? '已保存密钥' : '未保存密钥'}
              </span>
            </header>
            <Form.Item name={[key, 'url']} label="服务地址">
              <Input type="url" autoComplete="url" maxLength={2048} placeholder={key === 'deepseek' ? 'https://api.deepseek.com' : 'http://'} />
            </Form.Item>
            {key === 'deepseek' && (
              <Form.Item name={[key, 'model']} label="模型名称">
                <Input maxLength={128} />
              </Form.Item>
            )}
            <Form.Item name={[key, 'apiKey']} label="API Key"
              extra={current[key].apiKeyConfigured ? '留空保留原密钥。' : undefined}>
              <Input.Password autoComplete="new-password" maxLength={4096} />
            </Form.Item>
          </section>
        ))}
      </div>
      {notice && (
        <Alert className="setup-error" type={notice.type} title={notice.text} showIcon
          role={notice.type === 'error' ? 'alert' : 'status'} />
      )}
      <div className="configuration-actions configuration-save">
        <Button onClick={logout} loading={action === 'logout'}>退出登录</Button>
        <Button type="primary" htmlType="submit" loading={action === 'save'}>保存配置</Button>
      </div>
    </Form>
  );
}
