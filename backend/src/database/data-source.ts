import 'reflect-metadata';
import { DataSource } from 'typeorm';
import { databaseOptions } from './database-options';

/** 为 TypeORM 迁移命令提供与 NestJS 共用连接配置的数据源。 */
export default new DataSource(databaseOptions());
