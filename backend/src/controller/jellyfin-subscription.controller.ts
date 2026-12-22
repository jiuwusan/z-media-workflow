import { Body, Controller, Delete, Get, Header, Headers, Param, Patch, Post, Put } from '@nestjs/common';
import { JellyfinSubscriptionAdminService } from '../service/jellyfin-subscription-admin.service';
import type {
  AdoptManagedJellyfinUserInput,
  CreateManagedJellyfinUserInput,
  ResetManagedUserPasswordInput,
  SaveJellyfinSubscriptionSettingsInput,
  UpdateManagedUserLibrariesInput,
} from '../service/jellyfin-subscription-admin.service';
import { JellyfinSubscriptionService } from '../service/jellyfin-subscription.service';
import type { SaveSubscriptionInput } from '../service/jellyfin-subscription.service';
import { requireJson } from '../util/http';

@Controller('jellyfin-subscription')
export class JellyfinSubscriptionController {
  /** 注入 Jellyfin 订阅全局配置、托管用户与订阅生命周期服务。 */
  constructor(
    private readonly admin: JellyfinSubscriptionAdminService,
    private readonly subscriptions: JellyfinSubscriptionService,
  ) {}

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

  /** 读取订阅列表（脱敏，不含令牌与密码）。 */
  @Get('subscriptions')
  @Header('Cache-Control', 'no-store')
  listSubscriptions() {
    return this.subscriptions.listSubscriptions();
  }

  /** 新建订阅并自动发布 v1，返回订阅信息与相对订阅链接。 */
  @Post('subscriptions')
  @Header('Cache-Control', 'no-store')
  createSubscription(
    @Headers('content-type') contentType: string | undefined,
    @Body() body: SaveSubscriptionInput | undefined,
  ) {
    requireJson(contentType);
    return this.subscriptions.createSubscription(body ?? {});
  }

  /** 更新订阅配置并在配置快照有实质变更时自动发布新版本。 */
  @Put('subscriptions/:id')
  @Header('Cache-Control', 'no-store')
  updateSubscription(
    @Param('id') id: string,
    @Headers('content-type') contentType: string | undefined,
    @Body() body: SaveSubscriptionInput | undefined,
  ) {
    requireJson(contentType);
    return this.subscriptions.updateSubscription(id, body ?? {});
  }

  /** 删除订阅、版本历史与设备反馈记录。 */
  @Delete('subscriptions/:id')
  @Header('Cache-Control', 'no-store')
  deleteSubscription(@Param('id') id: string) {
    return this.subscriptions.deleteSubscription(id);
  }

  /** 切换订阅启停状态。 */
  @Patch('subscriptions/:id/state')
  @Header('Cache-Control', 'no-store')
  setSubscriptionState(
    @Param('id') id: string,
    @Headers('content-type') contentType: string | undefined,
    @Body() body: { enabled?: unknown } | undefined,
  ) {
    requireJson(contentType);
    return this.subscriptions.setSubscriptionState(id, body?.enabled);
  }

  /** 按需返回订阅的相对链接，供详情页复制。 */
  @Post('subscriptions/:id/link')
  @Header('Cache-Control', 'no-store')
  subscriptionLink(@Param('id') id: string) {
    return this.subscriptions.getSubscriptionLink(id);
  }

  /** 随机轮换或手动指定订阅令牌，使旧订阅链接立即失效。 */
  @Post('subscriptions/:id/token')
  @Header('Cache-Control', 'no-store')
  rotateSubscriptionToken(
    @Param('id') id: string,
    @Headers('content-type') contentType: string | undefined,
    @Body() body: { token?: unknown } | undefined,
  ) {
    requireJson(contentType);
    return this.subscriptions.rotateSubscriptionToken(id, body?.token);
  }

  /** 读取订阅的历史版本脱敏列表。 */
  @Get('subscriptions/:id/versions')
  @Header('Cache-Control', 'no-store')
  listVersions(@Param('id') id: string) {
    return this.subscriptions.listVersions(id);
  }

  /** 回滚至指定历史版本并生成 current_revision + 1 新版本。 */
  @Post('subscriptions/:id/rollback')
  @Header('Cache-Control', 'no-store')
  rollbackVersion(
    @Param('id') id: string,
    @Headers('content-type') contentType: string | undefined,
    @Body() body: { targetRevision?: unknown; expectedRevision?: unknown } | undefined,
  ) {
    requireJson(contentType);
    return this.subscriptions.rollbackVersion(id, body ?? {});
  }

  /** 读取订阅最近 50 条设备反馈记录。 */
  @Get('subscriptions/:id/feedback')
  @Header('Cache-Control', 'no-store')
  listFeedbacks(@Param('id') id: string) {
    return this.subscriptions.listFeedbacks(id);
  }
}
