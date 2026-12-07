import {
  Body,
  ConflictException,
  Controller,
  Get,
  Header,
  Headers,
  HttpException,
  HttpStatus,
  Post,
  ServiceUnavailableException,
} from '@nestjs/common';
import { SetupService } from '../service/setup.service';
import { readCredentials, requireJson } from './http-request';

@Controller('setup')
export class SetupController {
  constructor(private readonly setup: SetupService) {}

  @Get('status')
  @Header('Cache-Control', 'no-store')
  async status() {
    try {
      return { initialized: await this.setup.isInitialized() };
    } catch {
      throw new ServiceUnavailableException('暂时无法读取初始化状态，请检查数据库及迁移');
    }
  }

  @Post()
  @Header('Cache-Control', 'no-store')
  async create(@Headers('content-type') contentType: string | undefined, @Body() body: unknown) {
    requireJson(contentType);

    const { username, password } = readCredentials(body);
    const result = await this.setup.create(username, password).catch(() => {
      throw new ServiceUnavailableException('暂时无法创建管理员，请检查数据库及迁移');
    });

    if (result === 'initialized') {
      throw new ConflictException('管理员账号已创建');
    }
    if (result === 'busy') {
      throw new HttpException('正在创建管理员，请稍后重试', HttpStatus.TOO_MANY_REQUESTS);
    }
    return { initialized: true };
  }
}
