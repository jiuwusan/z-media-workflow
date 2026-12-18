import { UnsupportedMediaTypeException } from '@nestjs/common';

/** 只接受 JSON 请求，阻止跨站页面通过普通表单触发写入操作。 */
export function requireJson(contentType: string | undefined): void {
  if (contentType?.split(';')[0].trim().toLowerCase() !== 'application/json') {
    throw new UnsupportedMediaTypeException('请使用 application/json 提交');
  }
}
