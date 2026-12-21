import { CanActivate, ExecutionContext, ForbiddenException, GoneException, Injectable, UnauthorizedException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import type { Response } from 'express';
import { SessionService } from '../service/session.service';
import { readSessionToken, sessionCookie, sessionCookieOptions, sessionSeconds } from '../util/auth-request';
import type { AuthRequest } from '../util/auth-request';
import { Public, SkipSessionRenewal } from './public-route';

@Injectable()
export class AuthGuard implements CanActivate {
  /** 注入路由元数据读取器和会话服务。 */
  constructor(private readonly reflector: Reflector, private readonly sessions: SessionService) {}

  /** 放行公开接口，为其他接口验证会话并校验写请求标头。 */
  async canActivate(context: ExecutionContext): Promise<boolean> {
    if (this.reflector.getAllAndOverride(Public, [context.getHandler(), context.getClass()])) return true;

    const request = context.switchToHttp().getRequest<AuthRequest>();
    const token = readSessionToken(request);
    // 跨站 HTML 表单无法设置这个标头，可以阻止浏览器携带 Cookie 的跨站写请求。
    const validRequest = ['GET', 'HEAD', 'OPTIONS'].includes(request.method) || request.get('x-media-workflow-request') === '1';
    const skipRenewal = this.reflector.getAllAndOverride(SkipSessionRenewal, [context.getHandler(), context.getClass()]);
    const session = token ? await this.sessions.authenticate(token, validRequest && !skipRenewal) : null;
    if (session === 'replaced') throw new GoneException('会话已换发，请重试');
    if (!token || !session) throw new UnauthorizedException('请先登录');
    if (!validRequest) throw new ForbiddenException('缺少请求验证标头');

    if (session.replacement) {
      const response = context.switchToHttp().getResponse<Response>();
      response.setHeader('Cache-Control', 'no-store');
      response.cookie(sessionCookie, session.replacement, { ...sessionCookieOptions(), maxAge: sessionSeconds * 1000 });
    }

    request.authUser = session.user;
    request.sessionToken = session.replacement ?? token;
    return true;
  }
}
