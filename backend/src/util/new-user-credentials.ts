import { BadRequestException } from '@nestjs/common';
import { isValidNewPassword } from './password';

export type NewUserCredentials = {
  username?: unknown;
  password?: unknown;
};

/** 校验创建账号所需的用户名和初始密码，统一去除用户名首尾空白。 */
export function readNewUserCredentials(body?: NewUserCredentials) {
  const username = typeof body?.username === 'string' ? body.username.trim() : '';
  const password = body?.password;
  if (!username || username.length > 64) {
    throw new BadRequestException('用户名长度须为 1–64 个字符');
  }
  if (!isValidNewPassword(password)) {
    throw new BadRequestException('密码须为 8–128 个字符，包含英文字母和数字');
  }
  return { username, password };
}
