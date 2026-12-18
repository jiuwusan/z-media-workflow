'use client';

import { Alert, Form, Input, Modal, Select } from 'antd';
import { useState } from 'react';
import { ApiCode, requestApi } from '../../../api-response';
import styles from './system-config.module.css';
import { serviceNames } from './system-config';
import type { CheckResult, ServiceConfig, StandardServiceConfig } from './system-config';

type StandardFormValues = { baseUrl: string; defaultModel?: string };

type EditConfigProps = {
  config: StandardServiceConfig;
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

/** 编辑单项基础服务配置，仅用该连接最近一次成功检测的模型列表。 */
export function EditConfig({ config, check, onClose, onSave }: EditConfigProps) {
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
