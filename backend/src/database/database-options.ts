import type { DataSourceOptions } from 'typeorm';
import { JellyfinSubscriptionFeedback } from '../model/jellyfin-subscription-feedback.entity';
import { JellyfinSubscriptionVersion } from '../model/jellyfin-subscription-version.entity';
import { JellyfinSubscription } from '../model/jellyfin-subscription.entity';
import { JellyfinUser } from '../model/jellyfin-user.entity';
import { MediaRecognitionRecord } from '../model/media-recognition.entity';
import { MediaTechnicalOption } from '../model/media-technical-option.entity';
import { InitializeSchema1796774420000 } from '../model/migrations/1796774420000_initialize_schema';
import { CreateMediaRecognitionRecords1797004800000 } from '../model/migrations/1797004800000_create_media_recognition_records';
import { AddRssMediaTimestamps1797177600000 } from '../model/migrations/1797177600000_add_rss_media_timestamps';
import { AddRssMediaStatus1797382800000 } from '../model/migrations/1797382800000_add_rss_media_status';
import { ChangeRssMediaSeasonNumberToList1797406200000 } from '../model/migrations/1797406200000_change_rss_media_season_number_to_list';
import { AddRssDownloadsTitle1797408200000 } from '../model/migrations/1797408200000_add_rss_downloads_title';
import { AddRssMediaMixedDir1797482400000 } from '../model/migrations/1797482400000_add_rss_media_mixed_dir';
import { AddWebhookSystemConfigs1797487200000 } from '../model/migrations/1797487200000_add_webhook_system_configs';
import { MigrateSingleAdminToSystemConfigs1797558000000 } from '../model/migrations/1797558000000_migrate_single_admin_to_system_configs';
import { CreateJellyfinSubscriptions1797938100000 } from '../model/migrations/1797938100000_create_jellyfin_subscriptions';
import { AddRssMovieSupport1798171406076 } from '../model/migrations/1798171406076_add_rss_movie_support';
import { ChangeRssMediaReleaseYearToString1798181473011 } from '../model/migrations/1798181473011_change_rss_media_release_year_to_string';
import { AddDescriptionFallback1798191882119 } from '../model/migrations/1798191882119_add_description_fallback';
import { CreateScheduledTaskRuns1798257504269 } from '../model/migrations/1798257504269_create_scheduled_task_runs';
import { UpgradeRssDownloadMultiRules1798704510591 } from '../model/migrations/1798704510591_upgrade_rss_download_multi_rules';
import { DropMediaTechnicalOptionPriority1798732929595 } from '../model/migrations/1798732929595_drop_media_technical_option_priority';
import { CreateSelfManagedRssTables1798816442797 } from '../model/migrations/1798816442797_create_self_managed_rss_tables';
import { RssArticleEntity } from '../model/rss-article.entity';
import { RssDownloadRule } from '../model/rss-download-rule.entity';
import { RssFeed } from '../model/rss-feed.entity';
import { RssMedia } from '../model/rss-media.entity';
import { RssMediaRecord } from '../model/rss-media-record.entity';
import { ScheduledTaskRun } from '../model/scheduled-task-run.entity';
import { SystemConfig } from '../model/system-config.entity';
import { readPort } from '../util/env';

/** 读取 MariaDB 连接参数，并注册应用使用的实体和迁移。 */
export function databaseOptions(): DataSourceOptions {
  return {
    type: 'mariadb',
    host: process.env.MARIADB_HOST,
    port: readPort('MARIADB_PORT', 3306),
    username: process.env.MARIADB_USER,
    password: process.env.MARIADB_PASSWORD,
    database: process.env.MARIADB_DATABASE,
    poolSize: 5,
    connectTimeout: 2000,
    entities: [
      SystemConfig, MediaTechnicalOption, RssFeed, RssArticleEntity, RssDownloadRule, RssMedia, RssMediaRecord, MediaRecognitionRecord,
      JellyfinUser, JellyfinSubscription, JellyfinSubscriptionVersion, JellyfinSubscriptionFeedback,
      ScheduledTaskRun,
    ],
    migrations: [
      InitializeSchema1796774420000, CreateMediaRecognitionRecords1797004800000, AddRssMediaTimestamps1797177600000,
      AddRssMediaStatus1797382800000, ChangeRssMediaSeasonNumberToList1797406200000,
      AddRssDownloadsTitle1797408200000, AddRssMediaMixedDir1797482400000, AddWebhookSystemConfigs1797487200000,
      MigrateSingleAdminToSystemConfigs1797558000000, CreateJellyfinSubscriptions1797938100000,
      AddRssMovieSupport1798171406076, ChangeRssMediaReleaseYearToString1798181473011, AddDescriptionFallback1798191882119,
      CreateScheduledTaskRuns1798257504269, UpgradeRssDownloadMultiRules1798704510591, DropMediaTechnicalOptionPriority1798732929595,
      CreateSelfManagedRssTables1798816442797,
    ],
    // MariaDB 的建表等 DDL 会隐式提交，表结构变更通过显式迁移管理。
    migrationsTransactionMode: 'none',
    synchronize: false,
  };
}
