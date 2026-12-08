import { createHash } from 'node:crypto';
import { posix, win32 } from 'node:path';
import { runInNewContext } from 'node:vm';
import type { RuleInput, Work } from '../model/download-rules';

type EpisodeMarkers = { season?: number; episodes: number[]; pack: boolean; conflict: boolean; expectedPackCount?: number };
type File = { name: string; index: number };
const video = /\.(?:mkv|mp4|m4v|avi|mov|ts|m2ts|wmv|webm|mpg|mpeg)$/i;
const special = /(?:^|[\/ ._-])(?:sample|trailer|extras?|featurettes?|bonus|outtakes)(?:$|[\/ ._-])|预告|花絮|样片/iu;
const episodePattern = /(?<![a-z0-9])(?:S(\d{1,3})[ ._-]*)?EP?(\d{1,4})(?:[ ._-]*[-~–—][ ._-]*(?:EP?)?(\d{1,4}))?(?![a-z0-9])|第\s*(\d{1,4})(?:\s*[-~–—至到]\s*(\d{1,4}))?\s*[集话話]/giu;
const completePattern = /全集|剧集\s*\(\s*合集\s*\)|全[一二三四五六七八九十\d]*季|完结(?:打包|合集)|(?<![a-z])(?:complete[ ._-]+season|season[ ._-]+pack|S\d{1,3}[ ._-]+complete)(?![a-z])/iu;

export function digest(...parts: unknown[]): string {
  return createHash('sha256').update(JSON.stringify(parts)).digest('hex');
}

export function workKey(identity: Work): string {
  return digest(identity.work.normalize('NFKC').toLowerCase().replace(/[\p{P}\p{Z}\p{S}]+/gu, ''), identity.year ?? null, identity.season);
}

export function lines(text: string): string[] {
  return text.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
}

export function matchTitle(rule: Pick<RuleInput, 'mode' | 'include' | 'exclude'>, title: string): boolean {
  const include = lines(rule.include);
  const exclude = lines(rule.exclude);
  if (rule.mode === 'keyword') {
    const candidate = title.toLowerCase();
    const matches = (part: string) => candidate.includes(part.toLowerCase());
    return !exclude.some(matches) && (!include.length || include.some(matches));
  }
  if (!include.length && !exclude.length) return true;

  return runInNewContext(
    "!exclude.some(part => new RegExp(part, 'iu').test(title)) && (!include.length || include.some(part => new RegExp(part, 'iu').test(title)))",
    { include, exclude, title },
    { timeout: 50 },
  ) as boolean;
}

export function episodeMarkers(title: string): EpisodeMarkers {
  const text = title.normalize('NFKC');
  const expectedPackCount = Number(/全\s*(\d{1,4})\s*[集话話]/u.exec(text)?.[1]) || undefined;
  const pack = !/非全集|全集(?:预告|试看)/u.test(text) && Boolean(expectedPackCount || completePattern.test(text));
  const seasons = new Set<number>();
  const episodes = new Set<number>();
  let conflict = false;

  for (const match of text.matchAll(episodePattern)) {
    if (match[1]) seasons.add(Number(match[1]));
    const start = Number(match[2] ?? match[4]);
    const end = Number(match[3] ?? match[5] ?? start);
    if (!start || end < start || end - start > 500) {
      conflict = true;
      continue;
    }
    for (let episode = start; episode <= end; episode++) episodes.add(episode);
  }
  for (const match of text.matchAll(/(?<![\p{L}\d])S(\d{1,3})(?![a-z0-9])|第\s*(\d{1,3})\s*季/giu)) {
    seasons.add(Number(match[1] ?? match[2]));
  }
  const [season] = seasons;
  return {
    ...(season ? { season } : {}),
    episodes: [...episodes].sort((a, b) => a - b),
    pack,
    conflict: conflict || seasons.size > 1 || seasons.has(0),
    ...(expectedPackCount ? { expectedPackCount } : {}),
  };
}

export function identityTemplate(title: string, season: number): string | undefined {
  const text = title.normalize('NFKC');
  const markers = [...text.matchAll(episodePattern)];
  if (markers.length !== 1 || episodeMarkers(text).pack) return;
  const match = markers[0];
  const start = match.index;
  const stem = text.slice(0, start).toLowerCase().replace(/[\p{P}\p{Z}]+/gu, ' ').trim();
  if (!/[\p{L}\p{N}]{2}/u.test(stem)) return;
  const suffix = text.slice(start + match[0].length).toLowerCase()
    .replace(/\b(?:1080p|2160p|720p|4k|web[- .]?dl|web[- .]?rip|bluray|hevc|x26[45]|h26[45]|aac|ddp|hdr)\b/giu, '')
    .replace(/[\p{P}\p{Z}]+/gu, ' ').trim();
  return digest(stem, season, suffix);
}

export function safeRelativeFile(name: string): boolean {
  return !/[\x00-\x1f:]/u.test(name) &&
    name.split(/[\\/]/u).every((part) => part && part !== '.' && part !== '..' && !/[. ]$/u.test(part));
}

export function selectEpisodes(job: {
  identity?: Work; episodes: number[]; pack: boolean; expectedPackCount?: number;
}, files: File[]): { indexes: number[]; episodes: number[] } | null {
  if (!job.identity || !files.every((file) => safeRelativeFile(file.name))) return null;
  const videos = files.filter((file) => video.test(file.name) && !special.test(file.name));
  const coverage = new Map<number, number>();
  const desired = new Set(job.episodes);
  for (const file of videos) {
    const label = file.name.split(/[\\/]/u).at(-1) ?? '';
    const parsed = episodeMarkers(label);
    if (parsed.conflict || (parsed.season && parsed.season !== job.identity.season)) return null;

    const namedEpisodes = parsed.episodes.length || !job.pack
      ? parsed.episodes
      : [Number(/^(?:EP?|第)?[ ._-]*(\d{1,3})(?:\s*[集话話])?(?:[ ._-]|$)/iu.exec(label)?.[1])].filter(Boolean);
    const episodes = namedEpisodes.length ? namedEpisodes
      : (!job.pack && videos.length === 1 && job.episodes.length === 1 ? job.episodes : []);
    if (!episodes.length) {
      if (job.pack) return null;
      continue;
    }

    if (!job.pack && episodes.some((episode) => !desired.has(episode))) continue;
    for (const episode of episodes) {
      if (coverage.has(episode)) return null;
      coverage.set(episode, file.index);
    }
  }

  const episodes = [...coverage.keys()].sort((a, b) => a - b);
  if (!episodes.length || (!job.pack && episodes.length !== desired.size)) return null;
  if (job.pack && (episodes.some((episode, index) => episode !== index + 1) ||
      (job.expectedPackCount && episodes.length !== job.expectedPackCount))) return null;
  return { indexes: [...new Set(coverage.values())], episodes };
}

export function externalCoverage(job: {
  identity?: Work; episodes: number[]; pack: boolean; expectedPackCount?: number;
}, files: (File & { priority: number; progress: number })[]) {
  const chosen = files.filter((file) => file.priority > 0);
  if (job.pack) {
    const pack = selectEpisodes(job, files);
    if (!pack || pack.indexes.some((index) => !chosen.some((file) => file.index === index))) {
      return { episodes: [], finished: [], indexes: [] };
    }
    const completed = chosen.filter((file) => pack.indexes.includes(file.index)).every((file) => file.progress >= 1);
    return { episodes: pack.episodes, finished: completed ? pack.episodes : [], indexes: pack.indexes };
  }

  const matched = new Set<number>();
  const finished = new Set<number>();
  const indexes = new Set<number>();
  const wanted = new Set(job.episodes);
  for (const file of chosen) {
    if (!video.test(file.name) || special.test(file.name) || !safeRelativeFile(file.name)) continue;
    const name = file.name.split(/[\/]/u).at(-1) ?? '';
    const parsed = episodeMarkers(name);
    if (parsed.conflict || (parsed.season && parsed.season !== job.identity?.season)) continue;
    const episodes = parsed.episodes.length ? parsed.episodes
      : (wanted.size === 1 && chosen.length === 1 ? job.episodes : []);
    for (const episode of episodes) {
      if (!wanted.has(episode)) continue;
      matched.add(episode);
      indexes.add(file.index);
      if (file.progress >= 1) finished.add(episode);
    }
  }
  return { episodes: [...matched], finished: [...finished], indexes: [...indexes] };
}

export function normalizedRemotePath(input: string): string | null {
  if (!input || /[\x00-\x1f]/u.test(input) || /^[\\/]{2}[?.][\\/]/u.test(input)) return null;
  const windows = /^(?:[a-z]:[\\/]|[\\/]{2}[^\\/]+[\\/][^\\/]+)/iu.test(input);
  const parser = windows ? win32 : posix;
  if (!parser.isAbsolute(input) || (!windows && input.includes('\\')) ||
      input.split(/[\\/]/u).some((part) => part === '..' || (windows && /[. ]$/u.test(part)))) return null;
  const normalized = parser.normalize(input).replaceAll('\\', '/').replace(/\/+$/u, '');
  return windows ? normalized.toLowerCase() : normalized;
}

export function within(root: string, path: string): boolean {
  return root === path || path.startsWith(root + '/');
}

export function categoryRoots(categories: { name: string; savePath: string }[], episode: string, season: string) {
  const episodeRoot = normalizedRemotePath(categories.find(({ name }) => name === episode)?.savePath ?? '');
  const seasonRoot = normalizedRemotePath(categories.find(({ name }) => name === season)?.savePath ?? '');
  if (!episodeRoot || !seasonRoot || within(episodeRoot.toLowerCase(), seasonRoot.toLowerCase()) ||
      within(seasonRoot.toLowerCase(), episodeRoot.toLowerCase())) return null;
  return { episodeRoot, seasonRoot };
}
