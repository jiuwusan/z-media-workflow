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
import { WorkflowController, WorkflowEventsController } from './controller/workflow.controller';
import { PersistenceModule } from './persistence/persistence.module';
import { AuthService } from './service/auth.service';
import { ConfigurationService } from './service/configuration.service';
import { DownloadDispatcherService } from './service/download-dispatcher.service';
import { DownloadIntegrationsService } from './service/download-integrations.service';
import { DownloadPlannerService } from './service/download-planner.service';
import { DownloadRulesService } from './service/download-rules.service';
import { DownloadSchedulerService } from './service/download-scheduler.service';
import { HealthService } from './service/health.service';
import { JellyfinService } from './service/jellyfin.service';
import { MediaWorkflowService } from './service/media-workflow.service';
import { SetupService } from './service/setup.service';
import { SubscriptionsService } from './service/subscriptions.service';
import { TorrentWorkflowService } from './service/torrent-workflow.service';
import { WorkflowSettingsService } from './service/workflow-settings.service';
import { WorkflowTaskService } from './service/workflow-task.service';

@Module({
  imports: [
    ConfigModule.forRoot({ isGlobal: true, cache: true, validate: validateEnvironment }),
    PersistenceModule,
  ],
  controllers: [
    HealthController, SetupController, AuthController, ConfigurationController, SubscriptionsController,
    DownloadRulesController, DownloadCompletionController,
    WorkflowController, WorkflowEventsController,
  ],
  providers: [
    HealthService, SetupService, AuthService, ConfigurationService, SubscriptionsService, SessionGuard,
    DownloadIntegrationsService, DownloadRulesService, DownloadPlannerService, DownloadDispatcherService, DownloadSchedulerService,
    JellyfinService, MediaWorkflowService, TorrentWorkflowService, WorkflowSettingsService, WorkflowTaskService,
  ],
})
export class AppModule {}
