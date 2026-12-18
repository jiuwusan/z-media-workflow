import { BadRequestException, Injectable } from '@nestjs/common';
import type { TechnicalOption } from '../model/rss-media.model';
import { identifyKnownTitle } from '../util/rss-media-title';
import { RssMediaDeepSeekService } from './rss-media-deepseek.service';
import { RssMediaCatalogService } from './rss-media-catalog.service';

@Injectable()
export class RssMediaRecognitionService {
  /** 注入技术字典和 DeepSeek 识别服务。 */
  constructor(private readonly catalog: RssMediaCatalogService, private readonly deepseek: RssMediaDeepSeekService) {}

  /** 用现有作品及字典尝试本地识别，条件不足时才交给 DeepSeek。 */
  async inspect(value: unknown, remember = true, dictionary?: TechnicalOption[]) {
    if (typeof value !== 'string' || !value.trim() || value.length > 2048) {
      throw new BadRequestException('请填写 1 至 2048 个字符的文章标题');
    }
    const title = value.trim();
    const [options, media] = await Promise.all([dictionary ?? this.catalog.listOptions(), this.catalog.listKnownMedia(title)]);
    const local = identifyKnownTitle(title, media, options);
    if (local) return { ...local, source: 'local' as const };
    const analysis = await this.deepseek.analyze(title);
    if (remember && analysis.parseStatus === 'parsed') await this.catalog.remember(analysis);
    return { ...analysis, source: 'ai' as const };
  }
}
