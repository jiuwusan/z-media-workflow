import { Body, Controller, Get, Header, Headers, Post, UseGuards } from '@nestjs/common';
import { AdminGuard } from '../middleware/admin.guard';
import { RssMediaCatalogService } from '../service/rss-media-catalog.service';
import { RssMediaRecognitionService } from '../service/rss-media-recognition.service';
import { requireJson } from '../util/http';

@Controller('rss/download')
@UseGuards(AdminGuard)
export class RssMediaController {
  /** 注入字典查询和标题识别服务。 */
  constructor(private readonly catalog: RssMediaCatalogService, private readonly recognition: RssMediaRecognitionService) {}

  /** 返回供管理员检查的全局技术字典。 */
  @Get('options')
  @Header('Cache-Control', 'no-store')
  listOptions() {
    return this.catalog.listOptions();
  }

  /** 识别单个标题并返回解析来源与结果。 */
  @Post('inspect')
  @Header('Cache-Control', 'no-store')
  inspect(@Headers('content-type') contentType: string | undefined, @Body() body?: { title?: unknown }) {
    requireJson(contentType);
    return this.recognition.inspect(body?.title);
  }
}
