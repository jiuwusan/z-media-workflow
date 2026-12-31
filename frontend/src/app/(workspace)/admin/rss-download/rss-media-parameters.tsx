'use client';

import { Button, Empty, Tag } from 'antd';
import { downloadSpecs } from './rss-download-api';
import type { DownloadOption } from './rss-download-api';
import styles from './rss-downloads.module.css';

/** 按类别只读展示全局媒体技术参数字典，并提供标题识别测试与自动收录入口。 */
export function RssMediaParameters({
  options,
  onInspect,
}: {
  options: DownloadOption[];
  onInspect: () => void;
}) {
  return (
    <>
      <div className={styles.parameterToolbar}>
        <p>
          系统在识别 RSS 标题时自动收录新发现的技术参数；各下载规则通过下拉多选标签的保存先后顺序决定版本择优优先级，此处仅作只读查阅。
        </p>
        <Button onClick={onInspect}>识别标题</Button>
      </div>
      {!options.length ? (
        <div className={styles.parameterEmptyState}>
          <Empty description="暂无媒体参数，可从现有订阅标题中自动识别提取">
            <Button type="primary" onClick={onInspect}>立即识别标题</Button>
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
                  <div className={styles.parameterTagList}>
                    {entries.map(option => (
                      <Tag key={option.value} className={styles.parameterReadonlyTag}>
                        {option.displayName}
                      </Tag>
                    ))}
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
