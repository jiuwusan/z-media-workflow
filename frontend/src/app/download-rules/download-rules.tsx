'use client';

import { Alert, Button, Empty, Form, InputNumber, Modal, Spin, Switch, Tag } from 'antd';
import { useState } from 'react';
import { ActivityStatus, RuleActivity } from './rule-activity';
import { RuleEditor } from './rule-editor';
import {
  configurationError, errorText, jsonRequest, request,
  type PreviewItem, type Rule, type RuleConfiguration, type RuleFields, type RuleOptions,
} from './download-rules-data';

type Dialog = { kind: 'edit'; rule: Rule | null } | { kind: 'delete' | 'preview'; rule: Rule };
type Notice = { type: 'error' | 'warning' | 'success'; text: string };

export function DownloadRules({ initial, initialError }: { initial: RuleConfiguration | null; initialError?: string }) {
  const [configuration, setConfiguration] = useState(initial);
  const [notice, setNotice] = useState<Notice | undefined>(initialError ? { type: 'error', text: initialError } : undefined);
  const [stale, setStale] = useState(false);
  const [action, setAction] = useState<string>();
  const [dialog, setDialog] = useState<Dialog>();
  const [dialogError, setDialogError] = useState<string>();
  const [preview, setPreview] = useState<PreviewItem[]>();
  const [activityRefresh, setActivityRefresh] = useState(0);
  const busy = action !== undefined;
  const rulesDisabled = busy || stale;
  const feeds = new Map(configuration?.feeds.map((feed) => [feed.id, feed]));
  const categories = new Set(configuration?.categories.map((category) => category.name));

  function sourceLabel(source: string) {
    return feeds.get(source)?.path ?? source;
  }

  async function loadConfiguration() {
    const response = await request('', configurationError);
    if (!response) return false;
    setConfiguration(await response.json() as RuleConfiguration);
    setStale(false);
    return true;
  }

  async function perform(key: string, fallback: string, work: () => Promise<void>, inDialog = false) {
    if (busy) return;
    setAction(key);
    setNotice(undefined);
    setDialogError(undefined);
    try {
      await work();
    } catch (error) {
      const text = errorText(error, fallback);
      if (inDialog) setDialogError(text);
      else setNotice({ type: 'error', text });
    } finally {
      setAction(undefined);
    }
  }

  function update(key: string, path: string, fallback: string, success: string, options: RequestInit, inDialog = false) {
    return perform(key, fallback, async () => {
      const response = await request(path, fallback, options);
      if (!response) return;
      setDialog(undefined);
      try {
        if (await loadConfiguration()) setNotice({ type: 'success', text: success });
      } catch {
        setStale(true);
        setNotice({ type: 'warning', text: `${success}请重新读取规则以获取最新配置。` });
      }
    }, inDialog);
  }

  function openDialog(next: Dialog) {
    setDialogError(undefined);
    setPreview(undefined);
    setDialog(next);
  }

  function rulePath(rule: Rule) {
    return `/${encodeURIComponent(rule.id)}`;
  }

  function saveRule(rule: Rule | null, fields: RuleFields) {
    return update('save-rule', rule ? rulePath(rule) : '', '暂时无法保存规则，请重试。', '规则已保存。',
      jsonRequest(rule ? 'PATCH' : 'POST', fields), true);
  }

  function setEnabled({ id, ...fields }: Rule) {
    const enabled = !fields.enabled;
    return update(`enabled-${id}`, `/${encodeURIComponent(id)}`, '暂时无法更改规则状态，请重试。',
      enabled ? '规则已启用。' : '规则已停用。', jsonRequest('PATCH', { ...fields, enabled }));
  }

  function run(rule?: Rule) {
    const fallback = '暂时无法执行下载规则，请重试。';
    return perform(rule ? `run-${rule.id}` : 'run-all', fallback, async () => {
      const response = await request('/run', fallback, jsonRequest('POST', rule ? { ruleId: rule.id } : {}));
      if (!response) return;
      setNotice({ type: 'success', text: '已提交执行请求，可在执行记录中查看进度。' });
      setActivityRefresh((current) => current + 1);
    });
  }

  function loadPreview(rule: Rule) {
    openDialog({ kind: 'preview', rule });
    const fallback = '暂时无法预览规则，请重试。';
    return perform('preview', fallback, async () => {
      const response = await request(`${rulePath(rule)}/preview`, fallback, jsonRequest('POST', {}));
      if (response) setPreview((await response.json() as { items: PreviewItem[] }).items);
    }, true);
  }

  return (
    <div className="download-rules-grid">
      {notice && <Alert title={notice.text} type={notice.type} showIcon role={notice.type === 'error' ? 'alert' : 'status'} />}
      {configuration?.connectionError && <Alert title={configuration.connectionError} type="warning" showIcon />}
      <section className="setup-panel" aria-labelledby="download-rules-heading" aria-busy={busy}>
        <div className="download-rule-heading">
          <h2 id="download-rules-heading">规则列表{configuration && <span className="item-count">{configuration.rules.length}</span>}</h2>
          <div className="configuration-actions">
            <Button type="primary" disabled={!configuration || rulesDisabled} onClick={() => openDialog({ kind: 'edit', rule: null })}>新建规则</Button>
            <Button disabled={rulesDisabled || !configuration?.rules.some((rule) => rule.enabled)} loading={action === 'run-all'} onClick={() => void run()}>执行全部</Button>
            <Button disabled={busy} loading={action === 'load'} onClick={() => void perform('load', configurationError, async () => {
              await loadConfiguration();
            })}>重新读取规则</Button>
          </div>
        </div>
        {configuration && (
          <>
            <p className="subscription-secondary">规则按列表顺序执行。多条规则命中同一集时，优先使用靠前的有效规则。</p>
            {configuration.rules.length ? (
              <ul className="download-rule-items">
                {configuration.rules.map((rule, index) => {
                  const unavailable = rule.sources.filter((source) => !feeds.has(source));
                  const invalidCategories = [rule.episodeCategory, rule.seasonCategory].filter((category) => !categories.has(category));
                  return (
                    <li className="download-rule-row" key={rule.id}>
                      <div className="download-rule-summary">
                        <div className="download-rule-item-heading">
                          <strong>{rule.name}</strong>
                          <Tag color={rule.enabled ? 'success' : undefined}>{rule.enabled ? '已启用' : '已停用'}</Tag>
                          <Tag>{rule.mode === 'regex' ? '正则表达式' : '关键词'}</Tag>
                        </div>
                        <p className="subscription-secondary">分集 {rule.episodeCategory} · 全集 {rule.seasonCategory}</p>
                        <p className="subscription-secondary">订阅源 {rule.sources.map(sourceLabel).join('、')}</p>
                        {invalidCategories.length > 0 && <p className="download-rule-warning">分类不可用（{invalidCategories.join('、')}）</p>}
                        {unavailable.length > 0 && <p className="download-rule-warning">订阅源不可用（{unavailable.join('、')}）</p>}
                      </div>
                      <div className="configuration-actions">
                        <Button size="small" disabled={rulesDisabled} onClick={() => openDialog({ kind: 'edit', rule })}>编辑</Button>
                        <Button size="small" disabled={rulesDisabled} loading={action === `enabled-${rule.id}`} onClick={() => void setEnabled(rule)}>{rule.enabled ? '停用' : '启用'}</Button>
                        <Button size="small" disabled={rulesDisabled} onClick={() => void loadPreview(rule)}>预览</Button>
                        <Button size="small" disabled={rulesDisabled || !rule.enabled} loading={action === `run-${rule.id}`} onClick={() => void run(rule)}>执行</Button>
                        {(['up', 'down'] as const).map((direction) => {
                          const moveLabel = direction === 'up' ? '上移' : '下移';
                          const limit = direction === 'up' ? 0 : configuration.rules.length - 1;
                          return (
                            <Button key={direction} aria-label={`${moveLabel}规则 ${rule.name}`} size="small" disabled={rulesDisabled || index === limit}
                              onClick={() => void update('move', `${rulePath(rule)}/move`, '暂时无法调整规则顺序，请重试。', '规则顺序已更新。', jsonRequest('POST', { direction }))}>
                              {moveLabel}
                            </Button>
                          );
                        })}
                        <Button size="small" danger disabled={rulesDisabled} onClick={() => openDialog({ kind: 'delete', rule })}>删除</Button>
                      </div>
                    </li>
                  );
                })}
              </ul>
            ) : <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="暂无下载规则" />}
          </>
        )}
      </section>
      {configuration && (
        <section className="setup-panel" aria-labelledby="download-schedule-heading">
          <div className="download-rule-heading"><h2 id="download-schedule-heading">调度设置</h2></div>
          <Form key={`${configuration.intervalMinutes}-${configuration.checkCompleted}`} layout="vertical" disabled={rulesDisabled}
            initialValues={{ intervalMinutes: configuration.intervalMinutes, checkCompleted: configuration.checkCompleted }}
            onFinish={(fields: RuleOptions) => void update('options', '/options', '暂时无法保存调度设置，请重试。', '调度设置已保存。', jsonRequest('PATCH', fields))}>
            <div className="download-rule-form-columns">
              <Form.Item name="intervalMinutes" label="扫描间隔（分钟）" rules={[
                { required: true, type: 'integer', min: 1, max: 1440, message: '请输入 1–1440 的整数分钟数。' },
              ]}>
                <InputNumber min={1} max={1440} precision={0} />
              </Form.Item>
              <Form.Item name="checkCompleted" label="定时补查下载完成状态" valuePropName="checked" extra="开启后按扫描间隔补查漏发的完成回调。">
                <Switch />
              </Form.Item>
            </div>
            <Button htmlType="submit" disabled={rulesDisabled} loading={action === 'options'}>保存设置</Button>
          </Form>
        </section>
      )}
      <RuleActivity refresh={activityRefresh} sourceLabel={sourceLabel} />
      {dialog?.kind === 'edit' && configuration && (
        <RuleEditor rule={dialog.rule} feeds={configuration.feeds} categories={configuration.categories} saving={action === 'save-rule'}
          error={dialogError} onClose={() => setDialog(undefined)} onSave={(fields) => void saveRule(dialog.rule, fields)} />
      )}
      {dialog?.kind === 'delete' && (
        <Modal open title="删除规则" okText="删除" cancelText="取消" okButtonProps={{ danger: true }} confirmLoading={action === 'delete'}
          onCancel={() => setDialog(undefined)} closable={!busy} mask={{ closable: !busy }} keyboard={!busy} cancelButtonProps={{ disabled: busy }}
          onOk={() => void update('delete', rulePath(dialog.rule), '暂时无法删除规则，请重试。', '规则已删除。', jsonRequest('DELETE', {}), true)}>
          <p className="download-rule-dialog-copy">确定删除「{dialog.rule.name}」吗？</p>
          {dialogError && <Alert type="error" title={dialogError} showIcon />}
        </Modal>
      )}
      {dialog?.kind === 'preview' && (
        <Modal open title={`规则预览 · ${dialog.rule.name}`} width={720}
          onCancel={() => setDialog(undefined)} closable={!busy} mask={{ closable: !busy }} keyboard={!busy}
          footer={<Button disabled={busy} onClick={() => setDialog(undefined)}>关闭</Button>}>
          {action === 'preview' && <div className="download-rule-loading" role="status"><Spin size="small" /> 正在预览规则…</div>}
          {dialogError && <Alert type="error" title={dialogError} showIcon />}
          {preview && (preview.length ? (
            <ul className="download-rule-items download-rule-preview">
              {preview.map((item, index) => (
                <li key={`${item.source}-${item.title}-${index}`}>
                  <div className="download-rule-item-heading">
                    <strong>{item.title}</strong>
                    {item.outcome === 'queued' ? <Tag color="processing">预计入队</Tag> : <ActivityStatus state={item.outcome} />}
                  </div>
                  <p className="subscription-secondary">{sourceLabel(item.source)}{item.episodes.length ? ` · 第 ${item.episodes.join('、')} 集` : ''}</p>
                  {item.reason && <p className="subscription-secondary">{item.reason}</p>}
                </li>
              ))}
            </ul>
          ) : <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="本轮没有可预览的文章" />)}
        </Modal>
      )}
    </div>
  );
}
