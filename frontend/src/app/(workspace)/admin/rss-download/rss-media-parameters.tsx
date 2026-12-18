'use client';

import { SaveOutlined } from '@ant-design/icons';
import { Button, Empty, InputNumber, Space, Switch, Tag } from 'antd';
import { downloadSpecs } from './rss-download-api';
import type { DownloadOption, DownloadPreferenceInput } from './rss-download-api';
import styles from './rss-downloads.module.css';

type ParameterEdit = { enabled?: boolean; priority?: number | null };
export type ParameterEdits = Record<string, ParameterEdit>;

/** 按类别和值区分技术参数。 */
export function parameterKey(option: DownloadOption): string {
  return JSON.stringify([option.category, option.value]);
}

/** 合并参数草稿，供独立保存和只读预览使用。 */
export function parameterPreferences(options: DownloadOption[], edits: ParameterEdits) {
  const selected: DownloadPreferenceInput['selected'] = {};
  const priorities: NonNullable<DownloadPreferenceInput['priorities']> = [];
  for (const option of options) {
    const edit = edits[parameterKey(option)];
    if (edit?.enabled ?? option.enabled) (selected[option.category] ??= []).push(option.value);
    if (edit?.priority != null && edit.priority !== option.priority) {
      priorities.push({ category: option.category, value: option.value, priority: edit.priority });
    }
  }
  return { selected, priorities };
}

/** 在同一页按类展开字典，支持跨分类编辑并统一保存。 */
export function RssMediaParameters({ options, edits, saving, onEdit, onSave, onInspect }: {
  options: DownloadOption[];
  edits: ParameterEdits;
  saving: boolean;
  onEdit: (option: DownloadOption, change: ParameterEdit) => void;
  onSave: () => void;
  onInspect: () => void;
}) {
  const invalidPriority = Object.values(edits).some(edit => edit.priority === null);
  return (
    <>
      <div className={styles.parameterToolbar}>
        <p>{invalidPriority ? '请填写所有已修改的优先级。' : '数字越小越优先，只有启用的参数参与下载筛选。'}</p>
        <Space wrap>
          <Button onClick={onInspect} disabled={saving}>识别标题</Button>
          <Button type="primary" icon={<SaveOutlined />} loading={saving} onClick={onSave}
            disabled={invalidPriority || !Object.keys(edits).length}>保存参数</Button>
        </Space>
      </div>
      {!options.length ? (
        <div className={styles.parameterEmptyState}>
          <Empty description="暂无媒体参数，可从现有订阅标题中自动识别提取">
            <Button type="primary" onClick={onInspect} disabled={saving}>立即识别标题</Button>
          </Empty>
        </div>
      ) : (
        <div className={styles.parameterGroups}>
          {downloadSpecs.map(([category, label]) => {
            const entries = options.filter(option => option.category === category);
            const enabledCount = entries.filter(option => edits[parameterKey(option)]?.enabled ?? option.enabled).length;
            return (
              <section key={category} className={styles.parameterGroup} aria-label={label}>
                <div className={styles.parameterGroupHeader} data-empty={entries.length === 0}>
                  <h3>{label}</h3>
                  {entries.length > 0 ? (
                    <Tag bordered={false} color={enabledCount > 0 ? 'processing' : 'default'}>
                      已启用 {enabledCount} / {entries.length}
                    </Tag>
                  ) : (
                    <span className={styles.parameterEmpty}>暂无参数</span>
                  )}
                </div>
                {entries.length > 0 && (
                  <div className={styles.parameterItems}>
                    {entries.map(option => {
                      const key = parameterKey(option);
                      const enabled = edits[key]?.enabled ?? option.enabled;
                      const editedPriority = edits[key]?.priority;
                      const priority = editedPriority === undefined ? option.priority : editedPriority;
                      return (
                        <div key={key} className={styles.parameterItem} data-enabled={enabled}>
                          <span className={styles.parameterName}>{option.displayName}</span>
                          <div className={styles.parameterControls}>
                            <Switch
                              size="small"
                              aria-label={'启用 ' + option.displayName}
                              disabled={saving}
                              checked={enabled}
                              onChange={next => onEdit(option, { enabled: next })}
                            />
                            <InputNumber
                              size="small"
                              aria-label={option.displayName + ' 的优先级'}
                              className={styles.number}
                              value={priority}
                              status={editedPriority === null ? 'error' : undefined}
                              min={0}
                              max={2147483647}
                              precision={0}
                              disabled={saving}
                              onChange={next => onEdit(option, { priority: next })}
                            />
                          </div>
                        </div>
                      );
                    })}
                  </div>
                )}
              </section>
            );
          })}
        </div>
      )}
    </>
  );
}
