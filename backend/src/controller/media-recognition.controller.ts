import { BadRequestException, Body, Controller, DefaultValuePipe, Delete, Get, Header, Headers, NotFoundException, Optional, Param, ParseIntPipe, ParseUUIDPipe, Post, Put, Query, Res } from '@nestjs/common';
import type { Response } from 'express';
import { recognitionStatuses } from '../model/media-recognition.model';
import { jellyfinId } from '../service/jellyfin.service';
import { MediaRecognitionCompletionService } from '../service/media-recognition-completion.service';
import { MediaRecognitionScheduleService, mediaRecognitionTaskKey } from '../service/media-recognition-schedule.service';
import { MediaRecognitionService } from '../service/media-recognition.service';
import { ScheduledTaskService } from '../service/scheduled-task.service';
import { requireJson } from '../util/http';

/** 校验管理员提交的媒体库标识。 */
function readLibraryId(value: string): string {
  const id = jellyfinId(value);
  if (!id) throw new BadRequestException('Jellyfin 媒体库 ID 无效');
  return id;
}

/** 校验单条媒体记录的 Jellyfin 标识。 */
function readItemId(value: string): string {
  const id = jellyfinId(value);
  if (!id) throw new BadRequestException('Jellyfin 条目 ID 无效');
  return id;
}

@Controller('media-recognition')
export class MediaRecognitionController {
  /** 注入媒体识别、完成通知查询及可选的定时检查调度服务。 */
  constructor(
    private readonly recognition: MediaRecognitionService,
    private readonly completions: MediaRecognitionCompletionService,
    @Optional() private readonly schedule?: MediaRecognitionScheduleService,
    @Optional() private readonly scheduler?: ScheduledTaskService,
  ) {}

  /** 返回最近结束的完成通知任务及其处理结果。 */
  @Get('completions')
  @Header('Cache-Control', 'no-store')
  completionsHistory() {
    return this.completions.recent();
  }

  /** 列出可主动检查的媒体库。 */
  @Get('libraries')
  @Header('Cache-Control', 'no-store')
  libraries() {
    return this.recognition.libraries();
  }

  /** 为指定媒体库发起一次后台检查。 */
  @Post('libraries/:libraryId/check')
  @Header('Cache-Control', 'no-store')
  start(@Param('libraryId') libraryId: string, @Headers('content-type') contentType: string | undefined) {
    requireJson(contentType);
    return this.recognition.start(readLibraryId(libraryId));
  }

  /** 返回指定媒体库最近一次检查任务。 */
  @Get('libraries/:libraryId/check')
  @Header('Cache-Control', 'no-store')
  async latest(@Param('libraryId') libraryId: string) {
    return { task: await this.recognition.latest(readLibraryId(libraryId)) };
  }

  /** 按可选状态和关键词分页查询指定媒体库的识别记录。 */
  @Get('libraries/:libraryId/records')
  @Header('Cache-Control', 'no-store')
  records(@Param('libraryId') libraryId: string,
    @Query('offset', new DefaultValuePipe(0), ParseIntPipe) offset: number,
    @Query('limit', new DefaultValuePipe(50), ParseIntPipe) limit: number,
    @Query('status') status?: unknown,
    @Query('keyword') keyword?: unknown) {
    const filter = recognitionStatuses.find(value => value === status);
    if (status !== undefined && !filter) throw new BadRequestException('识别记录状态无效');
    if (keyword !== undefined && typeof keyword !== 'string') throw new BadRequestException('搜索关键词无效');
    const trimmedKeyword = typeof keyword === 'string' ? keyword.trim() : '';
    if (trimmedKeyword.length > 200) throw new BadRequestException('搜索关键词不能超过 200 个字符');
    return this.recognition.records(readLibraryId(libraryId), offset, limit, filter, trimmedKeyword || undefined);
  }

  /** 物理删除指定媒体库中全部已移除状态的识别记录。 */
  @Delete('libraries/:libraryId/records/removed')
  @Header('Cache-Control', 'no-store')
  clearRemoved(@Param('libraryId') libraryId: string) {
    return this.recognition.clearRemoved(readLibraryId(libraryId));
  }

  /** 单条删除识别记录，并联动删除 Jellyfin 媒体条目与关联 qBittorrent 任务。 */
  @Delete('libraries/:libraryId/records/:itemId')
  @Header('Cache-Control', 'no-store')
  deleteRecord(@Param('libraryId') libraryId: string, @Param('itemId') itemId: string) {
    return this.recognition.deleteRecord(readLibraryId(libraryId), readItemId(itemId));
  }

  /** 同源代理已识别记录的 Jellyfin 主海报；404 表示无海报，503 表示上游读取失败。 */
  @Get('libraries/:libraryId/records/:itemId/poster')
  async poster(
    @Param('libraryId') libraryId: string,
    @Param('itemId') itemId: string,
    @Res() response: Response,
  ) {
    try {
      const image = await this.recognition.poster(readLibraryId(libraryId), readItemId(itemId));
      response
        .status(200)
        .setHeader('Content-Type', image.contentType)
        .setHeader('Content-Length', String(image.buffer.byteLength))
        .setHeader('Cache-Control', 'private, max-age=300')
        .setHeader('X-Content-Type-Options', 'nosniff')
        .send(image.buffer);
    } catch (error) {
      response.setHeader('Cache-Control', 'no-store');
      if (error instanceof BadRequestException || error instanceof NotFoundException) {
        response.status(404).end();
        return;
      }
      response.status(503).end();
    }
  }

  /** 对 RSS 简介兜底的已识别条目重试下载并上传主海报至 Jellyfin。 */
  @Post('libraries/:libraryId/records/:itemId/retry-poster')
  @Header('Cache-Control', 'no-store')
  retryPoster(
    @Param('libraryId') libraryId: string,
    @Param('itemId') itemId: string,
    @Headers('content-type') contentType: string | undefined,
  ) {
    requireJson(contentType);
    return this.recognition.retryPoster(readLibraryId(libraryId), readItemId(itemId));
  }

  /** 手动纠正单部剧集下缺失季号/集号的实体分集（按文件名 SxxExx 安全回填）。 */
  @Post('libraries/:libraryId/records/:itemId/repair-episodes')
  @Header('Cache-Control', 'no-store')
  repairEpisodes(
    @Param('libraryId') libraryId: string,
    @Param('itemId') itemId: string,
    @Headers('content-type') contentType: string | undefined,
  ) {
    requireJson(contentType);
    return this.recognition.repairSeriesEpisodes(readLibraryId(libraryId), readItemId(itemId));
  }

  /** 读取待重试或已识别条目的手动查询默认值。 */
  @Get('libraries/:libraryId/records/:itemId/identify')
  @Header('Cache-Control', 'no-store')
  manualFields(@Param('libraryId') libraryId: string, @Param('itemId') itemId: string) {
    return this.recognition.manualFields(readLibraryId(libraryId), readItemId(itemId));
  }

  /** 查询管理员编辑的名称及年份，返回可选候选。 */
  @Post('libraries/:libraryId/records/:itemId/identify/search')
  @Header('Cache-Control', 'no-store')
  searchManually(@Param('libraryId') libraryId: string, @Param('itemId') itemId: string,
    @Headers('content-type') contentType: string | undefined, @Body() body?: { name?: unknown; year?: unknown }) {
    requireJson(contentType);
    const name = typeof body?.name === 'string' ? body.name.trim() : '';
    if (!name || name.length > 255) throw new BadRequestException('请输入 1 至 255 字的片名');
    const year = body?.year ?? null;
    if (year !== null && (typeof year !== 'number' || !Number.isInteger(year) || year < 1800 || year > 2199)) {
      throw new BadRequestException('年份应为 1800 至 2199 的整数');
    }
    return this.recognition.searchManually(readLibraryId(libraryId), readItemId(itemId), name, year);
  }

  /** 接收管理员选择的单条候选，由后台提交给 Jellyfin。 */
  @Post('libraries/:libraryId/records/:itemId/identify/confirm')
  @Header('Cache-Control', 'no-store')
  confirmManually(@Param('libraryId') libraryId: string, @Param('itemId') itemId: string,
    @Headers('content-type') contentType: string | undefined,
    @Body('searchId', new ParseUUIDPipe({ version: '4' })) searchId: string, @Body('candidateIndex') index: unknown) {
    requireJson(contentType);
    if (typeof index !== 'number' || !Number.isInteger(index) || index < 0 || index >= 100) {
      throw new BadRequestException('请选择有效候选');
    }
    return this.recognition.confirmManually(readLibraryId(libraryId), readItemId(itemId), searchId, index);
  }

  /** 读取媒体识别模块设置；接入统一调度中心时同步返回实时定时开关与 Cron 表达式。 */
  @Get('settings')
  @Header('Cache-Control', 'no-store')
  async settings() {
    const base = await this.recognition.settings();
    if (!this.scheduler) return base;
    try {
      const task = await this.scheduler.getTaskConfig(mediaRecognitionTaskKey);
      return { ...base, scheduledCheckEnabled: task.enabled, scheduledCheckCron: task.cron };
    } catch {
      return base;
    }
  }

  /** 校验并保存媒体识别设置，保存成功后立即按新配置重排后台定时检查。 */
  @Put('settings')
  @Header('Cache-Control', 'no-store')
  async saveSettings(
    @Headers('content-type') contentType: string | undefined,
    @Body() body?: { refreshWaitSeconds?: unknown; scheduledCheckEnabled?: unknown; scheduledCheckIntervalMinutes?: unknown },
  ) {
    requireJson(contentType);
    const saved = await this.recognition.saveSettings(body);
    if (this.scheduler && body?.scheduledCheckEnabled !== undefined) {
      await this.scheduler.syncTaskEnabled(mediaRecognitionTaskKey, saved.scheduledCheckEnabled);
    } else {
      await this.schedule?.reschedule();
    }
    return saved;
  }
}
