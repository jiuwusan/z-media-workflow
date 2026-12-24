import { In, MoreThan } from 'typeorm';
import type { FindOptionsWhere, Repository } from 'typeorm';
import type { QBittorrentQueueTorrent, RssQueuePhase } from '../model/rss-download-queue.model';
import type { RssDownloadStatus, RssMediaRecord } from '../model/rss-media-record.entity';

export const runnableRssStatuses: RssDownloadStatus[] = ['pending', 'submitting'];
export const startedRssStatuses: RssDownloadStatus[] = ['added', 'downloading', 'completed'];
export const activeRssStatuses: RssDownloadStatus[] = ['pending', 'submitting', 'added', 'downloading', 'needs_review'];

/** 使用下载记录 ID 生成临时标签，供添加确认和重启恢复使用。 */
export function temporaryRssTag(row: Pick<RssMediaRecord, 'id'>): string {
  return 'rss-' + row.id;
}

/** 还原 Redis 执行阶段，已提交但没有哈希的任务继续等待通知。 */
export function rssQueuePhase(row: Pick<RssMediaRecord, 'status' | 'torrentHash' | 'torrentFiles'>): RssQueuePhase {
  if (row.torrentFiles?.length) return 'starting';
  if (row.torrentHash) return 'files';
  return row.status === 'submitting' ? 'awaiting_add' : 'ready';
}

/** 仅在已有选集或任务已启动时接受订阅标签作为归属依据。 */
export function ownsRssTorrent(row: RssMediaRecord, torrent: QBittorrentQueueTorrent): boolean {
  if (row.torrentHash !== torrent.hash) return false;
  if (row.source === 'manual') return true;
  if (torrent.tags.includes(temporaryRssTag(row))) return true;
  const tag = row.rssName?.trim();
  return Boolean(tag && torrent.tags.includes(tag) && (row.torrentFiles?.length
    || startedRssStatuses.includes(row.status)));
}

/** 按创建时间和 UUID 分批读取指定状态，允许同毫秒创建多条记录。 */
export async function* rssRecordPages(repository: Repository<RssMediaRecord>, statuses: RssDownloadStatus[], limit = 100) {
  const scope = { status: In(statuses) };
  let after: RssMediaRecord | undefined;
  for (;;) {
    const where: FindOptionsWhere<RssMediaRecord>[] = after
      ? [{ ...scope, createdAt: MoreThan(after.createdAt) }, { ...scope, createdAt: after.createdAt, id: MoreThan(after.id) }]
      : [scope];
    const page = await repository.find({ where, order: { createdAt: 'ASC', id: 'ASC' }, take: limit });
    if (!page.length) return;
    yield page;
    if (page.length < limit) return;
    after = page[page.length - 1];
  }
}
