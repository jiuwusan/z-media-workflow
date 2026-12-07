'use client';

import { Alert, Button, Checkbox, Form, Input, Modal, Radio, Select, Switch, Tag } from 'antd';
import { invalidRegexLine } from './fields';
import type { Category, Feed, Rule, RuleFields } from './download-rules-data';

const newRule: Partial<RuleFields> = {
  name: '', enabled: true, mode: 'regex', include: '', exclude: '', sources: [],
};

function SourcePicker({ feeds, value = [], onChange, disabled }: {
  feeds: Feed[];
  value?: string[];
  onChange?: (value: string[]) => void;
  disabled: boolean;
}) {
  const available = new Map(feeds.map((feed) => [feed.id, feed]));
  const allSources = [...value, ...feeds.filter((feed) => !value.includes(feed.id)).map((feed) => feed.id)];

  function move(index: number, offset: number) {
    const next = [...value];
    [next[index], next[index + offset]] = [next[index + offset], next[index]];
    onChange?.(next);
  }

  return (
    <fieldset className="download-rule-sources" aria-label="订阅源优先级">
      {!allSources.length && <p className="subscription-secondary">暂无可选订阅源。请先在订阅管理中添加来源。</p>}
      {allSources.map((id, index) => {
        const selected = index < value.length;
        const feed = available.get(id);
        const label = feed?.name ?? id;
        return (
          <div className="download-rule-source" key={id}>
            <Checkbox checked={selected} disabled={disabled} onChange={(event) => onChange?.(
              event.target.checked ? [...value, id] : value.filter((source) => source !== id),
            )}>
              {label}
              {!feed && <Tag color="warning">不可用</Tag>}
              {feed && feed.path !== feed.name && <span className="subscription-secondary">{feed.path}</span>}
            </Checkbox>
            {selected && (
              <div className="configuration-actions">
                <Button size="small" aria-label={`上移订阅源 ${label}`} disabled={disabled || index === 0} onClick={() => move(index, -1)}>上移</Button>
                <Button size="small" aria-label={`下移订阅源 ${label}`} disabled={disabled || index === value.length - 1} onClick={() => move(index, 1)}>下移</Button>
              </div>
            )}
          </div>
        );
      })}
    </fieldset>
  );
}

function categoryOptions(categories: Category[], saved?: string) {
  const options = categories.map(({ name, savePath }) => ({
    value: name,
    label: savePath ? `${name} · ${savePath}` : name,
  }));
  if (saved && !categories.some((category) => category.name === saved)) {
    options.push({ value: saved, label: `${saved}（不可用）` });
  }
  return options;
}

export function RuleEditor({ rule, feeds, categories, saving, error, onClose, onSave }: {
  rule: Rule | null;
  feeds: Feed[];
  categories: Category[];
  saving: boolean;
  error?: string;
  onClose: () => void;
  onSave: (fields: RuleFields) => void;
}) {
  const [form] = Form.useForm<RuleFields>();

  return (
    <Modal title={rule ? '编辑下载规则' : '新建下载规则'} open width={720} okText="保存规则" cancelText="取消"
      onOk={() => form.submit()} onCancel={onClose} confirmLoading={saving} closable={!saving}
      mask={{ closable: !saving }} keyboard={!saving} cancelButtonProps={{ disabled: saving }}>
      {error && <Alert className="setup-error" type="error" showIcon title={error} />}
      <Form form={form} layout="vertical" initialValues={rule ?? newRule} disabled={saving}
        onFinish={(values) => onSave({ ...values, name: values.name.trim(), include: values.include ?? '', exclude: values.exclude ?? '' })}>
        <div className="download-rule-form-columns">
          <Form.Item name="name" label="规则名称" rules={[{ required: true, whitespace: true, message: '请输入规则名称。' }]}>
            <Input />
          </Form.Item>
          <Form.Item name="enabled" label="启用规则" valuePropName="checked">
            <Switch />
          </Form.Item>
        </div>
        <Form.Item name="mode" label="匹配方式" extra="每行填写一项，忽略空行。同组任一项命中即匹配，排除条件优先。">
          <Radio.Group options={[{ value: 'regex', label: '正则表达式' }, { value: 'keyword', label: '关键词' }]} />
        </Form.Item>
        <div className="download-rule-form-columns">
          {(['include', 'exclude'] as const).map((field) => {
            const label = field === 'include' ? '包含条件' : '排除条件';
            return (
              <Form.Item key={field} name={field} label={label} dependencies={['mode']} rules={[{
                validator: (_, value: string | undefined) => {
                  const line = form.getFieldValue('mode') === 'regex' ? invalidRegexLine(value ?? '') : undefined;
                  return line ? Promise.reject(new Error(`${label}第 ${line} 行的正则表达式无效。`)) : Promise.resolve();
                },
              }]}>
                <Input.TextArea rows={3} placeholder="可留空" />
              </Form.Item>
            );
          })}
        </div>
        <div className="download-rule-form-columns">
          <Form.Item name="episodeCategory" label="分集分类" rules={[{ required: true, message: '请选择分集分类。' }]}>
            <Select options={categoryOptions(categories, rule?.episodeCategory)} placeholder="选择 qBittorrent 分类" />
          </Form.Item>
          <Form.Item name="seasonCategory" label="全集分类" dependencies={['episodeCategory']} rules={[
            { required: true, message: '请选择全集分类。' },
            { validator: (_, value: string | undefined) => value && value === form.getFieldValue('episodeCategory')
              ? Promise.reject(new Error('全集分类与分集分类须不同。')) : Promise.resolve() },
          ]}>
            <Select options={categoryOptions(categories, rule?.seasonCategory)} placeholder="选择 qBittorrent 分类" />
          </Form.Item>
        </div>
        <Form.Item name="sources" label="应用规则的订阅源" extra="已选来源按优先级从上到下排列。" rules={[
          { type: 'array', required: true, min: 1, message: '请至少选择一个订阅源。' },
        ]}>
          <SourcePicker feeds={feeds} disabled={saving} />
        </Form.Item>
      </Form>
    </Modal>
  );
}
