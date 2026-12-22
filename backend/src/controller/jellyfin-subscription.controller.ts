import { Body, Controller, Delete, Get, Header, Headers, Param, Post, Put } from '@nestjs/common';
import { JellyfinSubscriptionAdminService } from '../service/jellyfin-subscription-admin.service';
import type {
  AdoptManagedJellyfinUserInput,
  CreateManagedJellyfinUserInput,
  ResetManagedUserPasswordInput,
  SaveJellyfinSubscriptionSettingsInput,
  UpdateManagedUserLibrariesInput,
} from '../service/jellyfin-subscription-admin.service';
import { requireJson } from '../util/http';

@Controller('jellyfin-subscription')
export class JellyfinSubscriptionController {
  /** 注入 Jellyfin 订阅管理服务。 */
  constructor(private readonly admin: JellyfinSubscriptionAdminService) {}

  /** 读取全局连接与唯一 HTTP 代理设置摘要。 */
  @Get('settings')
  @Header('Cache-Control', 'no-store')
  settings() {
    return this.admin.getSettings();
  }

  /** 保存客户端覆盖地址与唯一 HTTP 代理，并自动同步受影响的启用订阅。 */
  @Put('settings')
  @Header('Cache-Control', 'no-store')
  saveSettings(
    @Headers('content-type') contentType: string | undefined,
    @Body() body: SaveJellyfinSubscriptionSettingsInput | undefined,
  ) {
    requireJson(contentType);
    return this.admin.saveSettings(body ?? {});
  }

  /** 读取全局 Jellyfin 实例的全部媒体库列表。 */
  @Get('jellyfin/libraries')
  @Header('Cache-Control', 'no-store')
  libraries() {
    return this.admin.listLibraries();
  }

  /** 读取尚未纳入托管的 Jellyfin 普通用户列表。 */
  @Get('jellyfin/unmanaged-users')
  @Header('Cache-Control', 'no-store')
  unmanagedUsers() {
    return this.admin.listUnmanagedUsers();
  }

  /** 读取本地托管用户列表，并与 Jellyfin 实时对齐媒体库权限与存活状态。 */
  @Get('users')
  @Header('Cache-Control', 'no-store')
  users() {
    return this.admin.listManagedUsers();
  }

  /** 新建 Jellyfin 普通用户、写入媒体库权限并纳入托管表。 */
  @Post('users')
  @Header('Cache-Control', 'no-store')
  createUser(
    @Headers('content-type') contentType: string | undefined,
    @Body() body: CreateManagedJellyfinUserInput | undefined,
  ) {
    requireJson(contentType);
    return this.admin.createManagedUser(body ?? {});
  }

  /** 纳管已有 Jellyfin 普通用户（校验密码或重置密码后写入托管表）。 */
  @Post('users/adopt')
  @Header('Cache-Control', 'no-store')
  adoptUser(
    @Headers('content-type') contentType: string | undefined,
    @Body() body: AdoptManagedJellyfinUserInput | undefined,
  ) {
    requireJson(contentType);
    return this.admin.adoptManagedUser(body ?? {});
  }

  /** 合并更新指定托管用户在 Jellyfin 中的可访问媒体库权限。 */
  @Put('users/:id/libraries')
  @Header('Cache-Control', 'no-store')
  updateUserLibraries(
    @Param('id') id: string,
    @Headers('content-type') contentType: string | undefined,
    @Body() body: UpdateManagedUserLibrariesInput | undefined,
  ) {
    requireJson(contentType);
    return this.admin.updateManagedUserLibraries(id, body ?? {});
  }

  /** 重置托管用户密码并自动同步关联的启用订阅。 */
  @Post('users/:id/password')
  @Header('Cache-Control', 'no-store')
  resetUserPassword(
    @Param('id') id: string,
    @Headers('content-type') contentType: string | undefined,
    @Body() body: ResetManagedUserPasswordInput | undefined,
  ) {
    requireJson(contentType);
    return this.admin.resetManagedUserPassword(id, body ?? {});
  }

  /** 移除本地托管用户记录（不删除 Jellyfin 账号）。 */
  @Delete('users/:id')
  @Header('Cache-Control', 'no-store')
  deleteUser(@Param('id') id: string) {
    return this.admin.deleteManagedUser(id);
  }
}
