import { BadRequestException, Body, Controller, DefaultValuePipe, Delete, Get, Header, Headers, NotFoundException, Optional, Param, ParseIntPipe, ParseUUIDPipe, Post, Put, Query, Req, Res } from '@nestjs/common';
import type { Request, Response } from 'express';
import { SkipSessionRenewal } from '../middleware/public-route';
import { recognitionStatuses } from '../model/media-recognition.model';
import { jellyfinId } from '../service/jellyfin.service';
import type { JellyfinPosterSize } from '../service/jellyfin.service';
import { MediaRecognitionCompletionService } from '../service/media-recognition-completion.service';
import { MediaRecognitionScheduleService, mediaRecognitionTaskKey } from '../service/media-recognition-schedule.service';
import { MediaRecognitionService } from '../service/media-recognition.service';
import { ScheduledTaskService } from '../service/scheduled-task.service';
import { requireJson } from '../util/http';
import { maxPosterBytes, normalizePosterMime, validateUploadedPoster } from '../util/rss-description';

const maxPosterDrainBytes = 20 * 1024 * 1024;

/** 从 Express 原始请求流读取本地上传的海报二进制内容，超过 5 MB 时丢弃缓冲并返回错误。 */
async function readPosterUploadBuffer(request: Request): Promise<Buffer> {
  if (Buffer.isBuffer(request.body)) {
    if (request.body.byteLength > maxPosterBytes) {
      throw new BadRequestException('海报图片大小不能超过 5 MB');
    }
    return request.body;
  }
  const declaredLength = Number(request.headers['content-length']);
  if (Number.isFinite(declaredLength) && declaredLength > maxPosterDrainBytes) {
    request.destroy();
    throw new BadRequestException('海报图片大小不能超过 5 MB');
  }
  return new Promise<Buffer>((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let tooLarge = false;
    let settled = false;
    const finish = (err: Error | null, buffer?: Buffer) => {
      if (settled) return;
      settled = true;
      if (err) reject(err);
      else resolve(buffer ?? Buffer.alloc(0));
    };
    request.on('data', (chunk: Buffer | string) => {
      const part = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      total += part.byteLength;
      if (total > maxPosterBytes) {
        tooLarge = true;
        chunks.length = 0;
        // 超过合理排空上限后直接销毁流防大包 DoS；常规轻度超限允许排空以便代理稳定返回 JSON 错误。
        if (total > maxPosterDrainBytes) {
          request.destroy();
          finish(new BadRequestException('海报图片大小不能超过 5 MB'));
        }
        return;
      }
      chunks.push(part);
    });
    request.on('end', () => {
      if (tooLarge) {
        finish(new BadRequestException('海报图片大小不能超过 5 MB'));
        return;
      }
      finish(null, Buffer.concat(chunks, total));
    });
    request.on('aborted', () => finish(new BadRequestException('海报上传已中断，请重试')));
    request.on('error', () => finish(new BadRequestException('海报上传读取失败，请重试')));
  });
}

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

/** 校验海报尺寸查询参数，默认返回详情尺寸，防止传入非法规格穿透上游。 */
function readPosterSize(value: unknown): JellyfinPosterSize {
  if (value === undefined || value === '' || value === 'detail') return 'detail';
  if (value === 'thumb') return 'thumb';
  throw new BadRequestException('海报尺寸参数无效');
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

  /** 同源代理已识别记录的 Jellyfin 主海报；跳过会话续期避免海报墙多图并发触发换发冲突。 */
  @SkipSessionRenewal(true)
  @Get('libraries/:libraryId/records/:itemId/poster')
  async poster(
    @Param('libraryId') libraryId: string,
    @Param('itemId') itemId: string,
    @Res() response: Response,
    @Query('size') size?: unknown,
  ) {
    try {
      const image = await this.recognition.poster(readLibraryId(libraryId), readItemId(itemId), readPosterSize(size));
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

  /** 手动上传本地图片作为已识别条目的 Jellyfin 主海报（原始二进制流，上限 5 MB）。 */
  @Post('libraries/:libraryId/records/:itemId/poster')
  @Header('Cache-Control', 'no-store')
  async uploadPoster(
    @Param('libraryId') libraryId: string,
    @Param('itemId') itemId: string,
    @Headers('content-type') contentType: string | undefined,
    @Req() request: Request,
  ) {
    const validLibraryId = readLibraryId(libraryId);
    const validItemId = readItemId(itemId);
    if (!normalizePosterMime(contentType)) {
      throw new BadRequestException('仅支持上传 JPEG、PNG、WebP 或 GIF 格式的海报图片');
    }
    const buffer = await readPosterUploadBuffer(request);
    let image;
    try {
      image = validateUploadedPoster(contentType, buffer);
    } catch (error) {
      throw new BadRequestException(error instanceof Error ? error.message : '海报图片校验失败');
    }
    return this.recognition.uploadPoster(validLibraryId, validItemId, image);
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
