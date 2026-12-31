import { Module } from '@nestjs/common';
import { APP_FILTER, APP_GUARD, APP_INTERCEPTOR } from '@nestjs/core';
import { TypeOrmModule } from '@nestjs/typeorm';
import { AuthController } from './controller/auth.controller';
import { HealthController } from './controller/health.controller';
import { JellyfinSubscriptionClientController } from './controller/jellyfin-subscription-client.controller';
import { JellyfinSubscriptionController } from './controller/jellyfin-subscription.controller';
import { MediaRecognitionController } from './controller/media-recognition.controller';
import { RssDownloadController } from './controller/rss-download.controller';
import { RssDownloadCallbackController } from './controller/rss-download-callback.controller';
import { RssDownloadRulesController } from './controller/rss-download-rules.controller';
import { RssNotificationProbeController } from './controller/rss-notification-probe.controller';
import { RssMediaController } from './controller/rss-media.controller';
import { RssController } from './controller/rss.controller';
import { ScheduledTasksController } from './controller/scheduled-tasks.controller';
import { SetupController } from './controller/setup.controller';
import { SystemConfigController } from './controller/system-config.controller';
import { databaseOptions } from './database/database-options';
import { ApiExceptionFilter } from './middleware/api-exception.filter';
import { ApiResponseInterceptor } from './middleware/api-response.interceptor';
import { AuthGuard } from './middleware/auth.guard';
import { AuthService } from './service/auth.service';
import { DatabaseService } from './service/database.service';
import { DeepSeekService } from './service/deepseek.service';
import { RssMediaDeepSeekService } from './service/rss-media-deepseek.service';
import { HealthService } from './service/health.service';
import { JellyfinService } from './service/jellyfin.service';
import { JellyfinSubscriptionAdminService } from './service/jellyfin-subscription-admin.service';
import { JellyfinSubscriptionService } from './service/jellyfin-subscription.service';
import { MediaRecognitionCompletionService } from './service/media-recognition-completion.service';
import { MediaRecognitionMatcherService } from './service/media-recognition-matcher.service';
import { MediaRecognitionScheduleService } from './service/media-recognition-schedule.service';
import { MediaRecognitionService } from './service/media-recognition.service';
import { MessageNotificationService } from './service/message-notification.service';
import { QBittorrentDownloadService } from './service/qbittorrent-download.service';
import { RedisService } from './service/redis.service';
import { RssDownloadMatchService } from './service/rss-download-match.service';
import { RssDownloadPreferencesService } from './service/rss-download-preferences.service';
import { RssDownloadQueueService } from './service/rss-download-queue.service';
import { RssDownloadRulesService } from './service/rss-download-rules.service';
import { RssQueueDeliveryService } from './service/rss-queue-delivery.service';
import { RssDownloadSyncService } from './service/rss-download-sync.service';
import { RssNotificationService } from './service/rss-notification.service';
import { RssDownloadReplacementService } from './service/rss-download-replacement.service';
import { RssReplacementCacheService } from './service/rss-replacement-cache.service';
import { RssMediaCatalogService } from './service/rss-media-catalog.service';
import { RssMediaRecognitionService } from './service/rss-media-recognition.service';
import { RssMediaRetentionService } from './service/rss-media-retention.service';
import { RssDownloadScanService } from './service/rss-download-scan.service';
import { RssService } from './service/rss.service';
import { ScheduledTaskService } from './service/scheduled-task.service';
import { SessionService } from './service/session.service';
import { SetupService } from './service/setup.service';
import { SystemConfigService } from './service/system-config.service';
import { WorkflowNotificationService } from './service/workflow-notification.service';

@Module({
  imports: [
    TypeOrmModule.forRoot({
      ...databaseOptions(),
      autoLoadEntities: true,
      // 数据库首次被使用时再连接，避免数据库故障阻止 HTTP 服务启动。
      manualInitialization: true,
    }),
  ],
  controllers: [AuthController, HealthController, JellyfinSubscriptionClientController, JellyfinSubscriptionController, MediaRecognitionController, RssDownloadCallbackController, RssDownloadController, RssDownloadRulesController, RssMediaController, RssNotificationProbeController, RssController, ScheduledTasksController, SetupController, SystemConfigController],
  providers: [
    AuthService,
    DatabaseService,
    DeepSeekService,
    RssMediaDeepSeekService,
    HealthService,
    JellyfinService,
    JellyfinSubscriptionAdminService,
    JellyfinSubscriptionService,
    MediaRecognitionCompletionService,
    MediaRecognitionMatcherService,
    MediaRecognitionScheduleService,
    MediaRecognitionService,
    MessageNotificationService,
    QBittorrentDownloadService,
    RedisService,
    RssDownloadMatchService,
    RssDownloadPreferencesService,
    RssDownloadQueueService,
    RssDownloadRulesService,
    RssQueueDeliveryService,
    RssDownloadSyncService,
    RssNotificationService,
    RssDownloadReplacementService,
    RssReplacementCacheService,
    RssMediaCatalogService,
    RssMediaRecognitionService,
    RssMediaRetentionService,
    RssDownloadScanService,
    RssService,
    ScheduledTaskService,
    SessionService,
    SetupService,
    SystemConfigService,
    WorkflowNotificationService,
    { provide: APP_GUARD, useClass: AuthGuard },
    { provide: APP_INTERCEPTOR, useClass: ApiResponseInterceptor },
    { provide: APP_FILTER, useClass: ApiExceptionFilter },
  ],
})
export class AppModule {}
