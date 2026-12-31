import { posix } from 'node:path';

/** 从实体分集文件名解析出的标准季号与集号信息。 */
export interface ParsedEpisodeNumber {
  season: number;
  episode: number;
  episodeEnd: number | null;
}

const explicitMultiPattern = /(?:^|[^a-z0-9])S(\d{1,2})E(\d{1,3})(?:-(?:S(\d{1,2}))?E(\d{1,3})|E(\d{1,3}))?(?=$|[^a-z0-9])/iu;
const hyphenMultiPattern = /(?:^|[^a-z0-9])S(\d{1,2})E(\d{1,3})-(\d{1,3})(?=$|[^a-z0-9])/iu;
const maxHyphenSpan = 10;

/** 从实体分集路径的文件名严格提取 SxxExx（及连号多集，兼容 E00 先导片与 S01E07-S01E08）；无法精确匹配时返回 null。 */
export function parseEpisodeNumberFromPath(rawPath: string | null | undefined): ParsedEpisodeNumber | null {
  if (typeof rawPath !== 'string' || !rawPath.trim()) return null;
  const normalized = rawPath.replaceAll('\\', '/');
  const { name } = posix.parse(normalized);
  if (!name) return null;

  const explicit = explicitMultiPattern.exec(name);
  if (!explicit) return null;

  const season = Number(explicit[1]);
  const episode = Number(explicit[2]);
  if (!Number.isInteger(season) || season < 0 || season > 99 || !Number.isInteger(episode) || episode < 0 || episode > 999) {
    return null;
  }
  if (explicit[3] !== undefined && Number(explicit[3]) !== season) {
    return null;
  }

  const endRaw = explicit[4] ?? explicit[5];
  if (endRaw !== undefined) {
    const end = Number(endRaw);
    if (Number.isInteger(end) && end > episode && end <= 999) {
      return { season, episode, episodeEnd: end };
    }
    return { season, episode, episodeEnd: null };
  }

  // 仅当连字符后的结束集号紧随起始集号且跨度合理（≤ 10）时视为连号多集，避免把 -264/-265/-720 等误判为集号。
  const hyphen = hyphenMultiPattern.exec(name);
  if (hyphen && Number(hyphen[1]) === season && Number(hyphen[2]) === episode) {
    const end = Number(hyphen[3]);
    if (Number.isInteger(end) && end > episode && end - episode <= maxHyphenSpan && end <= 999) {
      return { season, episode, episodeEnd: end };
    }
  }

  return { season, episode, episodeEnd: null };
}
