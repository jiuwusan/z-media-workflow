import {
  BadRequestException, Body, Controller, Delete, Get, Header, Headers, HttpCode, Param,
  Patch, Post, ServiceUnavailableException, UnauthorizedException, UseGuards,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { createHash, timingSafeEqual } from 'node:crypto';
import type { Environment } from '../config/environment';
import type { RuleInput } from '../model/download-rules';
import { DownloadRulesService } from '../service/download-rules.service';
import { isRecord } from '../util/rss-items';
import { requireJson } from './http-request';
import { SessionGuard } from './session.guard';

function text(value: unknown, field: string, max: number, optional = false): string {
  if (typeof value !== 'string' || value.length > max || (!optional && !value.trim())) {
    throw new BadRequestException('请检查' + field);
  }
  return value.trim();
}

function checkedInt(value: unknown, min: number, max: number, message: string): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max) {
    throw new BadRequestException(message);
  }
  return value;
}

function requestBody(contentType: string | undefined, body: unknown): Record<string, unknown> {
  requireJson(contentType);
  if (!isRecord(body)) throw new BadRequestException('请输入对象格式的 JSON');
  return body;
}

function ruleInput(body: Record<string, unknown>): RuleInput {
  const name = text(body.name, '规则名称', 200);
  const mode = body.mode;
  const enabled = body.enabled;
  if ((mode !== 'regex' && mode !== 'keyword') || typeof enabled !== 'boolean') {
    throw new BadRequestException('请检查匹配模式及启用状态');
  }
  const include = text(body.include, '包含条件', 4000, true);
  const exclude = text(body.exclude, '排除条件', 4000, true);
  if (mode === 'regex') {
    for (const [label, value] of [['包含条件', body.include as string], ['排除条件', body.exclude as string]]) {
      for (const [index, line] of value.split(/\r?\n/u).entries()) {
        if (!line.trim()) continue;
        try {
          new RegExp(line.trim(), 'iu');
        } catch {
          throw new BadRequestException(label + '第 ' + (index + 1) + ' 行正则无效');
        }
      }
    }
  }
  if (!Array.isArray(body.sources) || !body.sources.length || body.sources.length > 100) {
    throw new BadRequestException('请至少选择一个订阅源');
  }
  const sources = body.sources.map((id: unknown) => text(id, '订阅源', 128));
  if (sources.length !== new Set(sources).size) throw new BadRequestException('订阅源不能重复');
  const episodeCategory = text(body.episodeCategory, '分集分类', 200);
  const seasonCategory = text(body.seasonCategory, '全集分类', 200);
  if (episodeCategory === seasonCategory) throw new BadRequestException('分集与全集须使用不同分类');
  return { name, enabled, mode, include, exclude, sources, episodeCategory, seasonCategory };
}

@Controller('download-rules')
@UseGuards(SessionGuard)
export class DownloadRulesController {
  constructor(private readonly rules: DownloadRulesService) {}

  @Get()
  @Header('Cache-Control', 'no-store')
  list() {
    return this.rules.list();
  }

  @Get('activity')
  @Header('Cache-Control', 'no-store')
  activity() {
    return this.rules.activity();
  }

  @Post()
  @HttpCode(204)
  create(@Headers('content-type') type: string | undefined, @Body() body: unknown) {
    return this.rules.save(ruleInput(requestBody(type, body)));
  }

  @Patch('options')
  @HttpCode(204)
  options(@Headers('content-type') type: string | undefined, @Body() body: unknown) {
    const input = requestBody(type, body);
    const interval = checkedInt(input.intervalMinutes, 1, 1440, '扫描间隔须为 1 至 1440 分钟');
    if (typeof input.checkCompleted !== 'boolean') throw new BadRequestException('请选择是否开启定时补查');
    return this.rules.options(interval, input.checkCompleted);
  }

  @Patch(':id')
  @HttpCode(204)
  patch(@Param('id') id: string, @Headers('content-type') type: string | undefined, @Body() body: unknown) {
    return this.rules.save(ruleInput(requestBody(type, body)), id);
  }

  @Delete(':id')
  @HttpCode(204)
  remove(@Param('id') id: string, @Headers('content-type') type: string | undefined) {
    requireJson(type);
    return this.rules.remove(id);
  }

  @Post('run')
  @HttpCode(204)
  run(@Headers('content-type') type: string | undefined, @Body() body: unknown) {
    const { ruleId } = requestBody(type, body);
    return this.rules.run(ruleId === undefined ? undefined : text(ruleId, '规则', 36));
  }

  @Post(':id/move')
  @HttpCode(204)
  move(@Param('id') id: string, @Headers('content-type') type: string | undefined, @Body() body: unknown) {
    const { direction } = requestBody(type, body);
    if (direction !== 'up' && direction !== 'down') throw new BadRequestException('排序方向无效');
    return this.rules.move(id, direction === 'up' ? -1 : 1);
  }

  @Post(':id/preview')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  preview(@Param('id') id: string, @Headers('content-type') type: string | undefined) {
    requireJson(type);
    return this.rules.preview(id);
  }

  @Post('jobs/:id/confirm')
  @HttpCode(204)
  confirm(@Param('id') id: string, @Headers('content-type') type: string | undefined, @Body() body: unknown) {
    const input = requestBody(type, body);
    const work = text(input.work, '作品名称', 300);
    const season = checkedInt(input.season, 1, 999, '季号须为 1 至 999');
    const year = input.year === undefined ? undefined : checkedInt(input.year, 1000, 9999, '年份无效');
    if (!Array.isArray(input.episodes) || !input.episodes.length || input.episodes.length > 999) {
      throw new BadRequestException('请至少填写一集');
    }
    const episodes = [...new Set(input.episodes.map((episode: unknown) => checkedInt(episode, 1, 9999, '集号无效')))]
      .sort((first, second) => first - second);
    return this.rules.confirm(id, { work, year, season }, episodes);
  }

  @Post('jobs/:id/resume-source')
  @HttpCode(204)
  resumeSource(@Param('id') id: string, @Headers('content-type') type: string | undefined) {
    requireJson(type);
    return this.rules.resumeSource(id);
  }

  @Post('jobs/:id/recheck')
  @HttpCode(204)
  recheck(@Param('id') id: string, @Headers('content-type') type: string | undefined) {
    requireJson(type);
    return this.rules.recheck(id);
  }

  @Post('jobs/:id/release-removed')
  @HttpCode(204)
  release(@Param('id') id: string, @Headers('content-type') type: string | undefined) {
    requireJson(type);
    return this.rules.releaseRemoved(id);
  }
}

@Controller('download-rules/completed')
export class DownloadCompletionController {
  constructor(
    private readonly rules: DownloadRulesService,
    private readonly config: ConfigService<Environment, true>,
  ) {}

  @Post()
  @HttpCode(204)
  complete(@Headers('authorization') authorization: string | undefined, @Headers('content-type') type: string | undefined,
    @Body() body: unknown) {
    const configured = this.config.get('DOWNLOAD_COMPLETION_TOKEN', { infer: true });
    if (!configured) throw new ServiceUnavailableException('下载完成回调未配置');
    const hash = (value: string) => createHash('sha256').update(value).digest();
    if (!authorization || !timingSafeEqual(hash(authorization), hash('Bearer ' + configured))) {
      throw new UnauthorizedException('回调凭据无效');
    }
    const { hash: torrentHash } = requestBody(type, body);
    if (typeof torrentHash !== 'string' || !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i.test(torrentHash)) {
      throw new BadRequestException('种子哈希无效');
    }
    return this.rules.onTorrentCompleted(torrentHash.toLowerCase());
  }
}
