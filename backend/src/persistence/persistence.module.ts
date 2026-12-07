import { Module } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { TypeOrmModule } from '@nestjs/typeorm';
import { DataSource } from 'typeorm';
import type { Environment } from '../config/environment';
import { AdministratorRepository } from './administrator.repository';
import { DownloadRulesRepository } from './download-rules.repository';
import { mysqlOptions } from './mysql-options';
import { RedisConnection } from './redis.connection';
import { SettingsRepository } from './settings.repository';
import { WorkflowRepository } from './workflow.repository';

@Module({
  imports: [
    TypeOrmModule.forRootAsync({
      inject: [ConfigService],
      useFactory: (config: ConfigService<Environment, true>) => ({
        ...mysqlOptions((key) => config.get(key, { infer: true })),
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
  providers: [AdministratorRepository, DownloadRulesRepository, RedisConnection, SettingsRepository, WorkflowRepository],
  exports: [AdministratorRepository, DownloadRulesRepository, RedisConnection, SettingsRepository, WorkflowRepository],
})
export class PersistenceModule {}
