import { BadRequestException, Body, Controller, Get, Header, Headers, Post, Req, Res } from '@nestjs/common';
import type { Request, Response } from 'express';
import { Public } from '../middleware/public-route';
import { JellyfinSubscriptionService } from '../service/jellyfin-subscription.service';
import type { ClientFeedbackInput } from '../service/jellyfin-subscription.service';
import { requireJson } from '../util/http';

const maxFeedbackBodyBytes = 4096;

/** 提取客户端来源 IP，兼容反向代理透传的 X-Forwarded-For 首个地址。 */
function readClientIp(request: Request): string {
  const forwarded = request.headers['x-forwarded-for'];
  if (typeof forwarded === 'string' && forwarded.trim()) {
    const first = forwarded.split(',')[0]?.trim();
    if (first) return first;
  }
  return request.ip || request.socket?.remoteAddress || 'unknown';
}

@Public(true)
@Controller('jellyfin-subscription/client')
export class JellyfinSubscriptionClientController {
  /** 注入订阅客户端协议处理服务。 */
  constructor(private readonly subscriptions: JellyfinSubscriptionService) {}

  /** 面向 z-jellyfin-player 拉取个人订阅配置或增量未变更响应（允许反代映射至任意路径）。 */
  @Get('config')
  @Header('Cache-Control', 'private, no-store')
  @Header('Vary', 'Authorization, X-Client-Version-Code')
  async config(
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
    @Headers('authorization') authorization: string | undefined,
    @Headers('x-client-version-code') clientVersionHeader: string | undefined,
    @Headers('if-none-match') ifNoneMatch: string | undefined,
  ) {
    const result = await this.subscriptions.fetchClientConfig({
      clientIp: readClientIp(request),
      authorization,
      clientVersionHeader,
      ifNoneMatch,
    });
    response.setHeader('ETag', result.etag);
    return result;
  }

  /** 接收 z-jellyfin-player 上报的设备同步/应用状态反馈（限制请求体不超过 4 KiB）。 */
  @Post('feedback')
  @Header('Cache-Control', 'private, no-store')
  @Header('Vary', 'Authorization')
  async feedback(
    @Req() request: Request,
    @Headers('content-type') contentType: string | undefined,
    @Headers('content-length') contentLength: string | undefined,
    @Headers('authorization') authorization: string | undefined,
    @Body() body: ClientFeedbackInput | undefined,
  ) {
    requireJson(contentType);
    const declaredLength = contentLength ? Number(contentLength) : 0;
    if (Number.isFinite(declaredLength) && declaredLength > maxFeedbackBodyBytes) {
      throw new BadRequestException('反馈请求体超过 4 KiB 限制');
    }
    const serializedBytes = Buffer.byteLength(JSON.stringify(body ?? {}), 'utf8');
    if (serializedBytes > maxFeedbackBodyBytes) {
      throw new BadRequestException('反馈请求体超过 4 KiB 限制');
    }
    await this.subscriptions.submitClientFeedback({
      clientIp: readClientIp(request),
      authorization,
      body: body ?? {},
    });
  }
}
