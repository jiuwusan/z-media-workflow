import { BadRequestException, Body, Controller, Delete, Get, Header, Headers, Param, Patch, Post, Req, UseGuards } from '@nestjs/common';
import { AdminGuard } from '../middleware/admin.guard';
import { UserRole } from '../model/user.entity';
import { UserService } from '../service/user.service';
import type { AuthRequest } from '../util/auth-request';
import { requireJson } from '../util/http';
import { readNewUserCredentials } from '../util/new-user-credentials';
import type { NewUserCredentials } from '../util/new-user-credentials';

type CreateUserBody = NewUserCredentials & { role?: unknown };

/** 将路由参数校验为用户表允许的正整数主键。 */
function readUserId(value: string): number {
  const id = Number(value);
  if (!/^[1-9]\d{0,9}$/.test(value) || id > 4_294_967_295) {
    throw new BadRequestException('用户 ID 无效');
  }
  return id;
}

@Controller('users')
@UseGuards(AdminGuard)
export class UserController {
  /** 注入提供用户列表和账号创建的服务。 */
  constructor(private readonly users: UserService) {}

  /** 返回管理员可查看的用户列表。 */
  @Get()
  @Header('Cache-Control', 'no-store')
  list() {
    return this.users.list();
  }

  /** 校验账号字段及角色，创建管理员或普通用户。 */
  @Post()
  @Header('Cache-Control', 'no-store')
  create(
    @Headers('content-type') contentType: string | undefined,
    @Body() body: CreateUserBody | undefined,
  ) {
    requireJson(contentType);
    const { username, password } = readNewUserCredentials(body);
    const role = body?.role;
    if (role !== UserRole.Admin && role !== UserRole.User) {
      throw new BadRequestException('请选择管理员或普通用户');
    }
    return this.users.create(username, password, role);
  }

  /** 通过布尔标记禁用或启用指定账号。 */
  @Patch(':id/status')
  @Header('Cache-Control', 'no-store')
  setDisabled(
    @Req() request: AuthRequest,
    @Param('id') id: string,
    @Headers('content-type') contentType: string | undefined,
    @Body() body: { disabled?: unknown } | undefined,
  ) {
    requireJson(contentType);
    if (typeof body?.disabled !== 'boolean') throw new BadRequestException('请提供布尔类型的禁用标记');
    return this.users.changeStatus(request.authUser.id, readUserId(id), body.disabled ? 'disable' : 'enable');
  }

  /** 软删除指定账号并使其会话失效。 */
  @Delete(':id')
  @Header('Cache-Control', 'no-store')
  delete(@Req() request: AuthRequest, @Param('id') id: string) {
    return this.users.changeStatus(request.authUser.id, readUserId(id), 'delete');
  }
}
