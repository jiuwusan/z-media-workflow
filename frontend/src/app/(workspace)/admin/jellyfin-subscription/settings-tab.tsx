'use client';

import { DeleteOutlined, ReloadOutlined, SaveOutlined } from '@ant-design/icons';
import { Alert, Button, Checkbox, Form, Input, InputNumber, Popconfirm, Tag, message } from 'antd';
import Link from 'next/link';
import { useEffect, useState } from 'react';
import { failureText, subscriptionRequest } from './jellyfin-subscription-api';
import type { JellyfinSubscriptionSettingsSummary } from './jellyfin-subscription-api';
import styles from './jellyfin-subscription.module.css';

type SettingsFormValues = {
  clientBaseUrl?: string;
  proxyHost?: string;
  proxyPort?: number | null;
  proxyUsername?: string;
  proxyPassword?: string;
  clearAuth?: boolean;
};

type Props = {
  settings: JellyfinSubscriptionSettingsSummary | null;
  loading: boolean;
  onRefresh: () => Promise<void>;
  onSettingsSaved: (next: JellyfinSubscriptionSettingsSummary) => void;
};

/** 「连接与代理」页签：维护客户端覆盖访问地址与全局唯一 HTTP 代理。 */
export function SettingsTab({ settings, loading, onRefresh, onSettingsSaved }: Props) {
  const [form] = Form.useForm<SettingsFormValues>();
  const [saving, setSaving] = useState(false);
  const [clearing, setClearing] = useState(false);
  const [error, setError] = useState('');
  const [messageApi, contextHolder] = message.useMessage();
  const clearAuth = Form.useWatch('clearAuth', form);

  useEffect(() => {
    if (!settings) return;
    form.setFieldsValue({
      clientBaseUrl: settings.clientBaseUrl ?? '',
      proxyHost: settings.proxy?.host ?? '',
      proxyPort: settings.proxy?.port ?? null,
      proxyUsername: settings.proxy?.username ?? '',
      proxyPassword: '',
      clearAuth: false,
    });
  }, [form, settings]);

  /** 保存客户端访问地址与全局唯一 HTTP 代理配置。 */
  async function handleSave(values: SettingsFormValues) {
    setError('');
    const host = (values.proxyHost ?? '').trim();
    const hasPort = typeof values.proxyPort === 'number' && Number.isFinite(values.proxyPort);
    const hasUsername = Boolean((values.proxyUsername ?? '').trim());
    const hasPassword = Boolean(values.proxyPassword);

    if (!host && (hasPort || hasUsername || hasPassword)) {
      setError('填写代理端口或认证信息时，请同时填写代理主机地址');
      return;
    }
    if (host && !hasPort) {
      setError('填写代理主机地址时，请同时填写代理端口（1–65535）');
      return;
    }

    const proxy = host
      ? {
          host,
          port: values.proxyPort,
          username: (values.proxyUsername ?? '').trim(),
          password: values.proxyPassword ?? '',
          clearAuth: Boolean(values.clearAuth),
        }
      : null;

    setSaving(true);
    try {
      const saved = await subscriptionRequest<JellyfinSubscriptionSettingsSummary & { syncedSubscriptions: number }>(
        'settings',
        {
          method: 'PUT',
          body: {
            clientBaseUrl: (values.clientBaseUrl ?? '').trim() || null,
            proxy,
          },
        },
      );
      if (!saved) return;
      const { syncedSubscriptions, ...summary } = saved;
      onSettingsSaved(summary);
      form.setFieldsValue({ proxyPassword: '', clearAuth: false });
      messageApi.success(
        syncedSubscriptions > 0
          ? `设置已保存，并自动同步发布 ${syncedSubscriptions} 条受影响的启用订阅`
          : '连接与代理设置已保存',
      );
    } catch (err) {
      setError(failureText(err));
    } finally {
      setSaving(false);
    }
  }

  /** 清空全局代理配置（若仍有启用中的代理订阅将由后端返回冲突提示）。 */
  async function handleClearProxy() {
    setError('');
    setClearing(true);
    try {
      const saved = await subscriptionRequest<JellyfinSubscriptionSettingsSummary & { syncedSubscriptions: number }>(
        'settings',
        {
          method: 'PUT',
          body: {
            clientBaseUrl: (form.getFieldValue('clientBaseUrl') ?? '').trim() || null,
            proxy: null,
          },
        },
      );
      if (!saved) return;
      const { syncedSubscriptions, ...summary } = saved;
      onSettingsSaved(summary);
      messageApi.success(
        syncedSubscriptions > 0
          ? `全局代理已清空，并同步 ${syncedSubscriptions} 条订阅`
          : '全局代理已清空',
      );
    } catch (err) {
      setError(failureText(err));
    } finally {
      setClearing(false);
    }
  }

  return (
    <div className={`${styles.panel} surface`}>
      {contextHolder}
      <div className={styles.toolbar}>
        <span className={styles.toolbarMeta}>
          复用「系统配置」中的全局 Jellyfin，并统一维护客户端访问地址与全局唯一 HTTP 代理
        </span>
        <div className={styles.toolbarActions}>
          <Button icon={<ReloadOutlined aria-hidden="true" />} onClick={() => void onRefresh()} loading={loading}>
            刷新
          </Button>
        </div>
      </div>

      {error && <Alert className={styles.alert} type="error" title={error} showIcon />}

      <div className={styles.infoBox}>
        <span className={styles.infoBoxLabel}>全局 Jellyfin 服务（只读引用自系统配置）</span>
        <div className={styles.infoBoxRow}>
          <span className={styles.primaryTitle}>
            {settings?.globalJellyfinBaseUrl || '尚未配置 Jellyfin 服务地址'}
          </span>
          <div className={styles.inlineTags}>
            {settings?.jellyfinConfigured ? (
              <Tag color="success" variant="filled">已配置</Tag>
            ) : (
              <Tag color="warning" variant="filled">未配置</Tag>
            )}
            <Link href="/admin/system-config">前往系统配置</Link>
          </div>
        </div>
        {settings?.effectiveBaseUrl && (
          <span className={styles.mutedHint}>
            当前向客户端下发的有效 Jellyfin 地址：{settings.effectiveBaseUrl}
          </span>
        )}
      </div>

      <Form form={form} layout="vertical" onFinish={values => void handleSave(values)}>
        <Form.Item
          label="客户端访问地址（可选覆盖）"
          name="clientBaseUrl"
          extra="当全局 Jellyfin 地址为内网或容器地址时，可在此填写手机客户端可访问的公网/反代地址；留空则自动回退全局 Jellyfin 地址。"
        >
          <Input placeholder="例如 https://jf.example.com（留空沿用全局地址）" allowClear />
        </Form.Item>

        <div className={styles.sectionDivider}>
          <p className={styles.sectionTitle}>全局唯一 HTTP 代理（可选）</p>
          <div className={styles.settingPairs}>
            <Form.Item label="代理主机" name="proxyHost">
              <Input placeholder="例如 proxy.example.com 或 192.168.1.2" allowClear />
            </Form.Item>
            <Form.Item label="代理端口" name="proxyPort">
              <InputNumber className={styles.fullWidth} min={1} max={65535} precision={0} placeholder="例如 8080" />
            </Form.Item>
            <Form.Item label="代理账号（可选）" name="proxyUsername">
              <Input placeholder="无认证可留空" disabled={Boolean(clearAuth)} allowClear />
            </Form.Item>
            <Form.Item
              label={settings?.proxy?.hasPassword ? '代理密码（已保存，留空保持原密码）' : '代理密码（可选）'}
              name="proxyPassword"
            >
              <Input.Password
                placeholder={settings?.proxy?.hasPassword ? '留空则保持当前已保存密码' : '无认证可留空'}
                disabled={Boolean(clearAuth)}
                autoComplete="new-password"
              />
            </Form.Item>
          </div>

          {settings?.proxy && (settings.proxy.username || settings.proxy.hasPassword) && (
            <Form.Item name="clearAuth" valuePropName="checked">
              <Checkbox>保存时清除代理账号与密码（切换为无认证代理）</Checkbox>
            </Form.Item>
          )}
        </div>

        <div className={styles.settingsFooter}>
          <span className={styles.mutedHint}>
            当前有 {settings?.enabledSubscriptionCount ?? 0} 条启用中订阅（其中 {settings?.proxyLinkedEnabledCount ?? 0} 条使用全局代理）；修改生效地址或代理后将自动为受影响订阅发布新版本。
          </span>
          <div className={styles.toolbarActions}>
            {settings?.proxy && (
              <Popconfirm
                title="确认清空全局代理？"
                description={
                  settings.proxyLinkedEnabledCount > 0
                    ? `当前仍有 ${settings.proxyLinkedEnabledCount} 条启用订阅使用全局代理，请先将其切换为直连或停用。`
                    : '清空后，订阅仅可使用直连模式，直到重新配置全局代理。'
                }
                okText="确认清空"
                cancelText="取消"
                okButtonProps={{ danger: true, disabled: settings.proxyLinkedEnabledCount > 0 }}
                onConfirm={() => void handleClearProxy()}
              >
                <Button
                  danger
                  icon={<DeleteOutlined aria-hidden="true" />}
                  loading={clearing}
                  disabled={settings.proxyLinkedEnabledCount > 0}
                >
                  清空代理
                </Button>
              </Popconfirm>
            )}
            <Button type="primary" htmlType="submit" icon={<SaveOutlined aria-hidden="true" />} loading={saving}>
              保存设置
            </Button>
          </div>
        </div>
      </Form>
    </div>
  );
}
