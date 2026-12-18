'use client';

import { Drawer, Empty } from 'antd';
import DOMPurify from 'dompurify';
import styles from './rss.module.css';

export type ArticlePreviewData = { title: string; source: string; html: string };

/** 清理上游 HTML，保留正文格式和 HTTPS 图片。 */
export function cleanDescription(description?: string): string {
  if (typeof description !== 'string' || !description.trim() || !DOMPurify.isSupported) return '';
  const body = DOMPurify.sanitize(description, {
    RETURN_DOM: true,
    ALLOWED_TAGS: [
      'a', 'p', 'div', 'span', 'font', 'br', 'hr', 'b', 'strong', 'i', 'em', 'u', 's',
      'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'blockquote', 'pre', 'code', 'ul', 'ol', 'li',
      'fieldset', 'legend', 'figure', 'figcaption', 'img', 'table', 'caption',
      'thead', 'tbody', 'tfoot', 'tr', 'th', 'td',
    ],
    ALLOWED_ATTR: ['src', 'alt', 'title', 'colspan', 'rowspan'],
    ALLOWED_URI_REGEXP: /^https:\/\//i,
    ALLOW_ARIA_ATTR: false,
    ALLOW_DATA_ATTR: false,
  });
  if (!body) return '';
  for (const image of body.querySelectorAll('img')) {
    if (!/^https:\/\//i.test(image.getAttribute('src') ?? '')) {
      image.replaceWith(image.alt);
      continue;
    }
    image.loading = 'lazy';
    image.referrerPolicy = 'no-referrer';
  }
  return body.textContent?.trim() || body.querySelector('img') ? body.innerHTML : '';
}

/** 在当前页面展示已清理的文章正文。 */
export function ArticlePreview({ article, onClose }: { article: ArticlePreviewData | undefined; onClose: () => void }) {
  return (
    <Drawer title="文章预览" placement="right" size="min(760px, 100vw)" open={Boolean(article)} onClose={onClose}>
      {article && (
        <article className={styles.preview}>
          <header>
            <h2>{article.title}</h2>
            <p>{article.source}</p>
          </header>
          {article.html
            ? <div className={styles.previewBody} dangerouslySetInnerHTML={{ __html: article.html }} />
            : <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="暂无正文" />}
        </article>
      )}
    </Drawer>
  );
}
