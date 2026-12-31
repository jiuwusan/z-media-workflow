import { Injectable, ServiceUnavailableException } from '@nestjs/common';
import type { RssMediaType } from '../model/rss-media.entity';
import type { RssTitleAnalysis, TechnicalCategory } from '../model/rss-media.model';
import { canonicalSpec, cleanChineseMediaName, isMovieCollectionYear, normalizeEpisodes, normalizeReleaseYear, normalizeSeasons } from '../util/rss-media-title';
import { isJsonObject } from '../util/rss-items';
import { rssMediaSystemPrompt } from '../util/rss-media-prompt';
import { DeepSeekService } from './deepseek.service';

const invalidResponse = 'DeepSeek 识别响应不符合预期';

/** 校验可空文本的长度和内容。 */
function nullableText(value: unknown, maxLength: number): value is string | null {
  return value === null || (typeof value === 'string' && value.length <= maxLength && Boolean(value.trim()));
}

/** 校验并规范化发行年份，兼容数字（如 2026）、单年字符串（"2026"）和跨年合集区间（"2004,2017"）。 */
function parseAiReleaseYear(value: unknown): string | null | undefined {
  if (value === null) return null;
  if (typeof value !== 'number' && typeof value !== 'string') return undefined;
  return normalizeReleaseYear(value) ?? undefined;
}

/** 校验并规范化季号，同时兼容 AI 返回数字（如 1）或逗号分隔字符串（如 "01,02"）。 */
function parseAiSeasons(value: unknown): string | null | undefined {
  if (value === null) return null;
  if (typeof value !== 'number' && typeof value !== 'string') return undefined;
  return normalizeSeasons(value) ?? undefined;
}

/** 校验媒体类型字段；缺省兼容旧结构，允许 series、variety、movie 或 null。 */
function parseAiMediaType(value: unknown): RssMediaType | null | undefined {
  if (value === undefined) return 'series';
  if (value === null || value === 'series' || value === 'variety' || value === 'movie') return value;
  return undefined;
}

/** 将上游 JSON 校验为本项目的标题识别结果。 */
function readAnalysis(payload: unknown): RssTitleAnalysis {
  if (!isJsonObject(payload)) throw new Error(invalidResponse);
  const { mediaType: rawMediaType, name, nameZh, seasonNumber, releaseYear, episodes, resolution, videoCodec, audioCodec, releaseGroup,
    dynamicRanges, isSeasonPackCandidate, parseStatus, parseError } = payload;
  const mediaType = parseAiMediaType(rawMediaType);
  const normalizedSeasons = parseAiSeasons(seasonNumber);
  const normalizedReleaseYear = parseAiReleaseYear(releaseYear);
  const normalized = typeof episodes === 'string' && episodes.length <= 3000 ? normalizeEpisodes(episodes) : null;
  if (mediaType === undefined || !nullableText(name, 255) || !nullableText(nameZh, 255) || !nullableText(parseError, 500)
      || normalizedSeasons === undefined || normalizedReleaseYear === undefined || normalized === null
      || !nullableText(resolution, 128) || !nullableText(videoCodec, 128) || !nullableText(audioCodec, 128)
      || !nullableText(releaseGroup, 128) || !Array.isArray(dynamicRanges) || dynamicRanges.length > 10
      || !dynamicRanges.every(value => typeof value === 'string' && nullableText(value, 128))
      || typeof isSeasonPackCandidate !== 'boolean' || (parseStatus !== 'parsed' && parseStatus !== 'needs_review')) {
    throw new Error(invalidResponse);
  }
  const multiSeason = Boolean(normalizedSeasons?.includes(','));
  const movieCollection = isMovieCollectionYear(normalizedReleaseYear);
  const cleanedNameZh = cleanChineseMediaName(nameZh, mediaType);
  const hasName = Boolean(name || cleanedNameZh);
  let finalStatus: RssTitleAnalysis['parseStatus'] = parseStatus;
  let finalError: string | null = parseError?.trim() ?? null;

  if (finalStatus === 'parsed') {
    // 响应字段类型合法但未满足自动入库的业务完整性条件时，降级为 needs_review 而非抛上游服务故障，避免阻塞整源扫描。
    let downgradeReason: string | null = null;
    const isEpisodic = mediaType === 'series' || mediaType === 'variety';
    const episodicLabel = mediaType === 'variety' ? '综艺' : '剧集';
    if (isEpisodic && movieCollection) {
      downgradeReason = `${episodicLabel}不支持跨年年份区间`;
    } else if (!hasName) {
      downgradeReason = '作品名称不明确';
    } else if (!normalizedReleaseYear) {
      downgradeReason = '标题缺少明确的发行年份';
    } else if (mediaType === 'movie') {
      if (normalizedSeasons !== null || normalized !== '' || isSeasonPackCandidate) {
        downgradeReason = '电影信息包含季号或集号冲突';
      }
    } else if (isEpisodic) {
      if (normalizedSeasons === null) {
        downgradeReason = `${episodicLabel}缺少明确的季号`;
      } else if (multiSeason && !isSeasonPackCandidate) {
        downgradeReason = `多季${episodicLabel}未明确为全集`;
      } else if (!normalized && !isSeasonPackCandidate) {
        downgradeReason = `${episodicLabel}缺少分集号且未明确为全集`;
      }
    } else {
      downgradeReason = '无法确定媒体类型';
    }

    if (downgradeReason) {
      finalStatus = 'needs_review';
      finalError = finalError || downgradeReason;
    } else if (finalError !== null) {
      throw new Error(invalidResponse);
    }
  } else if (!finalError) {
    throw new Error(invalidResponse);
  }
  const spec = (category: TechnicalCategory, value: string | null) => value === null ? null : canonicalSpec(category, value);
  return {
    mediaType,
    name: name?.trim() ?? null, nameZh: cleanedNameZh, seasonNumber: normalizedSeasons, releaseYear: normalizedReleaseYear,
    episodes: mediaType === 'movie' || multiSeason ? '' : normalized,
    resolution: spec('resolution', resolution), videoCodec: spec('videoCodec', videoCodec),
    audioCodec: spec('audioCodec', audioCodec), releaseGroup: releaseGroup?.trim() ?? null,
    dynamicRanges: [...new Set(dynamicRanges.map(value => canonicalSpec('dynamicRange', value)))],
    isSeasonPackCandidate, parseStatus: finalStatus, parseError: finalError,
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
