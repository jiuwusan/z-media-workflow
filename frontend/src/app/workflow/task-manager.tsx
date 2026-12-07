'use client';

import { Button, Descriptions, Drawer, Empty, Flex, Modal, Select, Space, Spin, Table } from 'antd';
import { useState } from 'react';
import {
  formatTime, pageSize, selectOptions, taskKinds, taskPath, taskStates, withQuery, workflowWrite,
  type Candidate, type PageResult, type Task,
} from './data';
import { useWorkflowAction, useWorkflowRead } from './hooks';
import { CandidatePicker, Failure, TaskResult, TaskStatus, type CandidateIdentity } from './shared';

export function TaskManager({ initialId }: { initialId?: string }) {
  const [page, setPage] = useState(1);
  const [kind, setKind] = useState<string>();
  const [state, setState] = useState<string>();
  const [selected, setSelected] = useState(initialId);
  const list = useWorkflowRead<PageResult<Task>>(withQuery('/tasks', { page, kind, state }), '暂时无法读取任务。', 4000);
  return (
    <section className="setup-panel workflow-panel" aria-label="任务列表">
      <Flex wrap gap="small">
        <Select aria-label="任务类型" placeholder="所有类型" className="workflow-filter" value={kind} allowClear options={selectOptions(taskKinds)} onChange={(value) => { setKind(value); setPage(1); }} />
        <Select aria-label="任务状态" placeholder="所有状态" className="workflow-filter" value={state} allowClear options={selectOptions(taskStates)} onChange={(value) => { setState(value); setPage(1); }} />
        <Button onClick={list.reload} loading={list.loading}>刷新</Button>
      </Flex>
      <Failure error={list.error} retry={list.reload} />
      <Table<Task> rowKey="id" size="small" scroll={{ x: 720 }} dataSource={list.data?.items} loading={list.loading} pagination={{ current: page, pageSize, total: list.data?.total, onChange: setPage, showSizeChanger: false }}
        columns={[
          { title: '任务', dataIndex: 'title', render: (title, task) => <Button type="link" onClick={() => setSelected(task.id)}>{title}</Button> },
          { title: '类型', dataIndex: 'kind', render: (_, task) => taskKinds[task.kind] ?? task.kind },
          { title: '状态', dataIndex: 'state', render: (value) => <TaskStatus state={value} /> },
          { title: '阶段', dataIndex: 'stage' },
          { title: '更新时间', dataIndex: 'updatedAt', render: formatTime },
        ]} />
      <Drawer title="任务详情" open={Boolean(selected)} onClose={() => setSelected(undefined)} size="min(100%, 46rem)">
        {selected && <TaskDetails key={selected} id={selected} onChange={list.reload} onOpen={setSelected} />}
      </Drawer>
    </section>
  );
}

function TaskDetails({ id, onChange, onOpen }: { id: string; onChange: () => void; onOpen: (id: string) => void }) {
  const read = useWorkflowRead<Task>(taskPath(id), '暂时无法读取任务详情。', 3500);
  const action = useWorkflowAction();
  const [confirm, setConfirm] = useState<Candidate>();
  const task = read.data;

  async function submit(operation: 'retry' | 'search' | 'confirm', body: object) {
    await action.run(async () => {
      await workflowWrite(`${taskPath(id)}/${operation}`, 'POST', body, '暂时无法更新任务。');
      setConfirm(undefined);
      read.reload();
      onChange();
    }, '暂时无法更新任务。');
  }

  return (
    <Flex vertical gap="middle" aria-busy={read.loading || action.busy}>
      <Failure error={read.error} retry={read.reload} />
      <Failure error={action.error} />
      {task ? (
        <>
          <Descriptions title={task.title} column={1} size="small" bordered items={[
            { key: 'kind', label: '类型', children: taskKinds[task.kind] ?? task.kind },
            { key: 'status', label: '状态', children: <TaskStatus state={task.state} /> },
            { key: 'stage', label: '阶段', children: task.stage },
            { key: 'started', label: '创建时间', children: formatTime(task.createdAt) },
            { key: 'updated', label: '更新时间', children: formatTime(task.updatedAt) },
            ...(task.message ? [{ key: 'message', label: '说明', children: task.message }] : []),
          ]} />
          {task.state === 'failed' && (
            <Space><Button disabled={read.loading} loading={action.busy} onClick={() => void submit('retry', {})}>重试任务</Button></Space>
          )}
          {Boolean(task.items?.length) && <Table<NonNullable<Task['items']>[number]> rowKey="id" size="small" scroll={{ x: 440 }} dataSource={task.items} pagination={{ pageSize: 10, showSizeChanger: false }} columns={[
            { title: '条目', dataIndex: 'title', render: (title, item) => (task.kind === 'recognition' || task.kind === 'completed') && item.target
              ? <Button type="link" onClick={() => onOpen(item.id)}>{title}</Button> : title },
            { title: '状态', dataIndex: 'state', render: (value) => <TaskStatus state={value} /> }, { title: '说明', dataIndex: 'message' },
            ...(task.kind === 'naming' ? [{ title: '原文件名', dataIndex: 'source' }, { title: '拟用文件名', dataIndex: 'target' }] : []),
          ]} />}
          {task.state === 'review' ? (
            <CandidatePicker initial={{ title: task.title }} candidates={task.candidates ?? []} busy={action.busy || read.loading}
              onSearch={(query: CandidateIdentity) => { void submit('search', query); }} onSelect={setConfirm} />
          ) : Boolean(task.candidates?.length) && <CandidatePicker initial={{ title: task.title }} candidates={task.candidates} busy={false} />}
          <TaskResult task={task} />
        </>
      ) : read.loading ? <Spin /> : !read.error && <Empty description="未找到任务" />}
      <Modal title="应用识别结果" open={Boolean(confirm)} okText="确认应用" cancelText="取消" confirmLoading={action.busy}
        onCancel={() => { if (!action.busy) setConfirm(undefined); }}
        onOk={() => { if (confirm && task?.state === 'review') void submit('confirm', { candidateId: confirm.id }); }}>
        {confirm && <p>将「{confirm.title}{confirm.year ? `（${confirm.year}）` : ''}」应用到 Jellyfin。</p>}
        <Failure error={action.error} />
      </Modal>
    </Flex>
  );
}
