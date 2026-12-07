import { BadRequestException, Body, Controller, Delete, Get, Header, Headers, HttpCode, Post, UseGuards } from '@nestjs/common';
import { SubscriptionsService } from '../service/subscriptions.service';
import { isRecord, webUrl } from '../util/rss-items';
import { requireJson } from './http-request';
import { SessionGuard } from './session.guard';

function readPath(value: unknown): string {
  if (typeof value !== 'string' || value.length > 1024 || /[\x00-\x1f\x7f]/u.test(value) ||
      value.split('\\').some((segment) => !segment.trim())) {
    throw new BadRequestException('请输入有效的订阅路径');
  }
  return value;
}

@Controller('subscriptions')
@UseGuards(SessionGuard)
export class SubscriptionsController {
  constructor(private readonly subscriptions: SubscriptionsService) {}

  @Get()
  @Header('Cache-Control', 'no-store')
  list() {
    return this.subscriptions.list();
  }

  @Post()
  @HttpCode(204)
  @Header('Cache-Control', 'no-store')
  add(@Headers('content-type') contentType: string | undefined, @Body() body: unknown) {
    requireJson(contentType);
    const url = isRecord(body) && typeof body.url === 'string' ? body.url.trim() : '';
    if (!isRecord(body) || url.length > 4096 || !webUrl(url)) {
      throw new BadRequestException('请输入有效的 HTTP 或 HTTPS 订阅地址');
    }

    const path = body.path === undefined || body.path === '' ? undefined : readPath(body.path);
    return this.subscriptions.add(url, path);
  }

  @Post('refresh')
  @HttpCode(204)
  @Header('Cache-Control', 'no-store')
  refresh(@Headers('content-type') contentType: string | undefined, @Body() body: unknown) {
    requireJson(contentType);
    return this.subscriptions.refresh(readPath(isRecord(body) ? body.path : undefined));
  }

  @Delete()
  @HttpCode(204)
  @Header('Cache-Control', 'no-store')
  remove(@Headers('content-type') contentType: string | undefined, @Body() body: unknown) {
    requireJson(contentType);
    return this.subscriptions.remove(readPath(isRecord(body) ? body.path : undefined));
  }
}
