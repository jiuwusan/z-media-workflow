'use client';

import { Alert, Checkbox, Form, Input, Modal, Select } from 'antd';
import { useState } from 'react';
import { ApiCode, requestApi } from '../../../api-response';
import styles from './system-config.module.css';
import { isWebhookConfig, serviceNames } from './system-config';
import type { CheckResult, ServiceConfig, StandardServiceConfig, WebhookServiceConfig } from './system-config';

type StandardFormValues = { baseUrl: string; defaultModel?: string };
type WebhookFormValues = { webhookUrl?: string };

type EditConfigProps = {
  config: ServiceConfig;
  check?: CheckResult;
  onClose: () => void;
  onSave: (updated: ServiceConfig) => void;
};

/** 生成编辑弹窗的脱敏预览，遮住中间六位或整个短密钥。 */
function maskSecret(value: string): string {
  if (value.length <= 8) return '•'.repeat(value.length);
  const start = Math.floor((value.length - 6) / 2);
  return value.slice(0, start) + '••••••' + value.slice(start + 6);
}

/** 飞书与钉钉 Webhook 配置编辑弹窗，支持留空清空地址以及独立清空签名密钥。 */
function EditWebhookConfig({ config, onClose, onSave }: { config: WebhookServiceConfig; onClose: () => void; onSave: (updated: ServiceConfig) => void }) {
  const [form] = Form.useForm<WebhookFormValues>();
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [secret, setSecret] = useState<string>();
  const [secretVisible, setSecretVisible] = useState(false);
  const [clearSecret, setClearSecret] = useState(false);
  const isConfigured = Boolean(config.webhookUrl);
  const isDingTalk = config.service === 'dingtalk';
  const secretLabel = isDingTalk ? '加签密钥（可选）' : '签名密钥（可选）';
  const urlPlaceholder = isDingTalk
    ? 'https://oapi.dingtalk.com/robot/send?access_token=...'
    : 'https://open.feishu.cn/open-apis/bot/v2/hook/...';

  /** 提交保存或清空后的 Webhook 配置。 */
  async function save(values: WebhookFormValues) {
    setSaving(true);
    setError('');
    try {
      const trimmedUrl = values.webhookUrl?.trim() ?? '';
      const payload: { webhookUrl: string | null; secret?: string; clearSecret?: boolean } = {
        webhookUrl: trimmedUrl || null,
        clearSecret: clearSecret || undefined,
        secret: clearSecret ? undefined : (secret?.trim() || undefined),
      };
      const result = await requestApi<ServiceConfig>(`/api/system-config/${config.service}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', 'X-Media-Workflow-Request': '1' },
        body: JSON.stringify(payload),
      });
      if (!result) return;
      if (result.code === ApiCode.Success && result.data) {
        onSave(result.data);
      } else {
        setError(result.code === ApiCode.Success ? '保存响应缺少配置信息' : result.message);
      }
    } catch {
      setError('无法保存配置，请稍后重试');
    } finally {
      setSaving(false);
    }
  }

  return (
    <Modal
      title={`${isConfigured ? '编辑' : '配置'} ${serviceNames[config.service]}`}
      open
      okText="保存"
      onOk={() => form.submit()}
      onCancel={onClose}
      confirmLoading={saving}
      cancelButtonProps={{ disabled: saving }}
      closable={!saving}
      keyboard={!saving}
      mask={{ closable: !saving }}
    >
      {error && <Alert className={styles.formError} type="error" showIcon title={error} />}
      <Form<WebhookFormValues>
        form={form}
        layout="vertical"
        requiredMark={false}
        initialValues={{ webhookUrl: config.webhookUrl ?? '' }}
        onFinish={save}
        disabled={saving}
      >
        <Form.Item
          name="webhookUrl"
          label="Webhook 地址"
          extra="留空保存可清空并停用该通知渠道。"
        >
          <Input maxLength={2048} placeholder={urlPlaceholder} allowClear autoFocus />
        </Form.Item>
        <Form.Item
          label={secretLabel}
          htmlFor="system-config-webhook-secret"
          extra={config.hasSecret ? '留空保留当前密钥；如机器人使用关键词或 IP 白名单校验可留空。' : '开启机器人加签安全校验时填写。'}
        >
          <Input.Password
            id="system-config-webhook-secret"
            autoComplete="new-password"
            maxLength={1024}
            disabled={saving || clearSecret}
            placeholder={config.secret && !secretVisible && !clearSecret ? maskSecret(config.secret) : `请输入${isDingTalk ? '加签' : '签名'}密钥`}
            value={clearSecret ? '' : (secret ?? (secretVisible ? config.secret ?? '' : ''))}
            onChange={event => setSecret(event.target.value)}
            visibilityToggle={{ visible: secretVisible, onVisibleChange: setSecretVisible }}
          />
          {config.hasSecret && (
            <Checkbox
              className={styles.clearSecret}
              checked={clearSecret}
              onChange={event => {
                setClearSecret(event.target.checked);
                if (event.target.checked) setSecret(undefined);
              }}
            >
              清空当前{isDingTalk ? '加签' : '签名'}密钥
            </Checkbox>
          )}
        </Form.Item>
      </Form>
    </Modal>
  );
}

/** 编辑单项基础服务配置，仅用该连接最近一次成功检测的模型列表。 */
function EditStandardConfig({ config, check, onClose, onSave }: {
  config: StandardServiceConfig;
  check?: CheckResult;
  onClose: () => void;
  onSave: (updated: ServiceConfig) => void;
}) {
  const [form] = Form.useForm<StandardFormValues>();
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [apiKey, setApiKey] = useState<string>();
  const [keyVisible, setKeyVisible] = useState(false);
  const initialUrl = config.baseUrl ?? '';
  const baseUrl = Form.useWatch('baseUrl', form) ?? initialUrl;
  const deepSeek = config.service === 'deepseek';
  const isConfigured = Boolean(config.baseUrl && config.hasApiKey);
  const sameConnection = baseUrl.trim().replace(/\/+$/, '') === initialUrl && !apiKey?.trim();
  const models = sameConnection && check?.state === 'available' ? check.models : undefined;
  const canSelectModel = Boolean(models?.length);

  /** 保存表单并交由配置页刷新对应服务状态。 */
  async function save(values: StandardFormValues) {
    setSaving(true);
    setError('');
    try {
      const payload: { baseUrl: string; apiKey?: string; defaultModel?: string | null } = {
        baseUrl: values.baseUrl,
        apiKey: apiKey || undefined,
      };
      if (deepSeek && canSelectModel && form.isFieldTouched('defaultModel')) {
        payload.defaultModel = values.defaultModel ?? null;
      }
      const result = await requestApi<ServiceConfig>(`/api/system-config/${config.service}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', 'X-Media-Workflow-Request': '1' },
        body: JSON.stringify(payload),
      });
      if (!result) return;
      if (result.code === ApiCode.Success && result.data) {
        onSave(result.data);
      } else {
        setError(result.code === ApiCode.Success ? '保存响应缺少配置信息' : result.message);
      }
    } catch {
      setError('无法保存配置，请稍后重试');
    } finally {
      setSaving(false);
    }
  }

  return (
    <Modal
      title={`${isConfigured ? '编辑' : '配置'} ${serviceNames[config.service]}`}
      open
      okText="保存"
      onOk={() => form.submit()}
      onCancel={onClose}
      confirmLoading={saving}
      cancelButtonProps={{ disabled: saving }}
      closable={!saving}
      keyboard={!saving}
      mask={{ closable: !saving }}
    >
      {error && <Alert className={styles.formError} type="error" showIcon title={error} />}
      <Form<StandardFormValues>
        form={form}
        layout="vertical"
        requiredMark={false}
        initialValues={{ baseUrl: initialUrl, defaultModel: config.defaultModel ?? undefined }}
        onFinish={save}
        disabled={saving}
      >
        <Form.Item
          name="baseUrl"
          label={deepSeek ? 'API 地址' : '服务地址'}
          rules={[{ required: true, whitespace: true, message: '请输入服务地址' }]}
        >
          <Input maxLength={2048} autoFocus />
        </Form.Item>
        <Form.Item
          label="API Key"
          htmlFor="system-config-api-key"
          extra={config.hasApiKey ? '留空保留当前密钥。' : undefined}
        >
          <Input.Password
            id="system-config-api-key"
            autoComplete="new-password"
            maxLength={1024}
            placeholder={config.apiKey && !keyVisible ? maskSecret(config.apiKey) : '请输入 API Key'}
            value={apiKey ?? (keyVisible ? config.apiKey ?? '' : '')}
            onChange={event => setApiKey(event.target.value)}
            visibilityToggle={{ visible: keyVisible, onVisibleChange: setKeyVisible }}
          />
        </Form.Item>
        {deepSeek && (
          <Form.Item
            name="defaultModel"
            label="默认模型"
            extra={canSelectModel ? undefined : '保存连接配置并检测成功后，可从下拉列表选择模型。'}
          >
            <Select<string>
              disabled={!canSelectModel}
              allowClear
              showSearch
              placeholder="请选择模型"
              options={models?.map(id => ({ value: id, label: id }))}
            />
          </Form.Item>
        )}
      </Form>
    </Modal>
  );
}

/** 按服务类型分发到基础服务编辑弹窗或 Webhook 渠道编辑弹窗。 */
export function EditConfig({ config, check, onClose, onSave }: EditConfigProps) {
  if (isWebhookConfig(config)) {
    return <EditWebhookConfig config={config} onClose={onClose} onSave={onSave} />;
  }
  return <EditStandardConfig config={config} check={check} onClose={onClose} onSave={onSave} />;
}
