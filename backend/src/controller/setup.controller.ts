import { Body, Controller, Get, Header, Headers, Post } from '@nestjs/common';
import { SetupService } from '../service/setup.service';
import { Public } from '../middleware/public-route';
import { requireJson } from '../util/http';
import { readNewUserCredentials } from '../util/new-user-credentials';
import type { NewUserCredentials } from '../util/new-user-credentials';

@Public(true)
@Controller('setup')
export class SetupController {
  /** 注入处理首次初始化的服务。 */
  constructor(private readonly setup: SetupService) {}

  /** 返回站点是否已完成首次初始化。 */
  @Get('status')
  @Header('Cache-Control', 'no-store')
  status() {
    return this.setup.status();
  }

  /** 校验初始化请求的提交格式和账号字段，然后创建首位管理员。 */
  @Post('admin')
  @Header('Cache-Control', 'no-store')
  createAdmin(
    @Headers('content-type') contentType: string | undefined,
    @Body() body: NewUserCredentials | undefined,
  ) {
    requireJson(contentType);

    const { username, password } = readNewUserCredentials(body);
    return this.setup.createAdmin(username, password);
  }
}
