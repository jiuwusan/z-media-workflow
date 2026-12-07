import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { validateEnvironment } from './config/environment';
import { AuthController } from './controller/auth.controller';
import { ConfigurationController } from './controller/configuration.controller';
import { HealthController } from './controller/health.controller';
import { SessionGuard } from './controller/session.guard';
import { SetupController } from './controller/setup.controller';
import { PersistenceModule } from './persistence/persistence.module';
import { AuthService } from './service/auth.service';
import { ConfigurationService } from './service/configuration.service';
import { HealthService } from './service/health.service';
import { SetupService } from './service/setup.service';

@Module({
  imports: [
    ConfigModule.forRoot({ isGlobal: true, cache: true, validate: validateEnvironment }),
    PersistenceModule,
  ],
  controllers: [HealthController, SetupController, AuthController, ConfigurationController],
  providers: [HealthService, SetupService, AuthService, ConfigurationService, SessionGuard],
})
export class AppModule {}
