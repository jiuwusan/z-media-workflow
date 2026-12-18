import { HttpStatus } from '@nestjs/common';
import { ExpressAdapter } from '@nestjs/platform-express';
import type { Response } from 'express';

/** 统一实际发送的 HTTP 状态，接口结果由 JSON 响应中的 code 表示。 */
export class ApiHttpAdapter extends ExpressAdapter {
  /** 覆盖 NestJS 路由默认状态，使 POST 等接口也统一返回 HTTP 200。 */
  override reply(response: Response, body: unknown, _statusCode?: number) {
    return super.reply(response, body, HttpStatus.OK);
  }
}
