import { Module } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { TypeOrmModule } from '@nestjs/typeorm';
import { DataSource } from 'typeorm';
import type { Environment } from '../config/environment';
import { RedisConnection } from './redis.connection';

@Module({
  imports: [
    TypeOrmModule.forRootAsync({
      inject: [ConfigService],
      useFactory: (config: ConfigService<Environment, true>) => ({
        type: 'mysql',
        host: config.get('MYSQL_HOST', { infer: true }),
        port: config.get('MYSQL_PORT', { infer: true }),
        username: config.get('MYSQL_USER', { infer: true }),
        password: config.get('MYSQL_PASSWORD', { infer: true }),
        database: config.get('MYSQL_DATABASE', { infer: true }),
        charset: 'utf8mb4',
        connectTimeout: 3000,
        ssl: config.get('MYSQL_TLS', { infer: true })
          ? { rejectUnauthorized: true, verifyIdentity: true }
          : undefined,
        extra: {
          waitForConnections: false,
          allowPublicKeyRetrieval: config.get('MYSQL_ALLOW_PUBLIC_KEY_RETRIEVAL', { infer: true }),
        },
        autoLoadEntities: true,
        synchronize: false,
        retryAttempts: 1,
      }),
      dataSourceFactory: async (options) => {
        if (!options) {
          throw new Error('缺少 MySQL 连接配置');
        }

        try {
          return await new DataSource(options).initialize();
        } catch {
          throw new Error('无法初始化 MySQL，请检查服务状态和 MYSQL_* 配置');
        }
      },
    }),
  ],
  providers: [RedisConnection],
  exports: [RedisConnection],
})
export class PersistenceModule {}
