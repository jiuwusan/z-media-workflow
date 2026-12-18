import type { QBittorrentQueueFile } from '../model/rss-download-queue.model';
import { hasExpectedFilePriorities } from './rss-download-files';

type Review = { status: 'verified' | 'waiting' | 'review'; reason: string };

/** 回读文件优先级和进度，确认整季任务所选文件均已下载完成。 */
export function reviewSeasonCompletion(chosen: number[] | null, files: QBittorrentQueueFile[], manual = false): Review {
  if (!files.length) return { status: 'waiting', reason: '等待可核对的整季文件清单' };
  const matches = chosen?.length && (manual
    ? chosen.every(index => files.filter(file => file.index === index && file.priority > 0).length === 1)
    : hasExpectedFilePriorities(files, chosen));
  if (!matches || !chosen) return { status: 'review', reason: '整季文件优先级与已记录的文件选择不一致' };
  const selected = files.filter(file => chosen.includes(file.index));
  if (selected.some(file => file.progress !== 1)) return { status: 'waiting', reason: '等待整季已选文件全部下载完成' };
  return { status: 'verified', reason: '整季已选文件全部下载完成' };
}

/** 归一化 qBittorrent 路径，无法确认的路径不参与自动删除。 */
function storagePath(input: string | null | undefined): string | null {
  if (!input || /[\u0000-\u001f\u007f]/u.test(input) || input.split(/[/\\]/u).some(part => part === '.' || part === '..')) return null;
  const windows = /^[a-z]:[/\\]/iu.test(input) || /^[/\\]{2}[^/\\]+[/\\][^/\\]+/u.test(input);
  if (windows) {
    if (input.split(/[/\\]/u).some(part => /[. ]$/u.test(part))) return null;
    const slash = input.replace(/\\/g, '/');
    const unc = slash.startsWith('//');
    return (unc ? '/' : '') + slash.replace(/\/+/gu, '/').replace(/\/+$/u, '').normalize('NFC').toLowerCase();
  }
  if (!/^\/[^/]/u.test(input) || input.includes('\\')) return null;
  return input.replace(/\/+/gu, '/').replace(/\/+$/u, '').normalize('NFC');
}

/** 文件或目录相等、包含，或路径无法核对时视为不能安全清理。 */
export function storageOverlaps(left: string | null | undefined, right: string | null | undefined): boolean {
  const first = storagePath(left);
  const second = storagePath(right);
  const style = (path: string) => path.startsWith('//') ? 'unc' : path.startsWith('/') ? 'posix' : 'drive';
  if (!first || !second || style(first) !== style(second)) return true;
  return first === second || first.startsWith(second + '/') || second.startsWith(first + '/');
}

/** 要求任务内容位于独立的保存子路径，避免删除共用保存目录。 */
export function hasOwnContentPath(content: string | null | undefined, save: string | null | undefined): boolean {
  const root = storagePath(content);
  const parent = storagePath(save);
  return Boolean(root && parent && root.startsWith(parent + '/'));
}

/** 用 qBittorrent 的保存目录和相对文件名重建可核对的路径。 */
export function torrentStoragePaths(save: string | null | undefined, files: QBittorrentQueueFile[]): string[] | null {
  const root = storagePath(save);
  if (!root || !files.length) return null;
  const paths = files.map(file => {
    const name = file.name.replace(/\\/g, '/');
    return name.startsWith('/') || /^[a-z]:/iu.test(name) ? null : storagePath(root + '/' + name);
  });
  return paths.every((path): path is string => path !== null) ? paths : null;
}
