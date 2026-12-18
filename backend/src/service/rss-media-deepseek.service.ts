import { Injectable, ServiceUnavailableException } from '@nestjs/common';
import type { RssTitleAnalysis, TechnicalCategory } from '../model/rss-media.model';
import { canonicalSpec, normalizeEpisodes, normalizeSeasons } from '../util/rss-media-title';
import { isJsonObject } from '../util/rss-items';
import { rssMediaSystemPrompt } from '../util/rss-media-prompt';
import { DeepSeekService } from './deepseek.service';

const invalidResponse = 'DeepSeek 识别响应不符合预期';

/** 校验可空文本的长度和内容。 */
function nullableText(value: unknown, maxLength: number): value is string | null {
  return value === null || (typeof value === 'string' && value.length <= maxLength && Boolean(value.trim()));
}

/** 校验可空数字，用于发行年份和数字季号。 */
function nullableInteger(value: unknown, min: number, max: number): value is number | null {
  return value === null || (typeof value === 'number' && Number.isInteger(value) && value >= min && value <= max);
}

/** 校验并规范化季号，同时兼容 AI 返回数字（如 1）或逗号分隔字符串（如 "01,02"）。 */
function parseAiSeasons(value: unknown): string | null | undefined {
  if (value === null) return null;
  if (typeof value !== 'number' && typeof value !== 'string') return undefined;
  return normalizeSeasons(value) ?? undefined;
}

/** 将上游 JSON 校验为本项目的标题识别结果。 */
function readAnalysis(payload: unknown): RssTitleAnalysis {
  if (!isJsonObject(payload)) throw new Error(invalidResponse);
  const { name, nameZh, seasonNumber, releaseYear, episodes, resolution, videoCodec, audioCodec, releaseGroup,
    dynamicRanges, isSeasonPackCandidate, parseStatus, parseError } = payload;
  const normalizedSeasons = parseAiSeasons(seasonNumber);
  const normalized = typeof episodes === 'string' && episodes.length <= 3000 ? normalizeEpisodes(episodes) : null;
  if (!nullableText(name, 255) || !nullableText(nameZh, 255) || !nullableText(parseError, 500)
      || normalizedSeasons === undefined || !nullableInteger(releaseYear, 1800, 2199) || normalized === null
      || !nullableText(resolution, 128) || !nullableText(videoCodec, 128) || !nullableText(audioCodec, 128)
      || !nullableText(releaseGroup, 128) || !Array.isArray(dynamicRanges) || dynamicRanges.length > 10
      || !dynamicRanges.every(value => typeof value === 'string' && nullableText(value, 128))
      || typeof isSeasonPackCandidate !== 'boolean' || (parseStatus !== 'parsed' && parseStatus !== 'needs_review')) {
    throw new Error(invalidResponse);
  }
  const multiSeason = Boolean(normalizedSeasons?.includes(','));
  const hasName = Boolean(name || nameZh);
  if (parseStatus === 'parsed'
    ? (!hasName || normalizedSeasons === null || (!normalized && !isSeasonPackCandidate)
      || (multiSeason && !isSeasonPackCandidate) || parseError !== null)
    : !parseError) {
    throw new Error(invalidResponse);
  }
  const spec = (category: TechnicalCategory, value: string | null) => value === null ? null : canonicalSpec(category, value);
  return {
    name: name?.trim() ?? null, nameZh: nameZh?.trim() ?? null, seasonNumber: normalizedSeasons, releaseYear,
    episodes: multiSeason ? '' : normalized,
    resolution: spec('resolution', resolution), videoCodec: spec('videoCodec', videoCodec),
    audioCodec: spec('audioCodec', audioCodec), releaseGroup: releaseGroup?.trim() ?? null,
    dynamicRanges: [...new Set(dynamicRanges.map(value => canonicalSpec('dynamicRange', value)))],
    isSeasonPackCandidate, parseStatus, parseError: parseError?.trim() ?? null,
  };
}

@Injectable()
export class RssMediaDeepSeekService {
  /** 注入共用的 DeepSeek JSON 请求服务。 */
  constructor(private readonly deepseek: DeepSeekService) {}

  /** 只发送文章标题，并将结构化响应校验为 RSS 识别结果。 */
  async analyze(title: string): Promise<RssTitleAnalysis> {
    const payload = await this.deepseek.json(rssMediaSystemPrompt, title);
    try {
      return readAnalysis(payload);
    } catch {
      throw new ServiceUnavailableException(invalidResponse);
    }
  }
}
