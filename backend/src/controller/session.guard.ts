import { CanActivate, ExecutionContext, Injectable, UnauthorizedException } from '@nestjs/common';
import { AuthService } from '../service/auth.service';
import { readSessionToken } from '../util/session-cookie';

@Injectable()
export class SessionGuard implements CanActivate {
  constructor(private readonly auth: AuthService) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const { headers } = context.switchToHttp().getRequest<{ headers: { cookie?: string } }>();
    if (!await this.auth.isAuthenticated(readSessionToken(headers.cookie))) {
      throw new UnauthorizedException('请先登录');
    }

    return true;
  }
}
