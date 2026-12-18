import { BadRequestException, Controller, Get, Header, Query, Res } from '@nestjs/common';
import type { Response } from 'express';
import { Public } from '../middleware/public-route';
import { RssNotificationService } from '../service/rss-notification.service';
import { rssCallbackProofHeader } from '../util/rss-notification';

@Controller('rss/download/callback')
export class RssNotificationProbeController {
  /** 注入用于确认地址归属的通知服务。 */
  constructor(private readonly notifications: RssNotificationService) {}

  /** 响应由工具箱生成的挑战，用于确认候选地址路由到当前进程。 */
  @Public(true)
  @Get('probe')
  @Header('Cache-Control', 'no-store')
  probe(@Query('challenge') challenge: unknown, @Res({ passthrough: true }) response: Response) {
    if (typeof challenge !== 'string' || !/^[a-f0-9]{32}$/u.test(challenge)) {
      throw new BadRequestException('回调地址校验参数无效');
    }
    response.setHeader(rssCallbackProofHeader, this.notifications.probeProof(challenge));
    return { ready: true };
  }
}
