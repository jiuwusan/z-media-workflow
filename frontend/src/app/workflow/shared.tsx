'use client';

import { Alert, Button, Empty, Flex, Form, Input, InputNumber, Radio, Space, Tag, Typography } from 'antd';
import { useState } from 'react';
import { taskColors, taskHref, taskStates, type Candidate, type Task, type TaskState } from './data';

export function Failure({ error, retry }: { error?: string; retry?: () => void }) {
  if (!error) return null;
  return <Alert type="error" showIcon title={error} action={retry && <Button size="small" onClick={retry}>重试</Button>} />;
}

export function TaskLink({ id }: { id: string }) {
  return <Button href={taskHref(id)}>查看任务</Button>;
}

export function TaskNotice({ id }: { id?: string }) {
  if (!id) return null;
  return <Alert type="success" showIcon title="任务已提交" action={<TaskLink id={id} />} />;
}

export function TaskStatus({ state }: { state: string }) {
  const known = state as TaskState;
  return <Tag color={taskColors[known]}>{taskStates[known] ?? state}</Tag>;
}

export function TaskResult({ task }: { task: Task }) {
  if (!task.result) return null;
  const entries = Array.isArray(task.result) ? task.result : [task.result];
  const labels: Record<string, string> = {
    deleted: '已删除', skipped: '已跳过', failed: '失败', source: '来源', target: '目标',
    candidates: '候选项', hash: '种子哈希', name: '名称', changed: '已更改',
  };
  const fields = entries.flatMap((result, index) => Object.entries(result).map(([key, value]) => ({ key, value, index })));
  if (!fields.length) return null;
  return (
    <section className="workflow-result" aria-label="任务结果">
      <h3>任务结果</h3>
      <dl>
        {fields.map(({ key, value, index }) => (
          <div key={`${index}-${key}`}>
            <dt>{labels[key] ?? key}</dt>
            <dd>{typeof value === 'object' ? <pre>{JSON.stringify(value, null, 2)}</pre> : String(value ?? '—')}</dd>
          </div>
        ))}
      </dl>
    </section>
  );
}

export type CandidateIdentity = { title: string; year?: number };

export function CandidatePicker({ initial, candidates, busy, onSearch, onSelect }: {
  initial: CandidateIdentity;
  candidates?: Candidate[];
  busy: boolean;
  onSearch?: (query: CandidateIdentity) => void;
  onSelect?: (candidate: Candidate) => void;
}) {
  const [choice, setChoice] = useState<string>();
  const selected = candidates?.find((candidate) => candidate.id === choice);
  return (
    <Flex vertical gap="middle">
      {onSearch && (
        <Form layout="vertical" initialValues={initial} disabled={busy} onFinish={(query: CandidateIdentity) => {
          setChoice(undefined);
          onSearch({ title: query.title.trim(), year: query.year ?? undefined });
        }}>
          <Flex gap="small" wrap align="end" className="workflow-search-form">
            <Form.Item label="搜索名称" name="title" rules={[{ required: true, whitespace: true, message: '请输入名称。' }]}>
              <Input maxLength={255} />
            </Form.Item>
            <Form.Item label="年份" name="year">
              <InputNumber min={1800} max={2200} precision={0} />
            </Form.Item>
            <Button htmlType="submit" loading={busy}>搜索候选</Button>
          </Flex>
        </Form>
      )}
      {candidates && (candidates.length ? (
        <Radio.Group aria-label="媒体候选" value={choice} onChange={(event) => setChoice(event.target.value)} disabled={busy || !onSelect}>
          <Flex vertical gap="small">
            {candidates.map((candidate) => (
              <Radio key={candidate.id} value={candidate.id} className="workflow-candidate">
                <span>{candidate.title}{candidate.year ? `（${candidate.year}）` : ''}</span>
                <Space size="small" wrap>
                  {Object.entries(candidate.providerIds).map(([provider, id]) => <Tag key={provider}>{provider} {id}</Tag>)}
                </Space>
              </Radio>
            ))}
          </Flex>
        </Radio.Group>
      ) : <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="没有找到候选项" />)}
      {onSelect && <div><Button type="primary" disabled={!selected} loading={busy} onClick={() => selected && onSelect(selected)}>确认所选候选</Button></div>}
    </Flex>
  );
}

export function SearchText({ value, onSearch }: { value: string; onSearch: (value: string) => void }) {
  return <Input.Search aria-label="搜索媒体" placeholder="搜索媒体标题" allowClear defaultValue={value} onSearch={(value) => onSearch(value.trim())} />;
}

export function Secondary({ children }: { children: React.ReactNode }) {
  return <Typography.Text type="secondary">{children}</Typography.Text>;
}
