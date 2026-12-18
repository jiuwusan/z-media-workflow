import 'reflect-metadata';
import { NestFactory } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { AppModule } from './app.module';
import { ApiHttpAdapter } from './middleware/api-http.adapter';

async function bootstrap() {
  const app = await NestFactory.create<NestExpressApplication>(AppModule, new ApiHttpAdapter());
  app.useBodyParser('json', { limit: '512kb' });
  app.setGlobalPrefix('api');
  app.enableShutdownHooks();
  await app.listen(3001, '127.0.0.1');
}

void bootstrap();
