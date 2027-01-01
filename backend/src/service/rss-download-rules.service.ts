import { randomUUID } from 'node:crypto';
import { BadRequestException, ConflictException, Injectable, NotFoundException, Optional } from '@nestjs/common';
import { In, IsNull, Not } from 'typeorm';
import type { EntityManager } from 'typeorm';
import { MediaTechnicalOption } from '../model/media-technical-option.entity';
import type { RssDownloadSettings } from '../model/rss-download-preferences.model';
import { rssDownloadQueueLock } from '../model/rss-download-queue.model';
import { RssDownloadRule } from '../model/rss-download-rule.entity';
import type { RssDownloadRuleItem, RssRuleLibraryType } from '../model/rss-download-rule.model';
import { RssMediaRecord } from '../model/rss-media-record.entity';
import { RssMedia } from '../model/rss-media.entity';
import type { RssMediaType } from '../model/rss-media.entity';
import { rssDownloadConfigName } from '../model/rss-media.model';
import { categoryRelocationsKey } from '../util/media-completion-queue';
import type { CategoryRelocationRecord } from '../util/media-completion-queue';
import { defaultRssDownloadSettings } from '../util/rss-download-match';
import {
  formatRssDownloadRuleItem,
  parseRssDownloadRuleInput,
  parseRuleOrderInput,
  parseRuleStateInput,
  validateRuleAgainstContext,
} from '../util/rss-download-rule';
import { ownsRssTorrent } from '../util/rss-queue-records';
import { DatabaseService } from './database.service';
import { formatJellyfinLibraryName, JellyfinService } from './jellyfin.service';
import { QBittorrentDownloadService } from './qbittorrent-download.service';
import { RedisService } from './redis.service';
import { SystemConfigService } from './system-config.service';

type ResolvedRuleLibrary = {
  id: string;
  name: string;
  mediaType: RssRuleLibraryType;
};

/** 归并规则对应的资源大类（剧集库 tvshows、电影 movie 或成人 av），用于保护已有媒体引用的规则不跨大类错位。 */
function ruleResourceFamily(libraryType: RssRuleLibraryType, resourceTypes: RssMediaType[]): 'tvshows' | 'movie' | 'av' {
  if (libraryType === 'series') return 'tvshows';
  return resourceTypes.includes('av') ? 'av' : 'movie';
}

@Injectable()
export class RssDownloadRulesService {
  /** 注入数据库连接、系统配置、Jellyfin 服务及可选的 qBittorrent / Redis（用于修改分类时联动 Auto TMM 迁移）。 */
  constructor(
    private readonly database: DatabaseService,
    private readonly configs: SystemConfigService,
    private readonly jellyfin: JellyfinService,
    @Optional() private readonly qbittorrent?: QBittorrentDownloadService,
    @Optional() private readonly redis?: RedisService,
  ) {}

  /** 按优先级升序返回全部下载规则。 */
  async list(): Promise<{ items: RssDownloadRuleItem[] }> {
    const repository = await this.database.getRepository(RssDownloadRule);
    const rows = await repository.find({
      order: { sortOrder: 'ASC', createdAt: 'ASC', id: 'ASC' },
    });
    return { items: rows.map(formatRssDownloadRuleItem) };
  }

  /** 新建单条下载规则，校验权威 Jellyfin 媒体库类型并追加至优先级末尾。 */
  async create(body: unknown): Promise<RssDownloadRuleItem> {
    const parsed = parseRssDownloadRuleInput(body);
    const library = await this.resolveLibrary(parsed.jellyfinLibraryId);
    let createdRule!: RssDownloadRule;

    await this.withRuleMutationLock(async manager => {
      const ruleRepo = manager.getRepository(RssDownloadRule);
      const optionRepo = manager.getRepository(MediaTechnicalOption);
      const validated = validateRuleAgainstContext(parsed, library.mediaType, await optionRepo.find());

      if (await ruleRepo.existsBy({ name: validated.name })) {
        throw new ConflictException('下载规则名称已存在');
      }

      const existing = await ruleRepo.find({ select: { sortOrder: true } });
      const maxOrder = existing.reduce((max, item) => Math.max(max, item.sortOrder), 0);
      const entity = ruleRepo.create({
        name: validated.name,
        enabled: validated.enabled,
        sortOrder: maxOrder + 10,
        jellyfinLibraryId: library.id,
        jellyfinLibraryName: library.name,
        jellyfinLibraryType: library.mediaType,
        resourceTypes: validated.resourceTypes,
        feeds: validated.feeds,
        qbCategory: validated.qbCategory,
        selectedOptions: validated.selectedOptions,
        requiredKeywords: validated.requiredKeywords,
        blockedWords: validated.blockedWords,
        minReleaseYear: validated.minReleaseYear,
        varietyMode: validated.varietyMode,
        retentionDays: validated.retentionDays,
      });
      createdRule = await ruleRepo.save(entity);
    });

    return formatRssDownloadRuleItem(createdRule);
  }

  /** 更新单条下载规则；校验引用资源大类一致性，并在修改 qb_category 时同步触发关联种子的 Auto TMM 分类目录迁移。 */
  async update(ruleId: string, body: unknown): Promise<RssDownloadRuleItem> {
    const parsed = parseRssDownloadRuleInput(body);
    const repository = await this.database.getRepository(RssDownloadRule);
    const previous = await repository.findOneBy({ id: ruleId });
    if (!previous) throw new NotFoundException('下载规则不存在');

    const library = await this.resolveLibrary(parsed.jellyfinLibraryId, previous);
    const categoryChanging = previous.qbCategory !== parsed.qbCategory;

    const executeUpdate = async () => {
      let savedRule!: RssDownloadRule;
      await this.withRuleMutationLock(async manager => {
        const ruleRepo = manager.getRepository(RssDownloadRule);
        const current = await ruleRepo.findOneBy({ id: ruleId });
        if (!current) throw new NotFoundException('下载规则不存在');

        const optionRepo = manager.getRepository(MediaTechnicalOption);
        const validated = validateRuleAgainstContext(parsed, library.mediaType, await optionRepo.find());

        const duplicate = await ruleRepo.findOneBy({ name: validated.name });
        if (duplicate && duplicate.id !== ruleId) {
          throw new ConflictException('下载规则名称已存在');
        }

        const mediaRepo = manager.getRepository(RssMedia);
        const referencedMedias = await mediaRepo.find({ where: { ruleId }, select: { id: true } });
        if (
          referencedMedias.length > 0
          && ruleResourceFamily(current.jellyfinLibraryType, current.resourceTypes)
            !== ruleResourceFamily(library.mediaType, validated.resourceTypes)
        ) {
          throw new ConflictException(`该规则已关联 ${referencedMedias.length} 部媒体记录，不支持跨资源类型切换`);
        }

        if (current.qbCategory !== validated.qbCategory && this.qbittorrent) {
          await this.relocateRuleTorrents(
            manager,
            current,
            library.id,
            validated.qbCategory,
            referencedMedias.map(item => item.id),
          );
        } else if (current.jellyfinLibraryId !== library.id && this.redis) {
          // 若仅修改了同类型的目标 Jellyfin 媒体库且此前已有未收尾的分类迁移快照，同步更新快照中的 newLibraryId。
          await this.refreshPendingRelocationTargetLibrary(ruleId, library.id);
        }

        current.name = validated.name;
        current.enabled = validated.enabled;
        current.jellyfinLibraryId = library.id;
        current.jellyfinLibraryName = library.name;
        current.jellyfinLibraryType = library.mediaType;
        current.resourceTypes = validated.resourceTypes;
        current.feeds = validated.feeds;
        current.qbCategory = validated.qbCategory;
        current.selectedOptions = validated.selectedOptions;
        current.requiredKeywords = validated.requiredKeywords;
        current.blockedWords = validated.blockedWords;
        current.minReleaseYear = validated.minReleaseYear;
        current.varietyMode = validated.varietyMode;
        current.retentionDays = validated.retentionDays;
        savedRule = await ruleRepo.save(current);
      });
      return formatRssDownloadRuleItem(savedRule);
    };

    if (categoryChanging && this.qbittorrent && typeof this.database.withAdvisoryLock === 'function') {
      const outcome = await this.database.withAdvisoryLock(rssDownloadQueueLock, executeUpdate);
      if (!outcome) throw new ConflictException('下载队列正在处理，请稍后重试');
      return outcome;
    }
    return executeUpdate();
  }

  /** 快速切换单条下载规则的启用状态，并推进全局配置版本号以触发重新扫描评估。 */
  async updateState(ruleId: string, body: unknown): Promise<RssDownloadRuleItem> {
    const { enabled } = parseRuleStateInput(body);
    let savedRule!: RssDownloadRule;

    await this.withRuleMutationLock(async manager => {
      const ruleRepo = manager.getRepository(RssDownloadRule);
      const current = await ruleRepo.findOneBy({ id: ruleId });
      if (!current) throw new NotFoundException('下载规则不存在');
      current.enabled = enabled;
      savedRule = await ruleRepo.save(current);
    });

    return formatRssDownloadRuleItem(savedRule);
  }

  /** 按提交的完整规则 ID 顺序重排优先级，防止并发遗漏或局部错位。 */
  async reorder(body: unknown): Promise<{ items: RssDownloadRuleItem[] }> {
    const { ruleIds } = parseRuleOrderInput(body);
    let ordered: RssDownloadRule[] = [];

    await this.withRuleMutationLock(async manager => {
      const ruleRepo = manager.getRepository(RssDownloadRule);
      const existing = await ruleRepo.find();
      if (existing.length !== ruleIds.length) {
        throw new ConflictException('下载规则列表已变更，请刷新后重试排序');
      }
      const byId = new Map(existing.map(item => [item.id.toLowerCase(), item]));
      ordered = ruleIds.map((id, index) => {
        const rule = byId.get(id);
        if (!rule) throw new ConflictException('下载规则列表已变更，请刷新后重试排序');
        rule.sortOrder = (index + 1) * 10;
        return rule;
      });
      await ruleRepo.save(ordered);
    });

    return { items: ordered.map(formatRssDownloadRuleItem) };
  }

  /** 删除指定下载规则；若仍有 rss_media 记录引用该规则则拒绝删除，提示先停用规则或先删除关联媒体记录。 */
  async remove(ruleId: string): Promise<{ id: string }> {
    await this.withRuleMutationLock(async manager => {
      const ruleRepo = manager.getRepository(RssDownloadRule);
      const current = await ruleRepo.findOneBy({ id: ruleId });
      if (!current) throw new NotFoundException('下载规则不存在');

      const referencedCount = await manager.getRepository(RssMedia).countBy({ ruleId });
      if (referencedCount > 0) {
        throw new ConflictException(`该规则仍关联 ${referencedCount} 部媒体记录，请先停用规则或删除关联媒体记录后再删除`);
      }

      await ruleRepo.delete({ id: ruleId });
    });
    return { id: ruleId };
  }

  /** 校验新 qB 分类可用后，为已完成受管种子登记旧路径快照，并批量开启 Auto TMM 与更新分类触发自动移动。 */
  private async relocateRuleTorrents(
    manager: EntityManager,
    currentRule: RssDownloadRule,
    newLibraryId: string,
    newCategory: string,
    mediaIds: string[],
  ): Promise<void> {
    if (!this.qbittorrent) return;
    const qb = await this.qbittorrent.connect();
    const availableCategories = await qb.categories();
    if (!availableCategories.includes(newCategory)) {
      throw new BadRequestException(`qBittorrent 中不存在保存分类「${newCategory}」`);
    }
    if (!mediaIds.length) return;

    const downloadRepo = manager.getRepository(RssMediaRecord);
    const records = await downloadRepo.find({
      where: { mediaId: In(mediaIds), torrentHash: Not(IsNull()) },
    });
    const uniqueHashes = [...new Set(records.map(row => row.torrentHash).filter((hash): hash is string => Boolean(hash)))];
    if (!uniqueHashes.length) return;

    const upstreamTorrents = await qb.torrents({ hashes: uniqueHashes.join('|') });
    const ownedLiveTorrents = upstreamTorrents.filter(torrent =>
      records.some(record => ownsRssTorrent(record, torrent)));
    if (!ownedLiveTorrents.length) return;

    if (this.redis) {
      const nowIso = new Date().toISOString();
      for (const torrent of ownedLiveTorrents) {
        if (torrent.progress !== 1 || !torrent.savePath?.trim() || !torrent.contentPath?.trim()) continue;
        const existingRaw = await this.redis.evaluate(
          "return redis.call('HGET', KEYS[1], ARGV[1])",
          [categoryRelocationsKey],
          [torrent.hash],
        );
        let existing: CategoryRelocationRecord | null = null;
        if (typeof existingRaw === 'string') {
          try { existing = JSON.parse(existingRaw) as CategoryRelocationRecord; } catch { existing = null; }
        }
        const snapshot: CategoryRelocationRecord = {
          torrentHash: torrent.hash,
          ruleId: currentRule.id,
          oldLibraryId: existing?.oldLibraryId || currentRule.jellyfinLibraryId,
          newLibraryId,
          oldSavePath: existing?.oldSavePath || torrent.savePath,
          oldContentPath: existing?.oldContentPath || torrent.contentPath,
          updatedAt: nowIso,
        };
        await this.redis.evaluate(
          "return redis.call('HSET', KEYS[1], ARGV[1], ARGV[2])",
          [categoryRelocationsKey],
          [torrent.hash, JSON.stringify(snapshot)],
        );
      }
    }

    const liveHashes = ownedLiveTorrents.map(torrent => torrent.hash);
    await qb.setAutoManagement(liveHashes, true);
    await qb.setCategory(liveHashes, newCategory);
  }

  /** 当规则仅切换目标媒体库且存在未收尾的分类迁移快照时，同步更新快照的 newLibraryId。 */
  private async refreshPendingRelocationTargetLibrary(ruleId: string, newLibraryId: string): Promise<void> {
    if (!this.redis) return;
    const rawEntries = await this.redis.evaluate(
      "return redis.call('HGETALL', KEYS[1])",
      [categoryRelocationsKey],
      [],
    );
    if (!Array.isArray(rawEntries) || !rawEntries.length) return;
    for (let i = 0; i + 1 < rawEntries.length; i += 2) {
      const hash = String(rawEntries[i]);
      try {
        const parsed = JSON.parse(String(rawEntries[i + 1])) as CategoryRelocationRecord;
        if (parsed.ruleId === ruleId && parsed.newLibraryId !== newLibraryId) {
          parsed.newLibraryId = newLibraryId;
          parsed.updatedAt = new Date().toISOString();
          await this.redis.evaluate(
            "return redis.call('HSET', KEYS[1], ARGV[1], ARGV[2])",
            [categoryRelocationsKey],
            [hash, JSON.stringify(parsed)],
          );
        }
      } catch {
        // 忽略损坏快照项，交由后续媒体识别收尾阶段清理。
      }
    }
  }

  /** 从 Jellyfin 校验目标媒体库是否存在且为电影库或剧集库；编辑未改库且上游暂不可用时沿用既有缓存。 */
  private async resolveLibrary(libraryId: string, fallbackRule?: RssDownloadRule): Promise<ResolvedRuleLibrary> {
    try {
      const client = await this.jellyfin.connect();
      const libraries = await client.libraries();
      const matched = libraries.find(item => item.id === libraryId);
      if (!matched) {
        throw new BadRequestException('所选 Jellyfin 媒体库不存在，或不是受支持的电影库/剧集库');
      }
      return {
        id: matched.id,
        name: formatJellyfinLibraryName(matched.name, matched.title),
        mediaType: matched.mediaType,
      };
    } catch (error) {
      if (error instanceof BadRequestException) throw error;
      if (fallbackRule && fallbackRule.jellyfinLibraryId === libraryId) {
        return {
          id: fallbackRule.jellyfinLibraryId,
          name: fallbackRule.jellyfinLibraryName,
          mediaType: fallbackRule.jellyfinLibraryType,
        };
      }
      throw error;
    }
  }

  /** 复用 rss.download 配置行悲观写锁串行化规则变更，并自动推进匹配版本号与失效配置缓存。 */
  private async withRuleMutationLock(work: (manager: EntityManager) => Promise<void>): Promise<void> {
    await this.configs.update<RssDownloadSettings>(
      rssDownloadConfigName,
      async (current, manager) => {
        await work(manager);
        return { ...(current ?? defaultRssDownloadSettings), revision: randomUUID() };
      },
      { ...defaultRssDownloadSettings },
    );
  }
}
