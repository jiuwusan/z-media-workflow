import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { validateEnvironment } from './config/environment';
import { AuthController } from './controller/auth.controller';
import { ConfigurationController } from './controller/configuration.controller';
import { HealthController } from './controller/health.controller';
import { SessionGuard } from './controller/session.guard';
import { SetupController } from './controller/setup.controller';
import { SubscriptionsController } from './controller/subscriptions.controller';
import { PersistenceModule } from './persistence/persistence.module';
import { AuthService } from './service/auth.service';
import { ConfigurationService } from './service/configuration.service';
import { HealthService } from './service/health.service';
import { SetupService } from './service/setup.service';
import { SubscriptionsService } from './service/subscriptions.service';

@Module({
  imports: [
    ConfigModule.forRoot({ isGlobal: true, cache: true, validate: validateEnvironment }),
    PersistenceModule,
  ],
  controllers: [HealthController, SetupController, AuthController, ConfigurationController, SubscriptionsController],
  providers: [HealthService, SetupService, AuthService, ConfigurationService, SubscriptionsService, SessionGuard],
})
export class AppModule {}
