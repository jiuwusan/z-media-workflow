import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { validateEnvironment } from './config/environment';
import { HealthController } from './controller/health.controller';
import { PersistenceModule } from './persistence/persistence.module';
import { HealthService } from './service/health.service';

@Module({
  imports: [
    ConfigModule.forRoot({ isGlobal: true, cache: true, validate: validateEnvironment }),
    PersistenceModule,
  ],
  controllers: [HealthController],
  providers: [HealthService],
})
export class AppModule {}
