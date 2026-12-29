import { randomUUID } from 'node:crypto';
import { BadRequestException, Injectable, ServiceUnavailableException } from '@nestjs/common';
import { MediaTechnicalOption } from '../model/media-technical-option.entity';
import type { RssDownloadPreferences, RssDownloadSettings } from '../model/rss-download-preferences.model';
import { rssDownloadConfigName, technicalCategories } from '../model/rss-media.model';
import type { TechnicalOption } from '../model/rss-media.model';
import { SystemConfig } from '../model/system-config.entity';
import { defaultRssDownloadSettings, parseRssDownloadPreferences, rssDownloadFeedId } from '../util/rss-download-match';
import { DatabaseService } from './database.service';
import { RssService } from './rss.service';
import { SystemConfigService } from './system-config.service';

@Injectable()
export class RssDownloadPreferencesService {
  /** 复用系统配置的事务和缓存失效机制。 */
  constructor(private readonly configs: SystemConfigService, private readonly database: DatabaseService, private readonly rss: RssService) {}

  /** 获取后台扫描或管理员预览所需的一致配置与字典。 */
  snapshot() {
    return this.database.transaction(async manager => {
      const row = await manager.getRepository(SystemConfig).findOne({
        where: { name: rssDownloadConfigName }, lock: { mode: 'pessimistic_read' },
      });
      if (!row) throw new ServiceUnavailableException('RSS 下载配置尚未初始化');
      const saved = (row.value ?? {}) as Partial<RssDownloadSettings>;
      const settings = {
        enabled: saved.enabled ?? defaultRssDownloadSettings.enabled,
        scanIntervalMinutes: saved.scanIntervalMinutes ?? defaultRssDownloadSettings.scanIntervalMinutes,
        queueAddIntervalSeconds: saved.queueAddIntervalSeconds ?? defaultRssDownloadSettings.queueAddIntervalSeconds,
        syncFallbackEnabled: saved.syncFallbackEnabled ?? defaultRssDownloadSettings.syncFallbackEnabled,
        excludeExtraVideos: saved.excludeExtraVideos ?? defaultRssDownloadSettings.excludeExtraVideos,
        minReleaseYear: saved.minReleaseYear === undefined ? defaultRssDownloadSettings.minReleaseYear : saved.minReleaseYear,
        minReleaseYearApplyToMovies: saved.minReleaseYearApplyToMovies ?? defaultRssDownloadSettings.minReleaseYearApplyToMovies,
        varietyMode: saved.varietyMode ?? defaultRssDownloadSettings.varietyMode,
        retentionCleanupEnabled: saved.retentionCleanupEnabled ?? defaultRssDownloadSettings.retentionCleanupEnabled,
        retentionDays: saved.retentionDays ?? defaultRssDownloadSettings.retentionDays,
        retentionCheckTime: saved.retentionCheckTime ?? defaultRssDownloadSettings.retentionCheckTime,
        episodeCategory: saved.episodeCategory ?? defaultRssDownloadSettings.episodeCategory,
        seasonCategory: saved.seasonCategory ?? defaultRssDownloadSettings.seasonCategory,
        movieCategory: saved.movieCategory ?? defaultRssDownloadSettings.movieCategory,
        revision: saved.revision,
      };
      const options = await manager.getRepository(MediaTechnicalOption).find({ order: { category: 'ASC', priority: 'ASC', value: 'ASC' } });
      return { settings, options };
    });
  }

  /** 返回可直接回填表单的设置以及技术字典。 */
  async read() {
    const { settings, options } = await this.snapshot();
    const { revision: _revision, ...publicSettings } = settings;
    return {
      ...publicSettings,
      selected: Object.fromEntries(technicalCategories.map(category =>
        [category, options.filter(option => option.enabled && option.category === category).map(option => option.value)])),
      blockedWords: options.filter(option => option.enabled && option.category === 'blockedWord').map(option => option.value).join('\n'),
      options: options.filter(option => option.category !== 'blockedWord'),
    };
  }

  /** 查询当前全部根目录订阅及 qBittorrent 分类名称。 */
  async sources() {
    const { items, categories } = await this.rss.readDownloadSnapshot();
    return { feeds: items.map(feed => ({ uid: rssDownloadFeedId(feed), name: feed.name })), categories };
  }

  /** 保存整套偏好，并在同一事务中更新字典的选中状态。 */
  async save(value: unknown) {
    const input = parseRssDownloadPreferences(value);
    await this.configs.update<RssDownloadSettings>(rssDownloadConfigName, async (_current, manager) => {
      const repository = manager.getRepository(MediaTechnicalOption);
      const currentOptions = await repository.find();
      const next = this.applySelection(input, currentOptions);
      const currentStates = new Map(currentOptions.map(option => [JSON.stringify([option.category, option.value]), option]));
      const changed = next.filter(option => {
        const previous = currentStates.get(JSON.stringify([option.category, option.value]));
        return !previous || previous.enabled !== option.enabled || previous.priority !== option.priority;
      });
      if (changed.length) await repository.save(changed);
      // 新版本使下一轮按新偏好重新匹配 qBittorrent 当前快照。
      return { ...input.settings, revision: randomUUID() };
    });
    return this.read();
  }

  /** 计算表单选项；可用于只读预览，保留字典别名与优先级。 */
  applySelection(input: RssDownloadPreferences, existing: TechnicalOption[]): TechnicalOption[] {
    for (const category of technicalCategories) {
      if (input.selected[category]?.some(value => !existing.some(option => option.category === category && option.value === value))) {
        throw new BadRequestException('媒体技术参数已变化，请刷新后重新选择');
      }
    }
    const priorities = new Map(input.priorities.map(entry => [JSON.stringify([entry.category, entry.value]), entry.priority]));
    if (input.priorities.some(entry => !existing.some(option => option.category === entry.category && option.value === entry.value))) {
      throw new BadRequestException('优先级所选参数不存在，请刷新后重新选择');
    }
    const blocked = new Set(input.blockedWords);
    const options: TechnicalOption[] = existing.map(option => ({
      ...option, enabled: option.category === 'blockedWord'
        ? blocked.has(option.value) : Boolean(input.selected[option.category]?.includes(option.value)),
      priority: priorities.get(JSON.stringify([option.category, option.value])) ?? option.priority,
    }));
    for (const value of blocked) {
      if (!existing.some(option => option.category === 'blockedWord' && option.value === value)) {
        options.push({ category: 'blockedWord', value, displayName: value, aliases: [], priority: 100, enabled: true });
      }
    }
    return options;
  }
}
