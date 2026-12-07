'use client';

import { Alert, Button, Flex, Form, Modal, Select, Table } from 'antd';
import { useState } from 'react';
import { formatTime, pageSize, withQuery, workflowWrite, type Category, type NamingPreview, type PageResult, type Settings, type TaskId, type Torrent } from './data';
import { useWorkflowAction, useWorkflowRead } from './hooks';
import { Failure, TaskNotice } from './shared';

export function TorrentNaming() {
  const [page, setPage] = useState(1);
  const [preview, setPreview] = useState<{ torrent: Torrent; result: NamingPreview }>();
  const [confirm, setConfirm] = useState(false);
  const [taskId, setTaskId] = useState<string>();
  const torrents = useWorkflowRead<PageResult<Torrent>>(withQuery('/torrents', { page, limit: pageSize }), '暂时无法读取种子。');
  const settings = useWorkflowRead<Settings>('/settings', '暂时无法读取命名设置。');
  const categories = useWorkflowRead<{ items: Category[] }>('/categories', '暂时无法读取 qBittorrent 分类。');
  const save = useWorkflowAction();
  const action = useWorkflowAction();

  function saveCategories({ namingCategories }: Pick<Settings, 'namingCategories'>) {
    void save.run(async () => {
      await workflowWrite<Settings>('/settings', 'PATCH', { namingCategories }, '暂时无法保存命名设置。');
      settings.reload();
    }, '暂时无法保存命名设置。');
  }

  function loadPreview(torrent: Torrent) {
    void action.run(async () => {
      const result = await workflowWrite<NamingPreview>('/naming/preview', 'POST', { hash: torrent.hash }, '暂时无法生成命名预览。');
      setPreview({ torrent, result });
    }, '暂时无法生成命名预览。');
  }

  function apply() {
    if (!preview?.result.changes.length) return;
    void action.run(async () => {
      const result = await workflowWrite<TaskId>('/naming', 'POST', { hash: preview.torrent.hash }, '暂时无法提交命名任务。');
      setTaskId(result.id);
      setConfirm(false);
      setPreview(undefined);
    }, '暂时无法提交命名任务。');
  }

  const names = [...new Set([...settings.data?.namingCategories ?? [], ...categories.data?.items.map((item) => item.name) ?? []])];
  return (
    <div className="workflow-stack">
      <section className="setup-panel workflow-panel" aria-labelledby="naming-settings">
        <h2 id="naming-settings">自动命名分类</h2>
        <Failure error={settings.error} retry={settings.reload} />
        <Failure error={categories.error} retry={categories.reload} />
        <Failure error={save.error} />
        {settings.data && <Form key={JSON.stringify(settings.data.namingCategories)} layout="vertical" initialValues={settings.data} onFinish={saveCategories}>
          <Form.Item name="namingCategories" label="qBittorrent 分类">
            <Select mode="multiple" placeholder="选择应用自动命名的分类" options={names.map((name) => ({ value: name }))} loading={categories.loading} />
          </Form.Item>
          <Button htmlType="submit" type="primary" loading={save.busy || settings.loading} disabled={Boolean(settings.error || categories.error)}>保存分类</Button>
        </Form>}
      </section>
      <section className="setup-panel workflow-panel" aria-labelledby="torrent-list">
        <Flex align="center" justify="space-between" wrap gap="small">
          <h2 id="torrent-list">种子列表</h2>
          <Button onClick={torrents.reload} loading={torrents.loading}>刷新</Button>
        </Flex>
        <Failure error={torrents.error} retry={torrents.reload} />
        <Failure error={!preview ? action.error : undefined} />
        <TaskNotice id={taskId} />
        <Table<Torrent> rowKey="hash" scroll={{ x: 680 }} size="small" dataSource={torrents.data?.items} loading={torrents.loading}
          pagination={{ current: page, pageSize, total: torrents.data?.total, onChange: setPage, showSizeChanger: false }} columns={[
            { title: '种子', dataIndex: 'name' }, { title: '分类', dataIndex: 'category', render: (value) => value || '—' },
            { title: '状态', dataIndex: 'state' }, { title: '添加时间', dataIndex: 'addedAt', render: formatTime },
            { title: '操作', key: 'actions', render: (_, row) => <Button type="link" disabled={action.busy} onClick={() => loadPreview(row)}>预览命名</Button> },
          ]} />
      </section>
      <Modal title="命名预览" width={850} open={Boolean(preview)} onCancel={() => { if (!action.busy) setPreview(undefined); }}
        footer={<Flex gap="small" justify="end">
          <Button disabled={action.busy} onClick={() => setPreview(undefined)}>关闭</Button>
          <Button type="primary" disabled={!preview?.result.changes.length} onClick={() => setConfirm(true)}>继续应用</Button>
        </Flex>}>
        {preview && <Flex vertical gap="middle">
          <p className="workflow-long">{preview.torrent.name}</p>
          {preview.result.skipped !== undefined && <Alert type="info" showIcon title={`已跳过 ${preview.result.skipped} 个文件`} />}
          <Table<NamingPreview['changes'][number]> size="small" rowKey="index" dataSource={preview.result.changes} pagination={{ pageSize: 10, showSizeChanger: false }}
            locale={{ emptyText: '没有需要重命名的文件' }} scroll={{ x: 520 }} columns={[
              { title: '当前文件名', dataIndex: 'from' }, { title: '拟用文件名', dataIndex: 'to' },
            ]} />
        </Flex>}
      </Modal>
      <Modal title="确认应用命名" open={confirm} okText="提交命名" cancelText="取消" confirmLoading={action.busy}
        onCancel={() => { if (!action.busy) setConfirm(false); }} onOk={apply}>
        {preview && <p>将对「{preview.torrent.name}」提交重命名任务，预览包含 {preview.result.changes.length} 个文件。</p>}
        <Failure error={action.error} />
      </Modal>
    </div>
  );
}
