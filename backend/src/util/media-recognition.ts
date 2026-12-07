type MediaSource = { title: string; path?: string; fileName?: string; type: 'Movie' | 'Series' };
type Candidate = { title: string; year?: number; providerIds: Record<string, string> };

const MEDIA_EXTENSION = /\.(?:mkv|mp4|avi|mov|wmv|m4v|ts|m2ts|webm|iso|mpg|mpeg|flv|rmvb|strm)$/iu;
const RELEASE_TAG = /(?:^|[\s._[(（-])(?:480p|576p|720p|1080[pi]|1440p|2160p|4320p|UHD|WEB[\s._-]?(?:DL|Rip)|Blu[\s._-]?Ray|BDRip|BRRip|DVDRip|HDTV|REMUX|[hx]26[45]|HEVC|AV1|HDR10\+?|Dolby[\s._-]Vision|DTS(?:[\s._-]HD)?|AAC)(?=$|[\s._\])）-])/iu;
const RELEASE_EDITION = /[\s._-]+[（(\[]?\s*(?:Extended[\s._-]+(?:Cut|Edition)|Director['’]s[\s._-]+Cut|Theatrical[\s._-]+Cut|Unrated[\s._-]+(?:Cut|Edition))\s*[）)\]]?\s*$/iu;
const SEASON_SUFFIX = /[\s._-]+[（(\[]?\s*(?:S\d{1,2}(?:E\d{1,3})?|Season[\s._-]+\d{1,2})\s*[）)\]]?\s*$/iu;

export function mediaBasename(path: string | undefined): string | undefined {
  return path?.replace(/[\\/]+$/u, '').split(/[/\\]/u).at(-1) || undefined;
}

export function providerEntries(ids: Record<string, string>): [string, string][] {
  return Object.entries(ids)
    .filter(([key, value]) => /^[\p{L}][\p{L}\p{N} _.\-]{0,79}$/u.test(key) && typeof value === 'string' &&
      !!value.trim() && value.length <= 256 && !/[\x00-\x1f\x7f]/u.test(value))
    .map(([key, value]) => [key, value.trim()]);
}

export function normalizeMediaTitle(value: string): string {
  return value.normalize('NFKC').toLowerCase().replace(/[\p{P}\p{Z}\s]/gu, '');
}

export function automaticCandidate<T extends Candidate>(candidates: readonly T[], title: string, year?: number): T | null {
  const normalized = normalizeMediaTitle(title);
  if (!normalized) return null;
  const matches = candidates.filter((candidate) => normalizeMediaTitle(candidate.title) === normalized &&
    (year === undefined || candidate.year === year) && !!providerEntries(candidate.providerIds).length);
  return matches.length === 1 ? matches[0] : null;
}

export function mediaSearchTitle(item: MediaSource): string {
  const fromPath = mediaBasename(item.path);
  const source = item.type === 'Series' ? fromPath : mediaBasename(item.fileName) ?? fromPath;
  if (!source) return item.title.trim();
  const base = item.type === 'Movie' ? source.replace(MEDIA_EXTENSION, '') : source;
  const tagStart = RELEASE_TAG.exec(base)?.index;
  const name = tagStart ? base.slice(0, tagStart) : base;
  const undated = name.replace(RELEASE_EDITION, '')
    .replace(/[\s._-]*[（(\[]\s*(?:18|19|20|21)\d{2}\s*[）)\]]\s*$/u, '');
  const cleaned = (item.type === 'Series' ? undated.replace(SEASON_SUFFIX, '') : undated)
    .replace(/(?<=[\p{L}\p{N}])\.(?=[\p{L}\p{N}])/gu, ' ')
    .replace(/_/gu, ' ')
    .replace(/\s+/gu, ' ').trim();
  return cleaned || item.title.trim();
}
