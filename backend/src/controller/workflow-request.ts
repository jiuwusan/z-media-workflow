import { BadRequestException, ServiceUnavailableException, UnauthorizedException } from '@nestjs/common';
import { createHash, timingSafeEqual } from 'node:crypto';
import { isRecord } from '../util/rss-items';
import { requireJson } from './http-request';

export function objectBody(contentType: string | undefined, body: unknown): Record<string, unknown> {
  requireJson(contentType);
  if (!isRecord(body)) throw new BadRequestException('请求必须是 JSON 对象');
  return body;
}

export function torrentHash(value: unknown): string {
  if (typeof value !== 'string' || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i.test(value)) {
    throw new BadRequestException('种子 ID 无效');
  }
  return value.toLowerCase();
}

export function authorizeCallback(configured: string, authorization: string | undefined): void {
  if (!configured) throw new ServiceUnavailableException('种子通知凭据未配置');
  const hash = (value: string) => createHash('sha256').update(value).digest();
  if (!authorization || !timingSafeEqual(hash(authorization), hash('Bearer ' + configured))) {
    throw new UnauthorizedException('回调凭据无效');
  }
}
