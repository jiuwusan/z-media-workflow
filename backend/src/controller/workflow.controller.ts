import {
  BadGatewayException, BadRequestException, Body, ConflictException, Controller, Get, Header, Headers, HttpCode,
  NotFoundException, Param, Patch, Post, Query, StreamableFile, UseGuards,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Readable } from 'node:stream';
import type { ReadableStream } from 'node:stream/web';
import type { Environment } from '../config/environment';
import { TASK_KINDS, TASK_STATES, type PathMapping, type WorkflowSettings } from '../model/workflow';
import { DownloadIntegrationsService } from '../service/download-integrations.service';
import { MediaWorkflowService } from '../service/media-workflow.service';
import { TorrentWorkflowService } from '../service/torrent-workflow.service';
import { WorkflowSettingsService } from '../service/workflow-settings.service';
import { WorkflowTaskService } from '../service/workflow-task.service';
import { normalizedRemotePath } from '../util/download-series';
import { isRecord } from '../util/rss-items';
import { SessionGuard } from './session.guard';
import { authorizeCallback, objectBody, torrentHash } from './workflow-request';

function text(value: unknown, field: string, limit: number, optional = false): string | undefined {
  if (optional && (value === undefined || value === '')) return;
  if (typeof value !== 'string' || !value.trim() || value.length > limit || /[\x00-\x1f]/u.test(value)) {
    throw new BadRequestException(field + '无效');
  }
  return value.trim();
}

function id(value: unknown, optional = false): string | undefined {
  const checked = text(value, '标识', 128, optional);
  if (checked && !/^[a-z0-9_-]+$/i.test(checked)) throw new BadRequestException('标识无效');
  return checked;
}

function integer(value: unknown, min: number, max: number, fallback?: number): number {
  if (value === undefined && fallback !== undefined) return fallback;
  const num = typeof value === 'string' && /^\d+$/.test(value) ? Number(value) : value;
  if (typeof num !== 'number' || !Number.isSafeInteger(num) || num < min || num > max) {
    throw new BadRequestException('数值超出允许范围');
  }
  return num;
}

function year(value: unknown): number | undefined {
  return value === undefined ? undefined : integer(value, 1000, 9999);
}

function option<T extends string>(value: unknown, allowed: readonly T[], optional = false): T | undefined {
  if (value === undefined && optional) return;
  const result = allowed.find((entry) => entry === value);
  if (!result) throw new BadRequestException('选项无效');
  return result;
}

function flag(value: unknown): boolean {
  if (typeof value !== 'boolean') throw new BadRequestException('开关必须是布尔值');
  return value;
}

function pathMappings(value: unknown): PathMapping[] {
  if (!Array.isArray(value)) throw new BadRequestException('目录映射必须是列表');
  const seen = new Set<string>();
  return value.map((item: unknown) => {
    if (!isRecord(item)) throw new BadRequestException('目录映射无效');
    const qbittorrent = text(item.qbittorrent, 'qBittorrent 目录', 2048) as string;
    const jellyfin = text(item.jellyfin, 'Jellyfin 目录', 2048) as string;
    const source = normalizedRemotePath(qbittorrent);
    if (!source || !normalizedRemotePath(jellyfin) || seen.has(source)) {
      throw new BadRequestException('目录映射需要有效的绝对路径，qBittorrent 路径不能重复');
    }
    seen.add(source);
    return { qbittorrent, jellyfin };
  });
}

@Controller('workflow')
@UseGuards(SessionGuard)
export class WorkflowController {
  constructor(
    private readonly tasks: WorkflowTaskService,
    private readonly media: MediaWorkflowService,
    private readonly torrents: TorrentWorkflowService,
    private readonly qbit: DownloadIntegrationsService,
    private readonly settings: WorkflowSettingsService,
    private readonly config: ConfigService<Environment, true>,
  ) {}

  @Get('tasks')
  @Header('Cache-Control', 'no-store')
  listTasks(@Query('page') page: unknown, @Query('kind') kind: unknown, @Query('state') state: unknown) {
    return this.tasks.list(integer(page, 1, 100000, 1), option(kind, TASK_KINDS, true), option(state, TASK_STATES, true));
  }

  @Get('tasks/:id')
  @Header('Cache-Control', 'no-store')
  task(@Param('id') taskId: string) { return this.tasks.detail(id(taskId) as string); }

  @Post('tasks/:id/retry')
  @HttpCode(204)
  retry(@Param('id') taskId: string, @Headers('content-type') type: string | undefined, @Body() body: unknown) {
    objectBody(type, body);
    return this.tasks.retry(id(taskId) as string);
  }

  @Post('tasks/:id/search')
  @HttpCode(204)
  reviewSearch(@Param('id') taskId: string, @Headers('content-type') type: string | undefined, @Body() body: unknown) {
    const input = objectBody(type, body);
    return this.media.reviewSearch(id(taskId) as string, text(input.title, '名称', 300) as string, year(input.year));
  }

  @Post('tasks/:id/confirm')
  @HttpCode(204)
  confirm(@Param('id') taskId: string, @Headers('content-type') type: string | undefined, @Body() body: unknown) {
    const input = objectBody(type, body);
    return this.media.confirm(id(taskId) as string, id(input.candidateId) as string, text(input.title, '名称', 300, true), year(input.year));
  }

  @Get('libraries')
  @Header('Cache-Control', 'no-store')
  async libraries() {
    return { items: (await this.media.libraries()).map(({ id, name, type }) => ({ id, name, type })) };
  }

  @Get('library')
  @Header('Cache-Control', 'no-store')
  async library(@Query() query: Record<string, unknown>) {
    const page = integer(query.page, 1, 100000, 1);
    const limit = integer(query.limit, 1, 100, 24);
    const result = await this.media.list({
      libraryId: id(query.libraryId, true), type: option(query.type, ['Movie', 'Series'] as const, true),
      sort: option(query.sort, ['newest', 'oldest', 'name', 'year'] as const, true),
      search: text(query.search, '搜索词', 300, true), start: (page - 1) * limit, limit,
    }, query.pending === 'true' || query.pending === '1');
    return {
      total: result.total,
      items: result.items.map(({ id, title, year, libraryId, type, fileName, hasImage }) =>
        ({ id, title, year, libraryId, type, fileName, hasImage })),
    };
  }

  @Get('library/:id/poster')
  @Header('Cache-Control', 'private, max-age=300')
  @Header('X-Content-Type-Options', 'nosniff')
  @Header('Content-Security-Policy', "default-src 'none'")
  async poster(@Param('id') mediaId: string) {
    const response = await this.media.poster(id(mediaId) as string);
    if (!response.body) throw new BadGatewayException('Jellyfin 未返回海报内容');
    return new StreamableFile(Readable.fromWeb(response.body as unknown as ReadableStream<Uint8Array>), {
      type: response.headers.get('content-type') ?? 'application/octet-stream',
    });
  }

  @Post('library/:id/search')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  async search(@Param('id') mediaId: string, @Headers('content-type') type: string | undefined, @Body() body: unknown) {
    const input = objectBody(type, body);
    return { candidates: await this.media.search(id(mediaId) as string, text(input.title, '名称', 300) as string, year(input.year)) };
  }

  @Post('library/:id/apply')
  @HttpCode(202)
  async correct(@Param('id') mediaId: string, @Headers('content-type') type: string | undefined, @Body() body: unknown) {
    const input = objectBody(type, body);
    const task = await this.media.queueCorrection(id(mediaId) as string, text(input.title, '名称', 300) as string,
      year(input.year), id(input.candidateId) as string);
    return { id: task.id };
  }

  @Post('recognition')
  @HttpCode(202)
  async recognition(@Headers('content-type') type: string | undefined, @Body() body: unknown) {
    const input = objectBody(type, body);
    if (input.ids !== undefined && (!Array.isArray(input.ids) || input.ids.length > 100)) {
      throw new BadRequestException('每次最多选择 100 个条目');
    }
    const ids = Array.isArray(input.ids) ? [...new Set(input.ids.map((item: unknown) => id(item) as string))] : [];
    const mode = option(input.mode, ['preview', 'apply'] as const) as 'preview' | 'apply';
    const task = await this.media.queueRecognition(ids, id(input.libraryId, true), mode);
    return { id: task.id };
  }

  @Get('torrents')
  @Header('Cache-Control', 'no-store')
  async listTorrents(@Query('page') page: unknown, @Query('limit') limit: unknown) {
    const size = integer(limit, 1, 100, 20);
    const result = await this.qbit.listTorrents({ start: (integer(page, 1, 100000, 1) - 1) * size, limit: size });
    return { total: result.total, items: result.items.map(({ hash, name, category, state, addedAt }) =>
      ({ hash, name, category, state, addedAt })) };
  }

  @Get('categories')
  @Header('Cache-Control', 'no-store')
  async categories() { return { items: await this.qbit.categories() }; }

  @Post('naming/preview')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  namingPreview(@Headers('content-type') type: string | undefined, @Body() body: unknown) {
    return this.torrents.namingPreview(torrentHash(objectBody(type, body).hash));
  }

  @Post('naming')
  @HttpCode(202)
  async naming(@Headers('content-type') type: string | undefined, @Body() body: unknown) {
    const task = await this.torrents.queueNaming(torrentHash(objectBody(type, body).hash));
    return { id: task.id };
  }

  @Post('cleanup')
  @HttpCode(202)
  async cleanup(@Headers('content-type') type: string | undefined, @Body() body: unknown) {
    const input = objectBody(type, body);
    const task = await this.torrents.queueCleanup(flag(input.preview), id(input.taskId, true));
    return { id: task.id };
  }

  @Get('settings')
  @Header('Cache-Control', 'no-store')
  getSettings() { return this.settings.read(); }

  @Patch('settings')
  updateSettings(@Headers('content-type') type: string | undefined, @Body() body: unknown) {
    const input = objectBody(type, body);
    const settings: Partial<WorkflowSettings> = {};
    if (input.namingCategories !== undefined) {
      if (!Array.isArray(input.namingCategories)) throw new BadRequestException('剧集分类必须是列表');
      settings.namingCategories = [...new Set(input.namingCategories.map((category: unknown) => text(category, '剧集分类', 200) as string))];
    }
    if (input.pathMappings !== undefined) settings.pathMappings = pathMappings(input.pathMappings);
    if (input.cleanupDeleteFiles !== undefined) settings.cleanupDeleteFiles = flag(input.cleanupDeleteFiles);
    if (input.refreshWaitSeconds !== undefined) settings.refreshWaitSeconds = integer(input.refreshWaitSeconds, 0, 120);
    return this.settings.update(settings);
  }

  @Get('notifications')
  @Header('Cache-Control', 'no-store')
  notifications() { return this.torrents.notifications(); }

  @Patch('notifications')
  async setNotification(@Headers('content-type') type: string | undefined, @Body() body: unknown) {
    const input = objectBody(type, body);
    const event = option(input.event, ['added', 'completed'] as const) as 'added' | 'completed';
    const enabled = flag(input.enabled);
    if (enabled && !this.config.get('DOWNLOAD_COMPLETION_TOKEN', { infer: true })) {
      throw new ConflictException('请先在后端配置 DOWNLOAD_COMPLETION_TOKEN');
    }
    const scriptPath = text(input.scriptPath, '脚本路径', 512, true);
    return this.torrents.setNotification({ event, enabled, scriptPath });
  }
}

@Controller('workflow/events')
export class WorkflowEventsController {
  constructor(
    private readonly config: ConfigService<Environment, true>,
    private readonly settings: WorkflowSettingsService,
    private readonly torrents: TorrentWorkflowService,
    private readonly qbit: DownloadIntegrationsService,
  ) {}

  @Post('added')
  @HttpCode(204)
  async added(@Headers('authorization') bearer: string | undefined, @Headers('content-type') type: string | undefined,
    @Body() body: unknown) {
    authorizeCallback(this.config.get('DOWNLOAD_COMPLETION_TOKEN', { infer: true }), bearer);
    const hash = torrentHash(objectBody(type, body).hash);
    const settings = await this.settings.read();
    if (!settings.notificationAdded) return;
    try {
      await this.qbit.withQbittorrentConnection(async (instance) => {
        if (settings.notificationAddedInstance === instance) await this.torrents.queueNaming(hash, true);
      });
    } catch (error) {
      // The callback is registered for all adds. Nonmatching categories are expected.
      if (!(error instanceof NotFoundException) && !(error instanceof ConflictException)) throw error;
    }
  }
}
