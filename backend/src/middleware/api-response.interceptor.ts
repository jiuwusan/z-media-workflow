import { Injectable } from '@nestjs/common';
import type { CallHandler, ExecutionContext, NestInterceptor } from '@nestjs/common';
import { map } from 'rxjs';
import type { Observable } from 'rxjs';
import { ApiCode } from '../model/api-response.model';
import type { ApiResponse } from '../model/api-response.model';

@Injectable()
export class ApiResponseInterceptor implements NestInterceptor {
  /** 包装成功的接口返回值，空结果只返回业务码和消息。 */
  intercept(_context: ExecutionContext, next: CallHandler): Observable<ApiResponse> {
    return next.handle().pipe(map(data => ({
      code: ApiCode.Success,
      message: '成功',
      ...(data === undefined ? {} : { data }),
    })));
  }
}
