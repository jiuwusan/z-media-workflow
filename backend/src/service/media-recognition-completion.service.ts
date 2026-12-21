import { ConflictException, Injectable, Logger, ServiceUnavailableException } from '@nestjs/common';
import type { OnApplicationBootstrap, OnApplicationShutdown } from '@nestjs/common';
import type { JellyfinMedia, MediaCompletionJob, RecognitionLibrary } from '../model/media-recognition.model';
import { RssMediaRecord } from '../model/rss-media-record.entity';
import { completedContentPath, libraryForSavePath, mediaPathContains, relatedMediaPath } from '../util/media-completion-path';
import { completionDoneKey, completionDueKey, completionHistoryKey, completionJobsKey, finishMediaCompletion, manualDueKey,
  nextMediaCompletion, scheduleMediaCompletion } from '../util/media-completion-queue';
import { DatabaseService } from './database.service';
import { JellyfinService } from './jellyfin.service';
import type { JellyfinClient } from './jellyfin.service';
import { MediaRecognitionService } from './media-recognition.service';
import { QBittorrentDownloadService } from './qbittorrent-download.service';
import { RedisService } from './redis.service';
import { WorkflowNotificationService } from './workflow-notification.service';

const queueKeys = [completionJobsKey, completionDueKey];
const pollMs = 2_000;
const retryMs = 15_000;
const maxAttempts = 5;
const pageSize = 50;

@Injectable()
export class MediaRecognitionCompletionService implements OnApplicationBootstrap, OnApplicationShutdown {
  private readonly logger = new Logger(MediaRecognitionCompletionService.name);
  private timer?: NodeJS.Timeout;
  private stopped = false;

  /** 复用共享连接、下载客户端和媒体识别任务。 */
  constructor(private readonly redis: RedisService, private readonly database: DatabaseService,
    private readonly qbittorrent: QBittorrentDownloadService, private readonly jellyfin: JellyfinService,
    private readonly recognition: MediaRecognitionService, private readonly alerts?: WorkflowNotificationService) {}

  /** 启动独立于 RSS 自动下载开关的媒体识别队列。 */
  onApplicationBootstrap(): void { this.schedule(); }

  /** 停止领取新任务，Redis 中的等待任务留待下次启动。 */
  onApplicationShutdown(): void { this.stopped = true; clearTimeout(this.timer); }

  /** 查询近期已结束的完成通知任务，包括未能关联媒体库的结果。 */
  async recent() {
    const entries = await this.redis.evaluate("return redis.call('LRANGE', KEYS[1], 0, 99)", [completionHistoryKey]) as string[];
    return { items: entries.map(entry => JSON.parse(entry) as unknown) };
  }

  /** 串行消费两类到期任务，优先尝试手动确认，再处理完成通知。 */
  async runOnce(): Promise<boolean> {
    const due = await this.redis.evaluate(`
      return redis.call('ZCOUNT', KEYS[1], '-inf', ARGV[1]) + redis.call('ZCOUNT', KEYS[2], '-inf', ARGV[1])
    `, [manualDueKey, completionDueKey], [String(Date.now())]);
    if (due === 0) return false;
    return await this.database.withAdvisoryLock(':media-recognition-completion', async () => {
      if (await this.recognition.runManualOnce()) return true;
      const raw = await this.redis.evaluate(nextMediaCompletion, queueKeys, [String(Date.now())]);
      if (typeof raw !== 'string') return false;
      const job = JSON.parse(raw) as MediaCompletionJob;
      try {
        if (job.checkAfter === undefined) await this.refresh(job);
        else await this.check(job);
      } catch (error) {
        if (error instanceof ConflictException) {
          await this.defer(job, Date.now() + retryMs);
          return true;
        }
        job.attempts++;
        const message = error instanceof ServiceUnavailableException ? error.message : '媒体完成通知处理暂不可用';
        if (job.attempts >= maxAttempts) await this.finish(job, 'failed', message);
        else await this.defer(job, Date.now() + retryMs);
      }
      return true;
    }) ?? false;
  }

  /** 按真实保存目录确定媒体库，只刷新目标库并保存首次可检查时间。 */
  private async refresh(job: MediaCompletionJob) {
    const qb = await this.qbittorrent.connect();
    const [torrent] = await qb.torrents({ hashes: job.torrentHash });
    if (torrent?.hash === job.torrentHash) {
      job.subject = torrent.name?.trim() || torrent.contentPath?.split(/[/\\]/u).filter(Boolean).at(-1);
    }
    if (!torrent || torrent.hash !== job.torrentHash || torrent.progress !== 1 || !torrent.savePath?.trim()) {
      throw new ServiceUnavailableException('尚未查到下载完成的任务或保存目录');
    }
    job.savePath = torrent.savePath;
    job.contentPath = torrent.contentPath;
    const client = await this.jellyfin.connect();
    const library = libraryForSavePath(await client.libraries(), torrent.savePath);
    if (!library) return this.finish(job, 'skipped', '种子保存目录没有唯一匹配的 Jellyfin 媒体库');
    job.libraryId = library.id;
    const target = torrent.contentPath ? completedContentPath(torrent.savePath, torrent.contentPath) : null;
    if (!target) throw new ServiceUnavailableException('尚未查到下载内容所在的具体文件或目录');
    job.contentPath = target;
    const { refreshWaitSeconds } = await this.recognition.settings();
    await client.refreshLibrary(library.id);
    const checkAfter = Date.now() + refreshWaitSeconds * 1000;
    const waiting = { ...job, libraryId: library.id, checkAfter, attempts: 0 };
    await this.defer(waiting, checkAfter);
    // 调度已经保存，状态展示失败不重新发出刷新请求。
    await this.recognition.markWaiting(waiting).catch(() => this.logger.warn('媒体检查等待状态暂未显示'));
  }

  /** 刷新后优先定位本次下载的作品，再复用该库的增量检查。 */
  private async check(job: MediaCompletionJob) {
    const { libraryId, contentPath } = job;
    if (!libraryId || !contentPath) return this.finish(job, 'failed', '完成任务缺少媒体库或内容路径');
    const latest = await this.recognition.latest(libraryId);
    if (latest?.id === job.id && latest.status === 'completed') return this.finish(job, 'completed', null);
    if (latest?.status === 'checking') throw new ConflictException('该媒体库正在检查');
    const client = await this.jellyfin.connect();
    const library = (await client.libraries()).find(item => item.id === libraryId);
    if (!library) throw new ServiceUnavailableException('Jellyfin 媒体库当前不可用');
    const focus = await this.findFocus(client, library, contentPath);
    if (!focus.length) throw new ServiceUnavailableException('本次下载内容尚未出现在 Jellyfin 媒体库');
    const task = await this.recognition.checkCompleted(library, client, job, focus);
    if (task.status === 'failed') throw new ServiceUnavailableException(task.message ?? '媒体库检查暂未完成');
    await this.finish(job, 'completed', null);
  }

  /** 只在命中库的作品中按路径查找，包含早于增量时间边界的条目。 */
  private async findFocus(client: JellyfinClient, library: RecognitionLibrary, contentPath: string): Promise<JellyfinMedia[]> {
    for (let offset = 0; ; offset += pageSize) {
      const page = await client.page(library, offset, pageSize);
      const matches = page.filter(item => relatedMediaPath(contentPath, item.path));
      if (matches.length || page.length < pageSize) return matches;
    }
  }

  /** 持久化下一次尝试时间，应用重启后继续等待。 */
  private async defer(job: MediaCompletionJob, nextAt: number) {
    await this.redis.evaluate(scheduleMediaCompletion, queueKeys, [job.torrentHash, JSON.stringify(job), String(nextAt)]);
  }

  /** 保存结束状态并释放队列项，近期重复通知不再次执行。 */
  private async finish(job: MediaCompletionJob, status: 'completed' | 'skipped' | 'failed', message: string | null) {
    await this.redis.evaluate(finishMediaCompletion, [...queueKeys, completionHistoryKey, completionDoneKey + job.torrentHash],
      [job.torrentHash, JSON.stringify({ ...job, status, message, finishedAt: new Date().toISOString() })]);
    if (status === 'failed' && message) await this.recognition.markCompletionFailed(job, message).catch(() => undefined);
    if (this.alerts && status !== 'completed' && message) {
      const row = await this.database.getRepository(RssMediaRecord).then(repository => repository.findOne({
        where: { torrentHash: job.torrentHash }, relations: { media: true },
      })).catch(() => null);
      if (status === 'failed' || row) {
        await this.alerts.report({ kind: 'import', id: job.torrentHash,
          subject: row?.media?.nameZh || row?.media?.name || row?.title || job.subject || job.torrentHash, reason: message });
      }
    }
  }

  /** 定期领取到期任务，Redis 暂不可用时保留下一轮重试。 */
  private schedule(): void {
    if (this.stopped) return;
    this.timer = setTimeout(async () => {
      try { await this.runOnce(); }
      catch { this.logger.warn('媒体识别队列处理暂不可用'); }
      finally { this.schedule(); }
    }, pollMs).unref();
  }
}
