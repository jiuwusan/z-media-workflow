import { createHash, timingSafeEqual } from 'node:crypto';
import { BadRequestException, Body, Controller, ForbiddenException, Headers, Post, Query } from '@nestjs/common';
import { Public } from '../middleware/public-route';
import { requireJson } from '../util/http';
import { RssDownloadSyncService } from '../service/rss-download-sync.service';
import { RssNotificationService } from '../service/rss-notification.service';

@Controller('rss/download')
export class RssDownloadCallbackController {
  /** 注入回调接收和令牌配置。 */
  constructor(
    private readonly sync: RssDownloadSyncService,
    private readonly notifications: RssNotificationService,
  ) {}

  /** 验证令牌，接收 POST JSON 通知并投递回调事件。 */
  @Public(true)
  @Post('callback')
  async receive(@Headers('authorization') authorization: string | undefined, @Body() body?: {
    event?: unknown; torrentHash?: unknown; category?: unknown;
  }, @Headers('content-type') contentType?: string, @Query('category') queryCategory?: unknown) {
    requireJson(contentType);
    const supplied = authorization?.startsWith('Bearer ') ? authorization.slice(7) : '';
    const digest = (value: string) => createHash('sha256').update(value).digest();
    const expected = supplied ? await this.notifications.callbackToken() : undefined;
    if (!expected || !timingSafeEqual(digest(expected), digest(supplied))) {
      throw new ForbiddenException('qBittorrent 回调令牌未配置或无效');
    }
    const category = body?.category === undefined ? queryCategory : body.category;
    if ((body?.event !== 'added' && body?.event !== 'completed')
        || typeof body.torrentHash !== 'string' || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/iu.test(body.torrentHash)
        || (category !== undefined && (typeof category !== 'string' || category.length > 255))) {
      throw new BadRequestException('qBittorrent 回调参数无效');
    }
    const result = await this.sync.receive({ event: body.event, torrentHash: body.torrentHash.toLowerCase(), category });
    if (result.accepted) await this.notifications.recordReceipt(body.event).catch(() => undefined);
    return result;
  }
}
