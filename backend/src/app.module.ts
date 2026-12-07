import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { validateEnvironment } from './config/environment';
import { AuthController } from './controller/auth.controller';
import { ConfigurationController } from './controller/configuration.controller';
import { DownloadCompletionController, DownloadRulesController } from './controller/download-rules.controller';
import { HealthController } from './controller/health.controller';
import { SessionGuard } from './controller/session.guard';
import { SetupController } from './controller/setup.controller';
import { SubscriptionsController } from './controller/subscriptions.controller';
import { PersistenceModule } from './persistence/persistence.module';
import { AuthService } from './service/auth.service';
import { ConfigurationService } from './service/configuration.service';
import { DownloadDispatcherService } from './service/download-dispatcher.service';
import { DownloadIntegrationsService } from './service/download-integrations.service';
import { DownloadPlannerService } from './service/download-planner.service';
import { DownloadRulesService } from './service/download-rules.service';
import { DownloadSchedulerService } from './service/download-scheduler.service';
import { HealthService } from './service/health.service';
import { SetupService } from './service/setup.service';
import { SubscriptionsService } from './service/subscriptions.service';

@Module({
  imports: [
    ConfigModule.forRoot({ isGlobal: true, cache: true, validate: validateEnvironment }),
    PersistenceModule,
  ],
  controllers: [
    HealthController, SetupController, AuthController, ConfigurationController, SubscriptionsController,
    DownloadRulesController, DownloadCompletionController,
  ],
  providers: [
    HealthService, SetupService, AuthService, ConfigurationService, SubscriptionsService, SessionGuard,
    DownloadIntegrationsService, DownloadRulesService, DownloadPlannerService, DownloadDispatcherService, DownloadSchedulerService,
  ],
})
export class AppModule {}
