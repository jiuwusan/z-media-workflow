import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { validateEnvironment } from './config/environment';
import { HealthController } from './controller/health.controller';
import { SetupController } from './controller/setup.controller';
import { PersistenceModule } from './persistence/persistence.module';
import { HealthService } from './service/health.service';
import { SetupService } from './service/setup.service';

@Module({
  imports: [
    ConfigModule.forRoot({ isGlobal: true, cache: true, validate: validateEnvironment }),
    PersistenceModule,
  ],
  controllers: [HealthController, SetupController],
  providers: [HealthService, SetupService],
})
export class AppModule {}
