import { BadRequestException, Body, Controller, Delete, Get, Header, Headers, Param, Patch, Post } from '@nestjs/common';
import { RssService } from '../service/rss.service';
import { requireJson } from '../util/http';
import { isJsonObject } from '../util/rss-items';

@Controller('rss')
export class RssController {
  /** 注入系统自管 RSS 订阅与文章缓存服务。 */
  constructor(private readonly rss: RssService) {}

  /** 纯本地只读返回当前全部订阅源和缓存文章，禁止浏览器缓存可能含私有订阅参数的响应。 */
  @Get()
  @Header('Cache-Control', 'no-store')
  readSnapshot() {
    return this.rss.readSnapshot();
  }

  /** 新增订阅源：支持填写订阅地址、可选名称、可选单源保留篇数上限与启用状态，即时校验上游 XML 并写入首批文章。 */
  @Post('feeds')
  @Header('Cache-Control', 'no-store')
  addFeed(
    @Headers('content-type') contentType: string | undefined,
    @Body() body: unknown,
  ) {
    requireJson(contentType);
    if (!isJsonObject(body)) throw new BadRequestException('请求参数格式无效');
    return this.rss.addFeed({
      url: body.url as string,
      ...(body.name !== undefined ? { name: body.name as string } : {}),
      ...(body.maxArticles !== undefined ? { maxArticles: body.maxArticles as number } : {}),
      ...(body.enabled !== undefined ? { enabled: body.enabled as boolean } : {}),
    });
  }

  /** 编辑指定 UUID 的订阅源（名称、订阅地址、保留篇数上限、启用开关）。 */
  @Patch('feeds/:id')
  @Header('Cache-Control', 'no-store')
  updateFeed(
    @Param('id') id: string,
    @Headers('content-type') contentType: string | undefined,
    @Body() body: unknown,
  ) {
    requireJson(contentType);
    if (!isJsonObject(body)) throw new BadRequestException('请求参数格式无效');
    return this.rss.updateFeed(id, {
      ...(body.name !== undefined ? { name: body.name as string } : {}),
      ...(body.url !== undefined ? { url: body.url as string } : {}),
      ...(body.maxArticles !== undefined ? { maxArticles: body.maxArticles as number } : {}),
      ...(body.enabled !== undefined ? { enabled: body.enabled as boolean } : {}),
    });
  }

  /** 删除指定 UUID 的订阅源（若已被下载规则绑定则返回 1409 冲突提示）。 */
  @Delete('feeds/:id')
  @Header('Cache-Control', 'no-store')
  removeFeed(@Param('id') id: string) {
    return this.rss.removeFeed(id);
  }

  /** 显式触发单源或全部启用订阅源的上游 XML 拉取同步（遵守单源 60 秒冷却）。 */
  @Post('sync')
  @Header('Cache-Control', 'no-store')
  sync(
    @Headers('content-type') contentType: string | undefined,
    @Body() body?: unknown,
  ) {
    requireJson(contentType);
    if (body !== undefined && body !== null && !isJsonObject(body)) {
      throw new BadRequestException('同步参数格式无效');
    }
    const feedId = isJsonObject(body) && body.feedId !== undefined
      ? (typeof body.feedId === 'string' ? body.feedId : '')
      : undefined;
    return this.rss.sync(feedId !== undefined ? { feedId } : undefined);
  }

  /** 纯本地标记单篇文章或指定订阅源的全部文章为已读。 */
  @Patch('articles/read')
  @Header('Cache-Control', 'no-store')
  markAsRead(
    @Headers('content-type') contentType: string | undefined,
    @Body() body: unknown,
  ) {
    requireJson(contentType);
    if (!isJsonObject(body)) throw new BadRequestException('请求参数格式无效');
    const feedId = body.feedId !== undefined
      ? (typeof body.feedId === 'string' ? body.feedId : '')
      : undefined;
    const name = body.name !== undefined
      ? (typeof body.name === 'string' ? body.name : '')
      : undefined;
    const articleId = body.articleId;
    if (articleId !== undefined && (typeof articleId !== 'string' || !articleId.trim())) {
      throw new BadRequestException('文章 ID 无效');
    }
    return this.rss.markAsRead({ feedId, name, articleId });
  }
}
