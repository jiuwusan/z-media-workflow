import { Injectable } from '@nestjs/common';
import { MediaTechnicalOption } from '../model/media-technical-option.entity';
import { RssMedia } from '../model/rss-media.entity';
import { technicalCategories } from '../model/rss-media.model';
import type { KnownRssMedia, RssTitleAnalysis, TechnicalCategory } from '../model/rss-media.model';
import { canonicalSpec, readRssTitleIdentity } from '../util/rss-media-title';
import { DatabaseService } from './database.service';

@Injectable()
export class RssMediaCatalogService {
  /** 使用共享数据库连接读写技术字典和媒体。 */
  constructor(private readonly database: DatabaseService) {}

  /** 读取全局字典，识别可使用尚未启用的值。 */
  async listOptions() {
    const repository = await this.database.getRepository(MediaTechnicalOption);
    return repository.find({ order: { category: 'ASC', priority: 'ASC', value: 'ASC' } });
  }

  /** 按标题的明确类型、年份和季号查媒体，后续本地识别再核对名称。 */
  async listKnownMedia(title: string): Promise<KnownRssMedia[]> {
    const identity = readRssTitleIdentity(title);
    if (!identity) return [];
    const { mediaType, releaseYear, seasonNumber } = identity;
    return (await this.database.getRepository(RssMedia)).find({
      where: mediaType === 'movie'
        ? { type: 'movie', releaseYear }
        : { type: mediaType, releaseYear, seasonNumber },
      select: { type: true, name: true, nameZh: true, releaseYear: true, seasonNumber: true },
    });
  }

  /** 收录新技术参数，保留既有选项的开关、别名和优先级。 */
  async remember(analysis: RssTitleAnalysis): Promise<void> {
    const options: Partial<MediaTechnicalOption>[] = [];
    for (const category of technicalCategories) {
      const raw = category === 'dynamicRange' ? analysis.dynamicRanges : [analysis[category]];
      for (const entry of raw) {
        if (!entry) continue;
        const displayName = category === 'releaseGroup' ? entry.trim() : canonicalSpec(category, entry);
        if (!/^[\p{L}\p{N}][\p{L}\p{N} ._+@()-]{0,63}$/u.test(displayName)) continue;
        options.push({ category, value: this.dictionaryValue(category, displayName), displayName, aliases: [] });
      }
    }
    if (!options.length) return;
    const repository = await this.database.getRepository(MediaTechnicalOption);
    await repository.createQueryBuilder().insert().values(options).orIgnore().execute();
  }

  /** 统一参数唯一值，同时保持页面可读的标准显示名称。 */
  private dictionaryValue(category: TechnicalCategory, displayName: string): string {
    if (category === 'videoCodec' && displayName === 'H265') return 'hevc';
    if (category === 'videoCodec' && displayName === 'H264') return 'avc';
    return displayName.toLowerCase();
  }
}
