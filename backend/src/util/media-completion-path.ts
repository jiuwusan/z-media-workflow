import { posix } from 'node:path';
import type { RecognitionLibrary } from '../model/media-recognition.model';

/** 统一分隔符和末尾斜杠，Windows 路径按不区分大小写比较。 */
function normalized(path: string): string {
  const raw = path.trim().replaceAll('\\', '/');
  const unix = posix.normalize(raw).replace(/\/+$/u, '') || '/';
  return /^[a-z]:/iu.test(raw) || raw.startsWith('//') ? unix.toLowerCase() : unix;
}

/** 只允许路径相等或目录段包含，避免误匹配同名前缀目录。 */
export function mediaPathContains(root: string, path: string): boolean {
  if (!root.trim() || !path.trim()) return false;
  const prefix = normalized(root);
  const target = normalized(path);
  return prefix === target || target.startsWith(prefix === '/' ? '/' : prefix + '/');
}

/** 从所有库目录中找到唯一最具体的匹配库。 */
export function libraryForSavePath(libraries: RecognitionLibrary[], savePath: string): RecognitionLibrary | undefined {
  const matches = libraries.flatMap(library => library.locations.filter(root => mediaPathContains(root, savePath))
    .map(root => ({ library, length: normalized(root).length })));
  const longest = Math.max(...matches.map(match => match.length));
  const selected = new Map(matches.filter(match => match.length === longest).map(match => [match.library.id, match.library]));
  return selected.size === 1 ? selected.values().next().value : undefined;
}

/** 内容仍显示临时目录时，用内容末级名称在最终保存目录中定位。 */
export function completedContentPath(savePath: string, contentPath: string): string | null {
  if (!contentPath.trim() || normalized(contentPath) === normalized(savePath)) return null;
  return mediaPathContains(savePath, contentPath) ? contentPath : savePath.replace(/[\\/]+$/u, '') + '/' + posix.basename(normalized(contentPath));
}

/** 文件与对应作品目录可以相等或互相包含。 */
export function relatedMediaPath(contentPath: string, mediaPath: string | null): boolean {
  return mediaPath !== null && (mediaPathContains(contentPath, mediaPath) || mediaPathContains(mediaPath, contentPath));
}
