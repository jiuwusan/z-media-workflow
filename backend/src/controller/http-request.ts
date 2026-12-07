import { BadRequestException, UnsupportedMediaTypeException } from '@nestjs/common';

export function readCredentials(body: unknown): { username: string; password: string } {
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

export function requireJson(contentType: string | undefined): void {
  if (contentType?.split(';', 1)[0].trim().toLowerCase() !== 'application/json') {
    throw new UnsupportedMediaTypeException('请求必须使用 JSON 格式');
  }
}
