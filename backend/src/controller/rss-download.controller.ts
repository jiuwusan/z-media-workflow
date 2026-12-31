import { BadRequestException, Body, Controller, Delete, Get, Header, Headers, Optional, Param, ParseUUIDPipe, Patch, Post, Put } from '@nestjs/common';
import { RssDownloadMatchService } from '../service/rss-download-match.service';
import { RssDownloadPreferencesService } from '../service/rss-download-preferences.service';
import { RssDownloadQueueService } from '../service/rss-download-queue.service';
import { rssScanTaskKey } from '../service/rss-download-scan.service';
import { RssDownloadSyncService } from '../service/rss-download-sync.service';
import { RssMediaRetentionService } from '../service/rss-media-retention.service';
import { RssNotificationService } from '../service/rss-notification.service';
import { ScheduledTaskService } from '../service/scheduled-task.service';
import { requireJson } from '../util/http';

@Controller('rss/download')
export class RssDownloadController {
  /** 注入全局偏好、匹配预览、队列与可选的统一调度服务。 */
  constructor(
    private readonly preferences: RssDownloadPreferencesService,
    private readonly matches: RssDownloadMatchService,
    private readonly queue: RssDownloadQueueService,
    private readonly notifications: RssNotificationService,
    private readonly sync: RssDownloadSyncService,
    private readonly retention: RssMediaRetentionService,
    @Optional() private readonly scheduler?: ScheduledTaskService,
  ) {}

  /** 返回保存的下载偏好与当前技术字典。 */
  @Get('preferences')
  @Header('Cache-Control', 'no-store')
  read() {
    return this.preferences.read();
  }

  /** 返回 qBittorrent 当前可选订阅源和保存分类。 */
  @Get('sources')
  @Header('Cache-Control', 'no-store')
  sources() {
    return this.preferences.sources();
  }

  /** 只读回显 qBittorrent 的通知配置及工具箱主机候选地址。 */
  @Get('notifications')
  @Header('Cache-Control', 'no-store')
  readNotifications() {
    return this.notifications.read();
  }

  /** 保存自动或手动通知配置，并回读 qBittorrent 确认实际生效。 */
  @Put('notifications')
  @Header('Cache-Control', 'no-store')
  saveNotifications(@Headers('content-type') contentType: string | undefined, @Body() body: unknown) {
    requireJson(contentType);
    return this.notifications.save(body);
  }

  /** 保存全部根目录订阅共用的下载偏好，并同步联动定时扫描总开关与排程。 */
  @Put('preferences')
  @Header('Cache-Control', 'no-store')
  async save(@Headers('content-type') contentType: string | undefined, @Body() body: unknown) {
    requireJson(contentType);
    const saved = await this.preferences.save(body);
    await this.scheduler?.syncTaskEnabled(rssScanTaskKey, saved.enabled);
    await this.retention.reschedule();
    return saved;
  }

  /** 支持全局启用规则预览、单规则 { ruleId } 预览或未保存草稿 { ruleDraft } 只读预览。 */
  @Post('preview')
  @Header('Cache-Control', 'no-store')
  preview(@Headers('content-type') contentType: string | undefined, @Body() body?: unknown) {
    requireJson(contentType);
    return this.matches.preview(body);
  }

  /** 返回媒体列表，供下载记录页按作品和季导航。 */
  @Get('media')
  @Header('Cache-Control', 'no-store')
  listMedia() {
    return this.queue.listMedia();
  }

  /** 按媒体标识读取一季的分集和全集下载记录。 */
  @Get('media/:mediaId/records')
  @Header('Cache-Control', 'no-store')
  listMediaRecords(@Param('mediaId', ParseUUIDPipe) mediaId: string) {
    return this.queue.listMediaRecords(mediaId);
  }

  /** 修改单条媒体记录的中文名、英文名、发行年份与季号。 */
  @Patch('media/:mediaId')
  @Header('Cache-Control', 'no-store')
  updateMediaMetadata(
    @Param('mediaId', ParseUUIDPipe) mediaId: string,
    @Headers('content-type') contentType: string | undefined,
    @Body() body: unknown,
  ) {
    requireJson(contentType);
    return this.queue.updateMediaMetadata(mediaId, body);
  }

  /** 切换单部剧季的永久保留状态。 */
  @Patch('media/:mediaId/retention')
  @Header('Cache-Control', 'no-store')
  updateMediaRetention(
    @Param('mediaId', ParseUUIDPipe) mediaId: string,
    @Headers('content-type') contentType: string | undefined,
    @Body() body: unknown,
  ) {
    requireJson(contentType);
    return this.queue.updateMediaRetention(mediaId, body);
  }

  /** 将待追更综艺转为追更中，批量将已收录候选晋升入队并持续自动追更。 */
  @Post('media/:mediaId/follow')
  @Header('Cache-Control', 'no-store')
  followMedia(@Param('mediaId', ParseUUIDPipe) mediaId: string, @Headers('content-type') contentType: string | undefined) {
    requireJson(contentType);
    return this.queue.followMedia(mediaId);
  }

  /** 屏蔽指定剧季并清理其分集/全集任务与记录，已屏蔽存在残留时可重复调用重试。 */
  @Post('media/:mediaId/block')
  @Header('Cache-Control', 'no-store')
  blockMedia(@Param('mediaId', ParseUUIDPipe) mediaId: string, @Headers('content-type') contentType: string | undefined) {
    requireJson(contentType);
    return this.retention.blockMedia(mediaId);
  }

  /** 取消剧季屏蔽，允许后续新出现的剧集重新入库。 */
  @Delete('media/:mediaId/block')
  @Header('Cache-Control', 'no-store')
  unblockMedia(@Param('mediaId', ParseUUIDPipe) mediaId: string) {
    return this.queue.unblockMedia(mediaId);
  }

  /** 联动清理 qBittorrent 任务、本地文件与 Jellyfin 对应媒体后，彻底删除指定媒体记录。 */
  @Delete('media/:mediaId')
  @Header('Cache-Control', 'no-store')
  deleteMedia(@Param('mediaId', ParseUUIDPipe) mediaId: string) {
    return this.retention.deleteMedia(mediaId);
  }

  /** 只读返回本系统托管的活跃下载任务与 qBittorrent 实时进度摘要。 */
  @Get('active')
  @Header('Cache-Control', 'no-store')
  listActive() {
    return this.queue.listActive();
  }

  /** 返回最近下载记录及队列阶段。 */
  @Get('queue')
  @Header('Cache-Control', 'no-store')
  listQueue() {
    return this.queue.list();
  }

  /** 列出已通过新增分类条件但尚未完成识别的手动任务。 */
  @Get('manual/pending')
  @Header('Cache-Control', 'no-store')
  manualPending() {
    return this.sync.manualPending();
  }

  /** 按原哈希重新核对已登记的手动任务。 */
  @Post('manual/:hash/recheck')
  @Header('Cache-Control', 'no-store')
  recheckManual(@Param('hash') hash: string, @Headers('content-type') contentType: string | undefined) {
    requireJson(contentType);
    if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/iu.test(hash)) throw new BadRequestException('种子哈希无效');
    return this.sync.recheckManual(hash.toLowerCase());
  }

  /** 返回已添加任务的文件及当前优先级。 */
  @Get('queue/:id/files')
  @Header('Cache-Control', 'no-store')
  listFiles(@Param('id', ParseUUIDPipe) id: string) {
    return this.queue.listFiles(id);
  }

  /** 将一条失败记录重新放入队列。 */
  @Post('queue/:id/retry')
  @Header('Cache-Control', 'no-store')
  retry(@Param('id', ParseUUIDPipe) id: string, @Headers('content-type') contentType: string | undefined) {
    requireJson(contentType);
    return this.queue.retry(id);
  }

  /** 删除一条全集下载记录并同步媒体状态。 */
  @Delete('queue/:id')
  @Header('Cache-Control', 'no-store')
  deleteSeasonRecord(@Param('id', ParseUUIDPipe) id: string) {
    return this.queue.deleteSeasonRecord(id);
  }

  /** 立即复查整季下载完成状态与旧任务清理结果。 */
  @Post('queue/:id/recheck')
  @Header('Cache-Control', 'no-store')
  recheck(@Param('id', ParseUUIDPipe) id: string, @Headers('content-type') contentType: string | undefined) {
    requireJson(contentType);
    return this.sync.recheck(id);
  }
}
