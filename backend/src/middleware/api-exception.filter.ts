import { Catch, HttpException, HttpStatus, Logger } from '@nestjs/common';
import type { ArgumentsHost, ExceptionFilter } from '@nestjs/common';
import { HttpAdapterHost } from '@nestjs/core';
import { ApiCode } from '../model/api-response.model';
import type { ApiResponse } from '../model/api-response.model';

const businessCodes = new Map([
  [HttpStatus.BAD_REQUEST, ApiCode.InvalidRequest],
  [HttpStatus.UNAUTHORIZED, ApiCode.Unauthenticated],
  [HttpStatus.FORBIDDEN, ApiCode.Forbidden],
  [HttpStatus.NOT_FOUND, ApiCode.NotFound],
  [HttpStatus.CONFLICT, ApiCode.Conflict],
  [HttpStatus.GONE, ApiCode.SessionReplaced],
  [HttpStatus.UNSUPPORTED_MEDIA_TYPE, ApiCode.UnsupportedMediaType],
  [HttpStatus.TOO_MANY_REQUESTS, ApiCode.TooManyRequests],
  [HttpStatus.SERVICE_UNAVAILABLE, ApiCode.Unavailable],
]);

@Catch()
export class ApiExceptionFilter implements ExceptionFilter {
  private readonly logger = new Logger(ApiExceptionFilter.name);

  /** 获取 NestJS 当前使用的 HTTP 响应适配器。 */
  constructor(private readonly adapterHost: HttpAdapterHost) {}

  /** 将路由、Guard 和业务服务中的异常转换为统一响应。 */
  catch(exception: unknown, host: ArgumentsHost): void {
    const body = this.failureResponse(exception);
    const response = host.switchToHttp().getResponse();
    const { httpAdapter } = this.adapterHost;
    if (httpAdapter.isHeadersSent(response)) {
      httpAdapter.end(response);
      return;
    }

    httpAdapter.setHeader(response, 'Cache-Control', 'no-store');
    httpAdapter.reply(response, body, HttpStatus.OK);
  }

  /** 映射异常状态并保留显式提供的业务码、错误消息与附加数据。 */
  private failureResponse(exception: unknown): ApiResponse {
    if (exception instanceof HttpException) {
      const status = exception.getStatus();
      const code = businessCodes.get(status);
      if (code !== undefined || (status >= 400 && status < 500)) {
        const payload = exception.getResponse();
        const explicitCode = typeof payload === 'object' && 'code' in payload ? payload.code : undefined;
        const responseCode = typeof explicitCode === 'number'
          && explicitCode !== ApiCode.Success
          && Object.hasOwn(ApiCode, explicitCode)
          ? explicitCode
          : code ?? ApiCode.InvalidRequest;
        const message = typeof payload === 'string'
          ? payload
          : 'message' in payload ? payload.message : undefined;
        const description = Array.isArray(message) ? message.join('；') : message;
        const data = typeof payload === 'object' && 'data' in payload ? payload.data : undefined;
        return {
          code: responseCode,
          message: typeof description === 'string' && description ? description : exception.message,
          ...(data === undefined ? {} : { data }),
        };
      }
    }

    const statusCode = (exception as { statusCode?: unknown } | null)?.statusCode;
    if (typeof statusCode === 'number' && statusCode >= 400 && statusCode < 500) {
      return { code: businessCodes.get(statusCode) ?? ApiCode.InvalidRequest, message: '请求格式无效' };
    }

    // 日志保留异常类型和堆栈位置，跳过可能包含请求内容或 SQL 参数的首行。
    const reason = exception instanceof Error ? exception.name : 'Unknown error';
    const frames = exception instanceof Error ? exception.stack?.split('\n').slice(1).join('\n') : undefined;
    this.logger.error(reason, frames);
    return { code: ApiCode.InternalError, message: '服务器内部错误' };
  }
}
