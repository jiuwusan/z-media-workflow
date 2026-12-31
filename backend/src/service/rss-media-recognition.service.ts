import { BadRequestException, Injectable } from '@nestjs/common';
import type { RssTitleAnalysis, TechnicalOption } from '../model/rss-media.model';
import {
  cleanChineseMediaName,
  identifyKnownTitle,
  inspectAdultTitle,
  isAdultRssItem,
  isPureSeasonPackTitle,
} from '../util/rss-media-title';
import { RssMediaCatalogService } from './rss-media-catalog.service';
import { RssMediaDeepSeekService } from './rss-media-deepseek.service';

export interface RssTitleInspectContext {
  category?: string | null;
  forceAv?: boolean;
}

@Injectable()
export class RssMediaRecognitionService {
  /** 注入技术字典和 DeepSeek 识别服务。 */
  constructor(private readonly catalog: RssMediaCatalogService, private readonly deepseek: RssMediaDeepSeekService) {}

  /** 成人(AV)标题全入口前置使用纯正则提取番号（严禁调用或回退 AI）；常规影视先本地识别，条件不足时再交由 DeepSeek。 */
  async inspect(value: unknown, remember = true, dictionary?: TechnicalOption[], context?: RssTitleInspectContext) {
    if (typeof value !== 'string' || !value.trim() || value.length > 2048) {
      throw new BadRequestException('请填写 1 至 2048 个字符的文章标题');
    }
    const title = value.trim();

    if (isAdultRssItem(title, context?.category, context?.forceAv)) {
      const avAnalysis = inspectAdultTitle(title, dictionary);
      if (remember && avAnalysis.parseStatus === 'parsed') {
        await this.catalog.remember(avAnalysis);
      }
      return { ...avAnalysis, source: 'local' as const };
    }

    const [options, media] = await Promise.all([
      dictionary ?? this.catalog.listOptions(),
      this.catalog.listKnownMedia(title),
    ]);
    const local = identifyKnownTitle(title, media, options);
    if (local) return { ...local, source: 'local' as const };

    const rawAnalysis = await this.deepseek.analyze(title);
    const analysis = this.normalizeAiAnalysis(title, rawAnalysis);
    if (remember && analysis.parseStatus === 'parsed') await this.catalog.remember(analysis);
    return { ...analysis, source: 'ai' as const };
  }

  /** 对 AI 识别结果执行确定性片名尾缀清洗与无单集标记的纯 S01 整季包晋升。 */
  private normalizeAiAnalysis(title: string, analysis: RssTitleAnalysis): RssTitleAnalysis {
    const cleanedNameZh = cleanChineseMediaName(analysis.nameZh, analysis.mediaType);
    let next: RssTitleAnalysis = { ...analysis, nameZh: cleanedNameZh };

    if (
      next.parseStatus === 'needs_review'
      && (next.mediaType === 'series' || next.mediaType === 'variety')
      && Boolean(next.name || next.nameZh)
      && Boolean(next.releaseYear && !next.releaseYear.includes(','))
      && next.seasonNumber !== null
      && !next.seasonNumber.includes(',')
      && next.episodes === ''
      && !next.isSeasonPackCandidate
      && next.parseError !== null
      && /缺少分集号且未明确为全集/u.test(next.parseError)
      && isPureSeasonPackTitle(title)
    ) {
      next = {
        ...next,
        isSeasonPackCandidate: true,
        parseStatus: 'parsed',
        parseError: null,
      };
    }

    return next;
  }
}
