import { Reflector } from '@nestjs/core';

/** 声明允许匿名访问的 HTTP 控制器或处理方法。 */
export const Public = Reflector.createDecorator<boolean>();

/** 在注销等会撤销会话的端点跳过换发。 */
export const SkipSessionRenewal = Reflector.createDecorator<boolean>();
