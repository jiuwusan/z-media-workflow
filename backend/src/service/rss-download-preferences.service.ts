import { randomUUID } from 'node:crypto';
import { Injectable, Optional, ServiceUnavailableException } from '@nestjs/common';
import { MediaTechnicalOption } from '../model/media-technical-option.entity';
import type { RssDownloadPreferences, RssDownloadSettings } from '../model/rss-download-preferences.model';
import { rssDownloadConfigName } from '../model/rss-media.model';
import type { TechnicalOption } from '../model/rss-media.model';
import { SystemConfig } from '../model/system-config.entity';
import { defaultRssDownloadSettings, parseRssDownloadPreferences, rssDownloadFeedId } from '../util/rss-download-match';
import { DatabaseService } from './database.service';
import { formatJellyfinLibraryName, JellyfinService } from './jellyfin.service';
import { RssService } from './rss.service';
import { SystemConfigService } from './system-config.service';

@Injectable()
export class RssDownloadPreferencesService {
  /** 复用系统配置的事务和缓存失效机制，并可选接入 Jellyfin 读取可用媒体库。 */
  constructor(
    private readonly configs: SystemConfigService,
    private readonly database: DatabaseService,
    private readonly rss: RssService,
    @Optional() private readonly jellyfin?: JellyfinService,
  ) {}

  /** 获取后台扫描或管理员预览所需的一致全局配置与字典。 */
  snapshot() {
    return this.database.transaction(async manager => {
      const row = await manager.getRepository(SystemConfig).findOne({
        where: { name: rssDownloadConfigName }, lock: { mode: 'pessimistic_read' },
      });
      if (!row) throw new ServiceUnavailableException('RSS 下载配置尚未初始化');
      const saved = (row.value ?? {}) as Partial<RssDownloadSettings>;
      const settings: RssDownloadSettings = {
        enabled: saved.enabled ?? defaultRssDownloadSettings.enabled,
        scanIntervalMinutes: saved.scanIntervalMinutes ?? defaultRssDownloadSettings.scanIntervalMinutes,
        queueAddIntervalSeconds: saved.queueAddIntervalSeconds ?? defaultRssDownloadSettings.queueAddIntervalSeconds,
        syncFallbackEnabled: saved.syncFallbackEnabled ?? defaultRssDownloadSettings.syncFallbackEnabled,
        excludeExtraVideos: saved.excludeExtraVideos ?? defaultRssDownloadSettings.excludeExtraVideos,
        retentionCleanupEnabled: saved.retentionCleanupEnabled ?? defaultRssDownloadSettings.retentionCleanupEnabled,
        retentionDays: saved.retentionDays ?? defaultRssDownloadSettings.retentionDays,
        retentionCheckTime: saved.retentionCheckTime ?? defaultRssDownloadSettings.retentionCheckTime,
        revision: saved.revision,
      };
      const options = await manager.getRepository(MediaTechnicalOption).find({
        order: { category: 'ASC', value: 'ASC' },
      });
      return { settings, options };
    });
  }

  /** 返回收敛后的全局下载设置、公共屏蔽词以及只读全局技术参数字典。 */
  async read() {
    const { settings, options } = await this.snapshot();
    const { revision: _revision, ...publicSettings } = settings;
    return {
      ...publicSettings,
      blockedWords: options
        .filter(option => option.enabled && option.category === 'blockedWord')
        .map(option => option.value)
        .join('\n'),
      options: options.filter(option => option.category !== 'blockedWord'),
    };
  }

  /** 并行查询 qBittorrent 根目录订阅/保存分类及 Jellyfin 电影库/剧集库（独立容错）。 */
  async sources() {
    const [qbResult, jfResult] = await Promise.allSettled([
      this.rss.readDownloadSnapshot(),
      this.jellyfin ? this.jellyfin.connect().then(client => client.libraries()) : Promise.resolve([]),
    ]);

    const feeds = qbResult.status === 'fulfilled'
      ? qbResult.value.items.map(feed => ({ uid: rssDownloadFeedId(feed), name: feed.name }))
      : [];
    const categories = qbResult.status === 'fulfilled' ? qbResult.value.categories : [];
    const qbittorrentError = qbResult.status === 'rejected'
      ? (qbResult.reason instanceof Error ? qbResult.reason.message : '无法读取 qBittorrent 订阅源与分类')
      : null;

    const libraries = jfResult.status === 'fulfilled'
      ? jfResult.value.map(({ id, name, title, mediaType }) => ({
        id,
        name: formatJellyfinLibraryName(name, title),
        mediaType,
      }))
      : [];
    const jellyfinError = jfResult.status === 'rejected'
      ? (jfResult.reason instanceof Error ? jfResult.reason.message : '无法读取 Jellyfin 媒体库')
      : null;

    return { feeds, categories, libraries, qbittorrentError, jellyfinError };
  }

  /** 保存全局公共下载设置与公共屏蔽词，并推进匹配版本号。 */
  async save(value: unknown) {
    const input = parseRssDownloadPreferences(value);
    await this.configs.update<RssDownloadSettings>(rssDownloadConfigName, async (_current, manager) => {
      const repository = manager.getRepository(MediaTechnicalOption);
      const currentOptions = await repository.find();
      const next = this.applyGlobalOptions(input, currentOptions);
      const currentStates = new Map(currentOptions.map(option => [JSON.stringify([option.category, option.value]), option]));
      const changed = next.filter(option => {
        const previous = currentStates.get(JSON.stringify([option.category, option.value]));
        return !previous || previous.enabled !== option.enabled;
      });
      if (changed.length) await repository.save(changed);
      return { ...input.settings, revision: randomUUID() };
    });
    return this.read();
  }

  /** 应用全局公共屏蔽词开关（五类技术参数仅作只读字典，准入与择优顺序由单条规则 selected_options 管理）。 */
  applyGlobalOptions(input: RssDownloadPreferences, existing: TechnicalOption[]): TechnicalOption[] {
    const updateBlocked = input.blockedWords !== undefined;
    const blocked = new Set(input.blockedWords ?? []);
    const options: TechnicalOption[] = existing.map(option => ({
      ...option,
      enabled: option.category === 'blockedWord'
        ? (updateBlocked ? blocked.has(option.value) : option.enabled)
        : option.enabled,
    }));
    if (updateBlocked) {
      for (const value of blocked) {
        if (!existing.some(option => option.category === 'blockedWord' && option.value === value)) {
          options.push({ category: 'blockedWord', value, displayName: value, aliases: [], enabled: true });
        }
      }
    }
    return options;
  }
}
