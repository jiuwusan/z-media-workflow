import { safeRelativeFile } from './download-series';

type NameChange = { index: number; from: string; to: string };

const video = /\.(?:mkv|mp4|m4v|avi|mov|ts|m2ts|wmv|webm|mpg|mpeg)$/iu;
const special = /(?:^|[\/ ._()[\]-])(?:samples?|trailers?|extras?|featurettes?|bonus|outtakes|specials?|ova|oad|sp\d*)(?=$|[\/ ._()[\]-])|预告|花絮|样片|特别篇|特別篇/iu;
const seasonMarker = String.raw`(?:(?:Season[ ._-]*|S)(?<season>\d{1,3})|第 *(?<hanSeason>\d{1,3}) *季)`;
const episodeMarker = String.raw`(?:EP?(?<episode>\d{1,4})|第 *(?<hanEpisode>\d{1,4}) *[集话話])`;
const crossMarker = String.raw`(?<crossSeason>\d{1,2})x(?<crossEpisode>\d{2,4})`;
const marker = new RegExp(`(?<![a-z0-9])(?:(?:${seasonMarker}[ ._-]*)?${episodeMarker}|${crossMarker})(?![a-z0-9])`, 'giu');
const directorySeason = /^(?:(?:Season[ ._-]*|S)(\d{1,3})|第[ ]*(\d{1,3})[ ]*季)$/iu;
const ambiguousRange = /^[ ._]*(?:[-~–—至到])[ ._-]*\d{1,3}(?=$|[^a-z0-9])/iu;
const invalidPathCharacter = /[\\<>"|?*\x7f]/u;

export function safeTorrentFilePath(path: string): boolean {
  return typeof path === 'string' && !invalidPathCharacter.test(path) && safeRelativeFile(path);
}

function renamedPath(path: string): string | null {
  if (!safeTorrentFilePath(path) || !video.test(path) || special.test(path)) return null;
  const parts = path.split('/');
  const name = parts.pop()!;
  const extensionStart = name.lastIndexOf('.');
  const stem = name.slice(0, extensionStart);
  const matches = [...stem.matchAll(marker)];
  if (matches.length !== 1) return null;

  const [match] = matches;
  const { season, hanSeason, crossSeason, episode, hanEpisode, crossEpisode } = match.groups!;
  const episodeNumber = Number(episode ?? hanEpisode ?? crossEpisode);
  const prefix = stem.slice(0, match.index);
  const remaining = stem.slice(match.index + match[0].length);
  if (!episodeNumber || !/[\p{L}\p{N}]/u.test(prefix) || ambiguousRange.test(remaining)) return null;

  const directorySeasons = parts.flatMap((part) => {
    const found = directorySeason.exec(part);
    return found ? [Number(found[1] ?? found[2])] : [];
  });
  const explicitSeason = season ?? hanSeason ?? crossSeason;
  const seasons = new Set(explicitSeason === undefined ? directorySeasons : [...directorySeasons, Number(explicitSeason)]);
  const seasonNumber = seasons.values().next().value ?? 1;
  if (seasons.size > 1 || seasonNumber < 1 || seasonNumber > 99) return null;

  const paddedSeason = String(seasonNumber).padStart(2, '0');
  const paddedEpisode = String(episodeNumber).padStart(2, '0');
  parts.push(`${prefix}S${paddedSeason}E${paddedEpisode}${remaining}${name.slice(extensionStart)}`);
  const target = parts.join('/');
  return target !== path && safeTorrentFilePath(target) ? target : null;
}

export function planTorrentNames(files: readonly { index: number; name: string; priority?: number }[]): { changes: NameChange[]; skipped: number } {
  const paths = new Map<string, number>();
  const directories = new Set<string>();
  const targetCounts = new Map<string, number>();
  const proposed: NameChange[] = [];
  for (const { index, name, priority } of files) {
    const path = name.toLowerCase();
    paths.set(path, (paths.get(path) ?? 0) + 1);
    for (let slash = path.indexOf('/'); slash >= 0; slash = path.indexOf('/', slash + 1)) {
      directories.add(path.slice(0, slash));
    }
    if (priority === 0) continue;
    const to = renamedPath(name);
    if (!to) continue;
    const target = to.toLowerCase();
    targetCounts.set(target, (targetCounts.get(target) ?? 0) + 1);
    proposed.push({ index, from: name, to });
  }
  const changes = proposed.filter(({ from, to }) => {
    const target = to.toLowerCase();
    const source = from.toLowerCase();
    const occupiedByAnotherFile = (paths.get(target) ?? 0) > (source === target ? 1 : 0);
    return paths.get(source) === 1 && !occupiedByAnotherFile && !directories.has(target) && targetCounts.get(target) === 1;
  });
  return { changes, skipped: files.length - changes.length };
}
