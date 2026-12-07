'use client';

import { Alert, Button, Drawer, Empty, Flex, Modal, Pagination, Select, Spin, Table, Tag } from 'antd';
import Image from 'next/image';
import { useState } from 'react';
import {
  mediaPath, mediaTypes, pageSize, selectOptions, withQuery, workflowWrite,
  type Candidate, type Media, type MediaLibrary, type PageResult, type TaskId,
} from './data';
import { useWorkflowAction, useWorkflowRead } from './hooks';
import { CandidatePicker, Failure, SearchText, TaskNotice, type CandidateIdentity } from './shared';

const sortOptions = selectOptions({ newest: '最新加入', oldest: '最早加入', name: '标题', year: '年份' });
const recognitionLimit = 100;

export function MediaBrowser({ recognition = false }: { recognition?: boolean }) {
  const [page, setPage] = useState(1);
  const [libraryId, setLibraryId] = useState<string>();
  const [type, setType] = useState<string>();
  const [search, setSearch] = useState('');
  const [sort, setSort] = useState('newest');
  const [selection, setSelection] = useState<React.Key[]>([]);
  const [scope, setScope] = useState<'selected' | 'library'>('selected');
  const [confirm, setConfirm] = useState(false);
  const [taskId, setTaskId] = useState<string>();
  const [correction, setCorrection] = useState<Media>();
  const libraries = useWorkflowRead<{ items: MediaLibrary[] }>('/libraries', '暂时无法读取媒体库。');
  const media = useWorkflowRead<PageResult<Media>>(withQuery('/library', { page, limit: pageSize, libraryId, type, search, sort, pending: recognition ? 'true' : undefined }), '暂时无法读取媒体。');
  const action = useWorkflowAction();

  const selectedTooMany = scope === 'selected' && selection.length > recognitionLimit;
  const canStart = !media.loading && !media.error && (scope === 'selected' ? selection.length > 0 && !selectedTooMany : Boolean(libraryId));
  const libraryName = libraries.data?.items.find((library) => library.id === libraryId)?.name;
  const scopeLabel = scope === 'selected' ? `选中的 ${selection.length} 项媒体` : `「${libraryName ?? '当前媒体库'}」的全部待识别媒体`;

  function resetScopeFilter() {
    setPage(1);
    setSelection([]);
  }

  function startRecognition(mode: 'preview' | 'apply') {
    if (!canStart) return;
    void action.run(async () => {
      const scopeFields = scope === 'selected' ? { ids: selection.map(String), libraryId } : { libraryId };
      const result = await workflowWrite<TaskId>('/recognition', 'POST', { mode, ...scopeFields }, '暂时无法提交识别任务。');
      setTaskId(result.id);
      setConfirm(false);
    }, '暂时无法提交识别任务。');
  }

  return (
    <section className="setup-panel workflow-panel" aria-label={recognition ? '待识别媒体' : '媒体列表'}>
      <Flex gap="small" wrap className="workflow-toolbar">
        <Select aria-label="媒体库" placeholder="所有媒体库" className="workflow-filter" value={libraryId} allowClear loading={libraries.loading}
          options={libraries.data?.items.map((library) => ({ value: library.id, label: library.name }))}
          onChange={(value) => { setLibraryId(value); resetScopeFilter(); }} />
        <Select aria-label="媒体类型" placeholder="所有类型" className="workflow-filter" value={type} allowClear options={selectOptions(mediaTypes)}
          onChange={(value) => { setType(value); resetScopeFilter(); }} />
        <Select aria-label="排序" className="workflow-filter" value={sort} options={sortOptions} onChange={(value) => { setSort(value); setPage(1); }} />
        <div className="workflow-search"><SearchText value={search} onSearch={(value) => { setSearch(value); resetScopeFilter(); }} /></div>
        <Button onClick={() => { media.reload(); if (libraries.error) libraries.reload(); }} loading={media.loading}>刷新</Button>
      </Flex>
      <Failure error={libraries.error} retry={libraries.reload} />
      <Failure error={media.error} retry={media.reload} />
      <Failure error={action.error} />
      <TaskNotice id={taskId} />
      {recognition && (
        <>
          <Flex gap="small" wrap align="center">
            <Select aria-label="识别范围" className="workflow-filter" value={scope} onChange={setScope} options={[
              { value: 'selected', label: `选中条目（${selection.length}）` }, { value: 'library', label: '所选媒体库的全部待识别项' },
            ]} />
            <Button disabled={!canStart} loading={action.busy} onClick={() => startRecognition('preview')}>预览识别</Button>
            <Button type="primary" disabled={!canStart} loading={action.busy} onClick={() => setConfirm(true)}>识别并应用</Button>
          </Flex>
          {scope === 'library' && <Alert type="info" showIcon title={libraryId ? '整库识别范围以媒体库为准，包含当前筛选之外的待识别媒体。' : '请选择要识别的媒体库。'} />}
          {selectedTooMany && <Alert type="warning" showIcon title={`每次最多选择 ${recognitionLimit} 个条目。`} />}
        </>
      )}
      {recognition ? <Table<Media> rowKey="id" size="small" scroll={{ x: 650 }} dataSource={media.data?.items} loading={media.loading}
        rowSelection={{ selectedRowKeys: selection, onChange: setSelection, preserveSelectedRowKeys: true }}
        pagination={{ current: page, pageSize, total: media.data?.total, showSizeChanger: false, onChange: setPage }}
        columns={[
          { title: '媒体', dataIndex: 'title', width: '37%' },
          { title: '类型', dataIndex: 'type', render: (_, row) => <Tag>{mediaTypes[row.type] ?? row.type}</Tag> },
          { title: '年份', dataIndex: 'year', render: (year) => year ?? '—' },
          { title: '文件名', dataIndex: 'fileName', render: (name) => name ?? '—' },
        ]} /> : <>
          <Spin spinning={media.loading}>
            {media.data?.items.length ? (
              <ul className="workflow-library-grid">
                {media.data.items.map((item) => <MediaCard key={item.id} media={item} onCorrect={() => setCorrection(item)} />)}
              </ul>
            ) : !media.error && !media.loading && <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="没有找到媒体" />}
          </Spin>
          {!!media.data?.total && <Pagination current={page} pageSize={pageSize} total={media.data.total} onChange={setPage} showSizeChanger={false} />}
        </>}
      <Modal title="识别并应用" open={confirm} okText="提交识别" cancelText="取消" confirmLoading={action.busy}
        onCancel={() => { if (!action.busy) setConfirm(false); }} onOk={() => startRecognition('apply')}>
        <p>识别{scopeLabel}。置信度较高的结果将写入 Jellyfin，其余结果可在任务管理中人工确认。</p>
        <Failure error={action.error} />
      </Modal>
      <Drawer title={correction ? `纠正元数据 · ${correction.title}` : '纠正元数据'} open={Boolean(correction)} onClose={() => setCorrection(undefined)} size="min(100%, 46rem)">
        {correction && <MetadataCorrection key={correction.id} media={correction} onTask={(id) => { setTaskId(id); setCorrection(undefined); media.reload(); }} />}
      </Drawer>
    </section>
  );
}

function MediaCard({ media, onCorrect }: { media: Media; onCorrect: () => void }) {
  const [imageFailed, setImageFailed] = useState(false);
  return (
    <li className="workflow-media-card">
      <div className="workflow-poster">
        {media.hasImage && !imageFailed ? (
          <Image unoptimized fill sizes="(max-width: 740px) 50vw, 200px" src={`/api/workflow${mediaPath(media.id)}/poster`} alt="" onError={() => setImageFailed(true)} />
        ) : <span>暂无海报</span>}
      </div>
      <div className="workflow-media-info">
        <h3>{media.title}</h3>
        <Flex gap="small" wrap align="center"><Tag>{mediaTypes[media.type]}</Tag>{media.year && <span>{media.year}</span>}</Flex>
        <Button size="small" onClick={onCorrect} aria-label={`纠正「${media.title}」的元数据`}>纠正元数据</Button>
      </div>
    </li>
  );
}

function MetadataCorrection({ media, onTask }: { media: Media; onTask: (id: string) => void }) {
  const action = useWorkflowAction();
  const [found, setFound] = useState<{ query: CandidateIdentity; candidates: Candidate[] }>();
  const [confirm, setConfirm] = useState<Candidate>();
  const initial = { title: media.title, year: media.year };
  function search(query: CandidateIdentity) {
    setFound(undefined);
    void action.run(async () => {
      const result = await workflowWrite<{ candidates: Candidate[] }>(`${mediaPath(media.id)}/search`, 'POST', query, '暂时无法搜索 Jellyfin 候选。');
      setFound({ query, candidates: result.candidates });
    }, '暂时无法搜索 Jellyfin 候选。');
  }
  function apply() {
    if (!found || !confirm || !found.candidates.some((candidate) => candidate.id === confirm.id)) return;
    void action.run(async () => {
      const result = await workflowWrite<TaskId>(`${mediaPath(media.id)}/apply`, 'POST', { ...found.query, candidateId: confirm.id }, '暂时无法提交媒体纠错。');
      onTask(result.id);
    }, '暂时无法提交媒体纠错。');
  }
  return (
    <Flex vertical gap="middle">
      <Failure error={action.error} />
      <CandidatePicker initial={initial} candidates={found?.candidates} busy={action.busy} onSearch={search} onSelect={setConfirm} />
      <Modal title="确认纠正元数据" open={Boolean(confirm)} okText="提交纠错" cancelText="取消" confirmLoading={action.busy}
        onCancel={() => { if (!action.busy) setConfirm(undefined); }} onOk={apply}>
        {confirm && <p>将「{media.title}」的 Jellyfin 元数据更新为「{confirm.title}{confirm.year ? `（${confirm.year}）` : ''}」。</p>}
        <Failure error={action.error} />
      </Modal>
    </Flex>
  );
}
