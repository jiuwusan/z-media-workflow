import { CanActivate, ExecutionContext, ForbiddenException, Injectable, UnauthorizedException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { SessionService } from '../service/session.service';
import { readSessionToken } from '../util/auth-request';
import type { AuthRequest } from '../util/auth-request';
import { Public } from './public-route';

@Injectable()
export class AuthGuard implements CanActivate {
  /** 注入路由元数据读取器和会话服务。 */
  constructor(private readonly reflector: Reflector, private readonly sessions: SessionService) {}

  /** 放行公开接口，为其他接口验证会话并校验写请求标头。 */
  async canActivate(context: ExecutionContext): Promise<boolean> {
    if (this.reflector.getAllAndOverride(Public, [context.getHandler(), context.getClass()])) return true;

    const request = context.switchToHttp().getRequest<AuthRequest>();
    const token = readSessionToken(request);
    const user = token ? await this.sessions.findUser(token) : null;
    if (!token || !user) throw new UnauthorizedException('请先登录');

    // 跨站 HTML 表单无法设置这个标头，可以阻止浏览器携带 Cookie 的跨站写请求。
    if (!['GET', 'HEAD', 'OPTIONS'].includes(request.method) && request.get('x-media-workflow-request') !== '1') {
      throw new ForbiddenException('缺少请求验证标头');
    }

    request.authUser = user;
    request.sessionToken = token;
    return true;
  }
}
