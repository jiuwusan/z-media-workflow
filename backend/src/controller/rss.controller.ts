import { BadRequestException, Body, Controller, Delete, Get, Header, Headers, Patch, Post, UseGuards } from '@nestjs/common';
import { AdminGuard } from '../middleware/admin.guard';
import { RssService } from '../service/rss.service';
import { requireJson } from '../util/http';

/** 校验根目录订阅名称，拒绝 qBittorrent 用作层级分隔符的反斜杠。 */
function readFeedName(value: unknown): string {
  if (typeof value !== 'string' || !value.trim() || /[\u0000-\u001f\u007f\\]/.test(value)) {
    throw new BadRequestException('订阅名称无效');
  }
  return value;
}

/** 校验订阅源地址，保留原始 URL 中的查询参数和编码。 */
function readFeedUrl(value: unknown): string {
  const url = typeof value === 'string' ? value.trim() : '';
  if (!/^https?:\/\//i.test(url) || /[\u0000-\u0020\u007f\\]/.test(url) || !URL.canParse(url)) {
    throw new BadRequestException('请填写有效的 HTTP 或 HTTPS 订阅地址');
  }
  return url;
}

@Controller('rss')
@UseGuards(AdminGuard)
export class RssController {
  /** 注入 qBittorrent RSS 读取服务。 */
  constructor(private readonly rss: RssService) {}

  /** 返回当前的 RSS 订阅和文章，禁止缓存可能包含私有订阅地址的响应。 */
  @Get()
  @Header('Cache-Control', 'no-store')
  readSnapshot() {
    return this.rss.readSnapshot();
  }

  /** 只接受订阅地址，在根目录新增订阅。 */
  @Post('feeds')
  @Header('Cache-Control', 'no-store')
  addFeed(
    @Headers('content-type') contentType: string | undefined,
    @Body() body?: { url?: unknown; name?: unknown },
  ) {
    requireJson(contentType);
    if (body && Object.hasOwn(body, 'name')) throw new BadRequestException('新增订阅只接受订阅地址');
    return this.rss.addFeed(readFeedUrl(body?.url));
  }

  /** 修改原订阅的地址。 */
  @Patch('feeds/url')
  @Header('Cache-Control', 'no-store')
  setFeedUrl(
    @Headers('content-type') contentType: string | undefined,
    @Body() body?: { name?: unknown; url?: unknown },
  ) {
    requireJson(contentType);
    return this.rss.setFeedUrl(readFeedName(body?.name), readFeedUrl(body?.url));
  }

  /** 删除指定根目录订阅。 */
  @Delete('feeds')
  @Header('Cache-Control', 'no-store')
  removeFeed(
    @Headers('content-type') contentType: string | undefined,
    @Body() body?: { name?: unknown },
  ) {
    requireJson(contentType);
    return this.rss.removeFeed(readFeedName(body?.name));
  }

  /** 标记单篇文章或单个订阅的全部文章为已读。 */
  @Patch('articles/read')
  @Header('Cache-Control', 'no-store')
  markAsRead(
    @Headers('content-type') contentType: string | undefined,
    @Body() body?: { name?: unknown; articleId?: unknown },
  ) {
    requireJson(contentType);
    const articleId = body?.articleId;
    if (articleId !== undefined && (typeof articleId !== 'string' || !articleId.trim())) {
      throw new BadRequestException('文章 ID 无效');
    }
    return this.rss.markAsRead(readFeedName(body?.name), articleId);
  }
}
