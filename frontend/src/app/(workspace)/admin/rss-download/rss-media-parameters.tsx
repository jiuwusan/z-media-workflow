'use client';

import { SaveOutlined } from '@ant-design/icons';
import { Button, Empty, InputNumber, Space, Tag } from 'antd';
import { downloadSpecs } from './rss-download-api';
import type { DownloadOption, DownloadPreferenceInput } from './rss-download-api';
import styles from './rss-downloads.module.css';

type ParameterEdit = { priority?: number | null };
export type ParameterEdits = Record<string, ParameterEdit>;

/** 按类别和值区分技术参数。 */
export function parameterKey(option: DownloadOption): string {
  return JSON.stringify([option.category, option.value]);
}

/** 提取已修改的全局技术参数优先级列表，供全局保存使用。 */
export function parameterPriorities(
  options: DownloadOption[],
  edits: ParameterEdits,
): NonNullable<DownloadPreferenceInput['priorities']> {
  const priorities: NonNullable<DownloadPreferenceInput['priorities']> = [];
  for (const option of options) {
    const edit = edits[parameterKey(option)];
    if (edit?.priority != null && edit.priority !== option.priority) {
      priorities.push({ category: option.category, value: option.value, priority: edit.priority });
    }
  }
  return priorities;
}

/** 在同一页按类别展示全局技术参数字典，专职维护多版本择优优先级与标题识别收录。 */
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
        <p>
          {invalidPriority
            ? '请填写所有已修改的优先级数值。'
            : '数字越小越优先，同作品多版本择优统一按此全局优先级比较；各规则允许的参数范围请在「下载规则」中按规则勾选。'}
        </p>
        <Space wrap>
          <Button onClick={onInspect} disabled={saving}>识别标题</Button>
          <Button
            type="primary"
            icon={<SaveOutlined aria-hidden="true" />}
            loading={saving}
            onClick={onSave}
            disabled={invalidPriority || !Object.keys(edits).length}
          >
            保存优先级
          </Button>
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
            return (
              <section key={category} className={styles.parameterGroup} aria-label={label}>
                <div className={styles.parameterGroupHeader} data-empty={entries.length === 0}>
                  <h3>{label}</h3>
                  {entries.length > 0 ? (
                    <Tag color="processing">共 {entries.length} 项</Tag>
                  ) : (
                    <span className={styles.parameterEmpty}>暂无参数</span>
                  )}
                </div>
                {entries.length > 0 && (
                  <div className={styles.parameterItems}>
                    {entries.map(option => {
                      const key = parameterKey(option);
                      const editedPriority = edits[key]?.priority;
                      const priority = editedPriority === undefined ? option.priority : editedPriority;
                      return (
                        <div key={key} className={styles.parameterItem} data-enabled="true">
                          <span className={styles.parameterName}>{option.displayName}</span>
                          <div className={styles.parameterControls}>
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
