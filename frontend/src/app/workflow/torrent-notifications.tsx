'use client';

import { Alert, Button, Flex, Form, Input, InputNumber, Switch, Tag, Typography } from 'antd';
import { useState } from 'react';
import { notificationCommand, type NotificationEvent } from './actions';
import { workflowWrite, type Settings } from './data';
import { useWorkflowAction, useWorkflowRead } from './hooks';
import { Failure } from './shared';

type NotificationStatus = { enabled: boolean; configured: boolean; remoteEnabled?: boolean };
type NotificationSettings = Record<NotificationEvent, NotificationStatus>;
type ConnectionSettings = Pick<Settings, 'pathMappings' | 'refreshWaitSeconds'>;

const eventDetails = {
  added: { label: '添加种子时', callback: '/api/workflow/events/added' },
  completed: { label: '下载完成时', callback: '/api/download-rules/completed' },
};

export function TorrentNotifications() {
  const status = useWorkflowRead<NotificationSettings>('/notifications', '暂时无法读取通知配置。');
  const settings = useWorkflowRead<Settings>('/settings', '暂时无法读取刷新设置。');
  const action = useWorkflowAction();
  const [saved, setSaved] = useState(false);
  return (
    <div className="workflow-stack">
      <section className="setup-panel workflow-panel" aria-labelledby="notification-settings">
        <Flex align="center" justify="space-between" wrap gap="small">
          <h2 id="notification-settings">qBittorrent 外部程序</h2>
          <Button onClick={status.reload} loading={status.loading}>刷新状态</Button>
        </Flex>
        <Failure error={status.error} retry={status.reload} />
        <Alert showIcon type="info" title="脚本由 qBittorrent 主机执行。" description="使用两个参数接收事件和种子哈希，向相应回调发送包含 hash 的 JSON POST 请求。脚本运行环境应使用与服务端相同的 DOWNLOAD_COMPLETION_TOKEN，并通过 Authorization: Bearer 传递令牌。" />
        {status.data && <div className="workflow-settings-grid">
          <NotificationForm key={`added-${status.data.added.enabled}-${status.data.added.configured}`} event="added" status={status.data.added} reload={status.reload} />
          <NotificationForm key={`completed-${status.data.completed.enabled}-${status.data.completed.configured}`} event="completed" status={status.data.completed} reload={status.reload} />
        </div>}
      </section>
      <section className="setup-panel workflow-panel" aria-labelledby="notification-paths">
        <h2 id="notification-paths">入库路径映射和刷新</h2>
        <Failure error={settings.error} retry={settings.reload} />
        <Failure error={action.error} />
        {saved && <Alert type="success" showIcon title="已保存入库刷新设置" />}
        {settings.data && <Form layout="vertical" initialValues={settings.data} disabled={action.busy || settings.loading || Boolean(settings.error)} onValuesChange={() => setSaved(false)}
          onFinish={(values: ConnectionSettings) => { void action.run(async () => {
            await workflowWrite<Settings>('/settings', 'PATCH', values, '暂时无法保存刷新设置。');
            setSaved(true);
            settings.reload();
          }, '暂时无法保存刷新设置。'); }}>
          <Form.List name="pathMappings">
            {(fields, { add, remove }) => (
              <Flex vertical gap="small">
                {fields.map(({ key, name, ...field }) => (
                  <div key={key} className="workflow-path-row">
                    <Form.Item {...field} name={[name, 'qbittorrent']} label="qBittorrent 路径" rules={[{ required: true, whitespace: true }]}><Input /></Form.Item>
                    <Form.Item {...field} name={[name, 'jellyfin']} label="Jellyfin 路径" rules={[{ required: true, whitespace: true }]}><Input /></Form.Item>
                    <Button aria-label={`移除第 ${name + 1} 条路径映射`} onClick={() => remove(name)}>移除</Button>
                  </div>
                ))}
                <div><Button onClick={() => add({ qbittorrent: '', jellyfin: '' })}>添加路径映射</Button></div>
              </Flex>
            )}
          </Form.List>
          <Form.Item className="workflow-refresh-field" name="refreshWaitSeconds" label="刷新等待时间（秒）" rules={[{ required: true, message: '请输入等待时间。' }]}>
            <InputNumber min={0} max={120} precision={0} />
          </Form.Item>
          <Button htmlType="submit" type="primary" loading={action.busy || settings.loading}>保存刷新设置</Button>
        </Form>}
      </section>
    </div>
  );
}

function NotificationForm({ event, status, reload }: { event: NotificationEvent; status: NotificationStatus; reload: () => void }) {
  const action = useWorkflowAction();
  const [form] = Form.useForm<{ enabled: boolean; scriptPath?: string }>();
  const [saved, setSaved] = useState(false);
  const path = Form.useWatch('scriptPath', form);
  const command = notificationCommand(path?.trim() ?? '', event);
  const { label, callback } = eventDetails[event];
  return (
    <section className="workflow-event" aria-label={label}>
      <Flex align="center" justify="space-between" wrap gap="small">
        <h3>{label}</h3>
        <Tag color={status.configured ? 'success' : 'default'}>{status.configured ? '已配置' : '未配置'}</Tag>
      </Flex>
      {status.remoteEnabled !== undefined && status.remoteEnabled !== status.enabled && (
        <Alert type="warning" showIcon title="qBittorrent 开关与工作流设置不一致。" description="请再次保存通知以同步设置。" />
      )}
      <Failure error={action.error} />
      {saved && <Alert type="success" showIcon title="通知设置已保存" />}
      <Form form={form} layout="vertical" initialValues={{ enabled: status.enabled }} onValuesChange={() => setSaved(false)} disabled={action.busy}
        onFinish={(values: { enabled: boolean; scriptPath?: string }) => { void action.run(async () => {
          await workflowWrite('/notifications', 'PATCH', { event, enabled: values.enabled, scriptPath: values.scriptPath?.trim() || undefined }, '暂时无法保存通知设置。');
          setSaved(true);
          reload();
        }, '暂时无法保存通知设置。'); }}>
        <Form.Item label="启用通知" name="enabled" valuePropName="checked"><Switch /></Form.Item>
        <Form.Item label="qBittorrent 主机上的脚本绝对路径" name="scriptPath" extra={status.configured ? '留空会保留当前配置。' : '例如 /opt/scripts/notify-media。'} rules={[
          ({ getFieldValue }) => ({ validator(_, value?: string) {
            const input = value?.trim();
            if (!input && (!getFieldValue('enabled') || status.configured)) return Promise.resolve();
            if (input && notificationCommand(input, event)) return Promise.resolve();
            return Promise.reject(new Error('请输入以 / 开头的绝对路径，路径名称可使用字母、数字、点、下划线和连字符。'));
          } }),
        ]}>
          <Input placeholder="/opt/scripts/notify-media" maxLength={512} />
        </Form.Item>
        <p className="workflow-long">回调地址 <code>{callback}</code></p>
        {command && <Typography.Paragraph className="workflow-long" copyable={{ text: command }}><code>{command}</code></Typography.Paragraph>}
        <Button type="primary" htmlType="submit" loading={action.busy}>保存通知</Button>
      </Form>
    </section>
  );
}
