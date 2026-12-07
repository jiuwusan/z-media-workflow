import { Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { NestFactory } from '@nestjs/core';
import { EnvironmentError, type Environment } from './config/environment';

async function bootstrap(): Promise<void> {
  const { AppModule } = await import('./app.module.js');
  const app = await NestFactory.create(AppModule, { abortOnError: false });

  try {
    const config = app.get(ConfigService<Environment, true>);
    app.enableShutdownHooks();
    await app.listen(config.get('PORT', { infer: true }), config.get('HOST', { infer: true }));
  } catch (error) {
    await app.close();
    throw error;
  }
}

void bootstrap().catch((error: unknown) => {
  const message = error instanceof EnvironmentError
    ? error.message
    : '服务启动失败，请检查环境配置、监听端口和数据库服务';
  new Logger('Bootstrap').error(message);
  process.exitCode = 1;
});
