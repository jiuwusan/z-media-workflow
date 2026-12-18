import { CanActivate, ExecutionContext, ForbiddenException, Injectable } from '@nestjs/common';
import { UserRole } from '../model/user.entity';
import type { AuthRequest } from '../util/auth-request';

@Injectable()
export class AdminGuard implements CanActivate {
  /** 在全局会话检查之后确认当前账号具备管理员权限。 */
  canActivate(context: ExecutionContext): boolean {
    const request = context.switchToHttp().getRequest<AuthRequest>();
    if (request.authUser?.role !== UserRole.Admin) {
      throw new ForbiddenException('需要管理员权限');
    }
    return true;
  }
}
