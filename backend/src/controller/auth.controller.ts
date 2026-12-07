import { Body, Controller, Get, Header, Headers, HttpCode, Post, Req, Res, UseGuards } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { isIP } from 'node:net';
import type { Environment } from '../config/environment';
import { AuthService, SESSION_MAX_AGE } from '../service/auth.service';
import { readCredentials, requireJson } from './http-request';
import { readSessionToken, sessionCookie } from '../util/session-cookie';
import { SessionGuard } from './session.guard';

interface CookieResponse {
  setHeader(name: string, value: string): void;
}

@Controller('auth')
export class AuthController {
  constructor(
    private readonly auth: AuthService,
    private readonly config: ConfigService<Environment, true>,
  ) {}

  @Post('login')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  async login(
    @Headers('content-type') contentType: string | undefined,
    @Headers('cookie') cookie: string | undefined,
    @Headers('x-forwarded-for') forwardedFor: string | undefined,
    @Req() request: { socket: { remoteAddress?: string } },
    @Body() body: unknown,
    @Res({ passthrough: true }) response: CookieResponse,
  ) {
    requireJson(contentType);
    const { username, password } = readCredentials(body);
    const forwardedAddress = this.config.get('LOGIN_TRUST_PROXY', { infer: true })
      ? forwardedFor?.split(',').at(-1)?.trim()
      : undefined;
    const address = forwardedAddress && isIP(forwardedAddress) ? forwardedAddress : request.socket.remoteAddress;
    const token = await this.auth.login(username, password, address ?? '', readSessionToken(cookie));
    this.setSession(response, token, SESSION_MAX_AGE);
    return { authenticated: true };
  }

  @Get('session')
  @UseGuards(SessionGuard)
  @Header('Cache-Control', 'no-store')
  session() {
    return { authenticated: true };
  }

  @Post('logout')
  @HttpCode(204)
  @Header('Cache-Control', 'no-store')
  async logout(
    @Headers('content-type') contentType: string | undefined,
    @Headers('cookie') cookie: string | undefined,
    @Res({ passthrough: true }) response: CookieResponse,
  ) {
    requireJson(contentType);
    await this.auth.revoke(readSessionToken(cookie));
    this.setSession(response, '', 0);
  }

  private setSession(response: CookieResponse, token: string, maxAge: number): void {
    response.setHeader('Set-Cookie', sessionCookie(token, maxAge, this.config.get('SESSION_COOKIE_SECURE', { infer: true })));
  }
}
