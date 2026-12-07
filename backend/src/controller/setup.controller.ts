import {
  BadRequestException,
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
  UnsupportedMediaTypeException,
} from '@nestjs/common';
import { SetupService } from '../service/setup.service';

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
    if (contentType?.split(';', 1)[0].trim().toLowerCase() !== 'application/json') {
      throw new UnsupportedMediaTypeException('请输入 JSON 格式的初始化请求');
    }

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

function readCredentials(body: unknown): { username: string; password: string } {
  if (typeof body !== 'object' || body === null || !('username' in body) || !('password' in body)) {
    throw new BadRequestException('请输入用户名和密码');
  }

  const username = typeof body.username === 'string' ? body.username.trim() : '';
  const password = body.password;
  if (!/^[\p{L}\p{N}_.-]{2,32}$/u.test(username)) {
    throw new BadRequestException('用户名须为 2 至 32 位字母、数字、下划线、点或连字符');
  }
  if (typeof password !== 'string' || password.length < 8 || password.length > 128 || !password.trim()) {
    throw new BadRequestException('密码须为 8 至 128 个字符');
  }
  return { username, password };
}
