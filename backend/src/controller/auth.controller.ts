import { BadRequestException, Body, Controller, Get, Header, Headers, Post, Req, Res } from '@nestjs/common';
import type { Request, Response } from 'express';
import { Public, SkipSessionRenewal } from '../middleware/public-route';
import { AuthService } from '../service/auth.service';
import { readSessionToken, sessionCookie, sessionCookieOptions, sessionSeconds } from '../util/auth-request';
import type { AuthRequest } from '../util/auth-request';
import { requireJson } from '../util/http';

type LoginCredentials = { username?: unknown; password?: unknown };

@Controller('auth')
export class AuthController {
  /** 注入处理登录校验和会话管理的服务。 */
  constructor(private readonly auth: AuthService) {}

  /** 接收账号密码并在校验成功后写入 HttpOnly 会话 Cookie。 */
  @Public(true)
  @Post('login')
  @Header('Cache-Control', 'no-store')
  async login(
    @Headers('content-type') contentType: string | undefined,
    @Body() body: LoginCredentials | undefined,
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
  ) {
    requireJson(contentType);
    const username = typeof body?.username === 'string' ? body.username.trim() : '';
    const password = body?.password;
    if (!username || username.length > 64 || typeof password !== 'string' || !password || password.length > 128) {
      throw new BadRequestException('请输入有效的账号和密码');
    }

    const { user, token } = await this.auth.login(username, password, readSessionToken(request));
    response.cookie(sessionCookie, token, { ...sessionCookieOptions(), maxAge: sessionSeconds * 1000 });
    return user;
  }

  /** 返回通过全局 Guard 校验后的当前账号。 */
  @Get('me')
  @Header('Cache-Control', 'no-store')
  me(@Req() request: AuthRequest) {
    return request.authUser;
  }

  /** 删除当前服务端会话并清除浏览器 Cookie。 */
  @SkipSessionRenewal(true)
  @Post('logout')
  @Header('Cache-Control', 'no-store')
  async logout(@Req() request: AuthRequest, @Res({ passthrough: true }) response: Response) {
    await this.auth.logout(request.sessionToken);
    response.clearCookie(sessionCookie, sessionCookieOptions());
  }
}
