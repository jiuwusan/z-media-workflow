import { Module } from '@nestjs/common';
import { APP_FILTER, APP_GUARD, APP_INTERCEPTOR } from '@nestjs/core';
import { TypeOrmModule } from '@nestjs/typeorm';
import { AuthController } from './controller/auth.controller';
import { HealthController } from './controller/health.controller';
import { MediaRecognitionController } from './controller/media-recognition.controller';
import { RssDownloadController } from './controller/rss-download.controller';
import { RssDownloadCallbackController } from './controller/rss-download-callback.controller';
import { RssNotificationProbeController } from './controller/rss-notification-probe.controller';
import { RssMediaController } from './controller/rss-media.controller';
import { RssController } from './controller/rss.controller';
import { SetupController } from './controller/setup.controller';
import { SystemConfigController } from './controller/system-config.controller';
import { UserController } from './controller/user.controller';
import { databaseOptions } from './database/database-options';
import { AdminGuard } from './middleware/admin.guard';
import { ApiExceptionFilter } from './middleware/api-exception.filter';
import { ApiResponseInterceptor } from './middleware/api-response.interceptor';
import { AuthGuard } from './middleware/auth.guard';
import { AuthService } from './service/auth.service';
import { DatabaseService } from './service/database.service';
import { DeepSeekService } from './service/deepseek.service';
import { RssMediaDeepSeekService } from './service/rss-media-deepseek.service';
import { HealthService } from './service/health.service';
import { JellyfinService } from './service/jellyfin.service';
import { MediaRecognitionCompletionService } from './service/media-recognition-completion.service';
import { MediaRecognitionMatcherService } from './service/media-recognition-matcher.service';
import { MediaRecognitionService } from './service/media-recognition.service';
import { MessageNotificationService } from './service/message-notification.service';
import { QBittorrentDownloadService } from './service/qbittorrent-download.service';
import { RedisService } from './service/redis.service';
import { RssDownloadMatchService } from './service/rss-download-match.service';
import { RssDownloadPreferencesService } from './service/rss-download-preferences.service';
import { RssDownloadQueueService } from './service/rss-download-queue.service';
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
import { SessionService } from './service/session.service';
import { SetupService } from './service/setup.service';
import { SystemConfigService } from './service/system-config.service';
import { UserService } from './service/user.service';

@Module({
  imports: [
    TypeOrmModule.forRoot({
      ...databaseOptions(),
      autoLoadEntities: true,
      // 数据库首次被使用时再连接，避免数据库故障阻止 HTTP 服务启动。
      manualInitialization: true,
    }),
  ],
  controllers: [AuthController, HealthController, MediaRecognitionController, RssDownloadCallbackController, RssDownloadController, RssMediaController, RssNotificationProbeController, RssController, SetupController, SystemConfigController, UserController],
  providers: [
    AdminGuard,
    AuthService,
    DatabaseService,
    DeepSeekService,
    RssMediaDeepSeekService,
    HealthService,
    JellyfinService,
    MediaRecognitionCompletionService,
    MediaRecognitionMatcherService,
    MediaRecognitionService,
    MessageNotificationService,
    QBittorrentDownloadService,
    RedisService,
    RssDownloadMatchService,
    RssDownloadPreferencesService,
    RssDownloadQueueService,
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
    SessionService,
    SetupService,
    SystemConfigService,
    UserService,
    { provide: APP_GUARD, useClass: AuthGuard },
    { provide: APP_INTERCEPTOR, useClass: ApiResponseInterceptor },
    { provide: APP_FILTER, useClass: ApiExceptionFilter },
  ],
})
export class AppModule {}
