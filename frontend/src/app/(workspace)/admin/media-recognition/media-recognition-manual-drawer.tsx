'use client';

import { CheckOutlined, PictureOutlined, SearchOutlined } from '@ant-design/icons';
import { Alert, Button, Drawer, Empty, Form, Input, InputNumber, Space } from 'antd';
import Image from 'next/image';
import { useEffect, useId, useState } from 'react';
import { failureText, recognitionRequest } from './media-recognition-api';
import type { ManualRecognitionFields, ManualRecognitionSearch } from './media-recognition-api';
import styles from './media-recognition.module.css';

/** 显示候选 2:3 海报，区分缺少海报与海报加载失败两种占位提示。 */
function CandidatePoster({ src }: { src?: string | null }) {
  const [failed, setFailed] = useState(false);
  if (!src || failed) {
    return (
      <span className={styles.manualPosterFallback} aria-hidden="true">
        <PictureOutlined />
        <span>{src ? '海报加载失败' : '暂无海报'}</span>
      </span>
    );
  }
  return (
    <Image
      className={styles.manualPoster}
      src={src}
      alt=""
      width={180}
      height={270}
      unoptimized
      loading="lazy"
      referrerPolicy="no-referrer"
      onError={() => setFailed(true)}
    />
  );
}

/** 为一条待重试记录编辑搜索条件并确认 Jellyfin 候选。 */
export function ManualRecognitionDrawer({ route, sourceName, onClose, onQueued }: {
  route: string;
  sourceName: string | null;
  onClose: () => void;
  onQueued: () => void;
}) {
  const nameId = useId();
  const yearId = useId();
  const [name, setName] = useState('');
  const [year, setYear] = useState<number | null>(null);
  const [defaults, setDefaults] = useState<ManualRecognitionFields>();
  const [result, setResult] = useState<ManualRecognitionSearch>();
  const [candidateIndex, setCandidateIndex] = useState<number>();
  const [loading, setLoading] = useState(true);
  const [searching, setSearching] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [error, setError] = useState('');
  const busy = loading || searching || confirming;
  const alternateName = name === defaults?.nameEn ? defaults?.name : defaults?.nameEn;

  useEffect(() => {
    const controller = new AbortController();
    recognitionRequest<ManualRecognitionFields>(route, { signal: controller.signal }).then(fields => {
      if (!fields || controller.signal.aborted) return;
      setDefaults(fields);
      setName(fields.name ?? '');
      setYear(fields.year);
    }).catch(error => {
      if (!controller.signal.aborted) setError(failureText(error));
    }).finally(() => {
      if (!controller.signal.aborted) setLoading(false);
    });
    return () => controller.abort();
  }, [route]);

  /** 修改查询条件后清空当前候选及选择。 */
  function clearSearch() {
    setResult(undefined);
    setCandidateIndex(undefined);
    setError('');
  }

  /** 读取这一组查询条件对应的候选。 */
  async function search() {
    if (busy || !name.trim()) return;
    clearSearch();
    setSearching(true);
    try {
      const candidates = await recognitionRequest<ManualRecognitionSearch>(route + '/search', {
        method: 'POST', body: { name: name.trim(), year },
      });
      if (candidates) setResult(candidates);
    } catch (error) { setError(failureText(error)); }
    finally { setSearching(false); }
  }

  /** 工具箱接收候选后关闭抽屉，后台处理进度由记录列表展示。 */
  async function confirm() {
    if (busy || !result?.searchId || candidateIndex === undefined) return;
    setConfirming(true);
    setError('');
    try {
      const response = await recognitionRequest<{ status: 'processing' }>(route + '/confirm', {
        method: 'POST', body: { searchId: result.searchId, candidateIndex },
      });
      if (response?.status === 'processing') onQueued();
    } catch (error) { setError(failureText(error)); }
    finally { setConfirming(false); }
  }

  const selectedCandidate = candidateIndex !== undefined ? result?.items[candidateIndex] : undefined;
  const selectedIds = selectedCandidate
    ? Object.entries(selectedCandidate.providerIds).map(([provider, id]) => `${provider} ${id}`).join(' · ')
    : '';

  return <Drawer open title="手动识别" size="min(620px, 100vw)" onClose={() => { if (!confirming) onClose(); }}
    focusable={{ trap: true, focusTriggerAfterClose: true }}
    footer={<div className={styles.manualFooter}>
      <div className={styles.manualFooterSummary} title={selectedCandidate ? `${selectedCandidate.name}${selectedCandidate.year !== null ? ` · ${selectedCandidate.year}` : ''}${selectedIds ? ` · ${selectedIds}` : ''}` : undefined}>
        {selectedCandidate ? `已选：${selectedCandidate.name}${selectedCandidate.year !== null ? ` · ${selectedCandidate.year}` : ''}` : '请选择一项候选后确认'}
      </div>
      <Space>
        <Button onClick={onClose} disabled={confirming}>取消</Button>
        <Button type="primary" loading={confirming} disabled={busy || !result?.searchId || candidateIndex === undefined}
          onClick={() => void confirm()}>确认识别</Button>
      </Space>
    </div>}>
    {sourceName && <p className={styles.manualSource}>{sourceName}</p>}
    <Form layout="vertical" className={styles.manualForm} disabled={busy} onFinish={search}>
      <div className={styles.manualSearchRow}>
        <Form.Item
          className={styles.manualNameField}
          label={
            <span className={styles.manualLabelRow}>
              <span>片名</span>
              {alternateName && alternateName !== name && (
                <Button type="link" size="small" className={styles.manualSwitchName} onClick={() => {
                  setName(alternateName);
                  clearSearch();
                }}>{name === defaults?.nameEn ? '使用默认片名' : '使用英文名'}</Button>
              )}
            </span>
          }
          htmlFor={nameId}
          required
        >
          <Input id={nameId} value={name} maxLength={255} placeholder="输入片名或番号" onChange={event => {
            setName(event.target.value);
            clearSearch();
          }} />
        </Form.Item>
        <Form.Item className={styles.manualYearField} label="年份" htmlFor={yearId}>
          <InputNumber id={yearId} className={styles.manualYearInput} value={year} min={1800} max={2199} precision={0} placeholder="可留空"
            onChange={value => { setYear(value); clearSearch(); }} />
        </Form.Item>
        <Button className={styles.manualSearchButton} htmlType="submit" icon={<SearchOutlined />} loading={searching} disabled={!name.trim() || busy}>查找候选</Button>
      </div>
    </Form>
    {error && <Alert className={styles.manualFeedback} type="error" showIcon title={error} />}
    {result && (result.items.length ? (
      <>
        <p className={styles.manualResultBar}>共找到 {result.items.length} 个候选，点击卡片选择</p>
        <div className={styles.manualCandidates} role="radiogroup" aria-label="识别候选">
          {result.items.map((candidate, index) => {
            const posterUrl = candidate.posterUrl ?? null;
            const providerText = Object.entries(candidate.providerIds).map(([provider, id]) => `${provider} ${id}`).join(' · ');
            const selected = candidateIndex === index;
            return (
              <button
                key={index}
                type="button"
                role="radio"
                aria-checked={selected}
                disabled={confirming}
                className={styles.manualCard}
                onClick={() => setCandidateIndex(index)}
              >
                <span className={styles.manualPosterBox}>
                  <CandidatePoster key={posterUrl ?? index} src={posterUrl} />
                  {candidate.year !== null && <span className={styles.manualYearBadge}>{candidate.year}</span>}
                  <span className={styles.manualCheck} aria-hidden="true"><CheckOutlined /></span>
                </span>
                <span className={styles.manualCardMeta}>
                  <strong title={candidate.name}>{candidate.name}</strong>
                  <span title={providerText}>{providerText}</span>
                </span>
              </button>
            );
          })}
        </div>
      </>
    ) : <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="未找到候选，可修改片名或年份后重试" />)}
  </Drawer>;
}
