'use client';

import { Alert, Button, Flex, Modal, Spin, Switch, Table } from 'antd';
import { useState } from 'react';
import { cleanupCandidates } from './actions';
import { taskPath, workflowWrite, type Settings, type Task, type TaskId } from './data';
import { useWorkflowAction, useWorkflowRead } from './hooks';
import { Failure, Secondary, TaskLink, TaskResult, TaskStatus } from './shared';

export function TorrentCleanup() {
  const [previewId, setPreviewId] = useState<string>();
  const [executionId, setExecutionId] = useState<string>();
  const [confirm, setConfirm] = useState(false);
  const action = useWorkflowAction();
  const settings = useWorkflowRead<Settings>('/settings', '暂时无法读取清理设置。');
  const preview = useWorkflowRead<Task>(previewId ? taskPath(previewId) : undefined, '暂时无法读取清理预览。', 3000);
  const execution = useWorkflowRead<Task>(executionId ? taskPath(executionId) : undefined, '暂时无法读取清理结果。', 3000);
  const candidates = cleanupCandidates(preview.data, previewId);
  const deleteFiles = settings.data?.cleanupDeleteFiles === true;
  const running = (task?: Task) => !task || ['queued', 'running'].includes(task.state);
  const clear = !action.busy && !settings.loading && Boolean(settings.data) && !settings.error;
  const canApply = clear && !executionId && !preview.error && candidates.length > 0;

  function changeDeleteFiles(enabled: boolean) {
    void action.run(async () => {
      await workflowWrite<Settings>('/settings', 'PATCH', { cleanupDeleteFiles: enabled }, '暂时无法保存清理设置。');
      setPreviewId(undefined);
      setConfirm(false);
      settings.reload();
    }, '暂时无法保存清理设置。');
  }

  function startPreview() {
    void action.run(async () => {
      const result = await workflowWrite<TaskId>('/cleanup', 'POST', { preview: true }, '暂时无法提交清理预览。');
      setPreviewId(result.id);
      setExecutionId(undefined);
    }, '暂时无法提交清理预览。');
  }

  function execute() {
    if (!canApply || !previewId) return;
    void action.run(async () => {
      const result = await workflowWrite<TaskId>('/cleanup', 'POST', { preview: false, taskId: previewId }, '暂时无法提交清理任务。');
      setExecutionId(result.id);
      setConfirm(false);
    }, '暂时无法提交清理任务。');
  }

  return (
    <div className="workflow-stack">
      <section className="setup-panel workflow-panel" aria-labelledby="cleanup-settings">
        <h2 id="cleanup-settings">清理设置</h2>
        <Failure error={settings.error} retry={settings.reload} />
        <Flex gap="small" align="center" wrap>
          <Switch aria-label="同时删除本地文件" checked={deleteFiles} disabled={!clear || Boolean(executionId && running(execution.data))} onChange={changeDeleteFiles} />
          <span>同时删除本地文件</span>
        </Flex>
        <Secondary>默认仅移除种子任务。修改开关后需重新预览候选。</Secondary>
      </section>
      <section className="setup-panel workflow-panel" aria-labelledby="cleanup-preview">
        <Flex gap="small" align="center" justify="space-between" wrap>
          <h2 id="cleanup-preview">清理预览</h2>
          <Button disabled={!clear || Boolean(previewId && running(preview.data) && !preview.error) || Boolean(executionId && running(execution.data))}
            onClick={startPreview} loading={action.busy && !confirm}>生成预览</Button>
        </Flex>
        <Failure error={!confirm ? action.error : undefined} />
        <Failure error={preview.error} retry={preview.reload} />
        {!previewId && <Secondary>先生成预览，核对准备移除的种子。</Secondary>}
        {previewId && !preview.data && !preview.error && <Spin />}
        {preview.data && <>
          <Flex gap="small" align="center" wrap>
            <TaskStatus state={preview.data.state} />
            {preview.data.message && <span>{preview.data.message}</span>}
            {previewId && <TaskLink id={previewId} />}
          </Flex>
          {preview.data.state === 'completed' && <Table rowKey="hash" size="small" dataSource={candidates} pagination={{ pageSize: 10, showSizeChanger: false }}
            locale={{ emptyText: '没有可清理的种子' }} scroll={{ x: 480 }} columns={[{ title: '种子名称', dataIndex: 'name' }, { title: '哈希', dataIndex: 'hash' }]} />}
          {candidates.length > 0 && <div><Button type="primary" danger disabled={!canApply} onClick={() => setConfirm(true)}>清理预览中的 {candidates.length} 项种子</Button></div>}
        </>}
      </section>
      {executionId && <section className="setup-panel workflow-panel" aria-labelledby="cleanup-result">
        <Flex gap="small" align="center" justify="space-between" wrap><h2 id="cleanup-result">清理任务</h2><TaskLink id={executionId} /></Flex>
        <Failure error={execution.error} retry={execution.reload} />
        {execution.data ? <>
          <Flex gap="small" align="center" wrap><TaskStatus state={execution.data.state} />{execution.data.message && <span>{execution.data.message}</span>}</Flex>
          <TaskResult task={execution.data} />
        </> : !execution.error && <Spin />}
      </section>}
      <Modal title="确认清理种子" open={confirm} okText="确认清理" okButtonProps={{ danger: true, disabled: !canApply && !action.busy }} cancelText="取消" confirmLoading={action.busy}
        onCancel={() => { if (!action.busy) setConfirm(false); }} onOk={execute}>
        <p>将移除当前预览中的 {candidates.length} 项种子。</p>
        {deleteFiles ? <Alert showIcon type="warning" title="同时删除这些种子的本地文件。" /> : <Alert showIcon type="info" title="清理范围仅包含 qBittorrent 中的种子任务。" />}
        <Failure error={action.error} />
      </Modal>
    </div>
  );
}
