import type { PathMapping } from '../model/workflow';
import { normalizedRemotePath, safeRelativeFile, within } from './download-series';

const VIDEO = /\.(?:mkv|mp4|m4v|avi|mov|ts|m2ts|wmv|webm|mpg|mpeg)$/i;

export function mappedLibraryFiles(
  savePath: string,
  files: { name: string; priority: number; progress: number }[],
  mappings: PathMapping[],
  libraries: { id: string; paths: string[] }[],
): { libraryId: string; path: string }[] {
  const source = normalizedRemotePath(savePath);
  if (!source) return [];
  const known = libraries.flatMap(({ id, paths }) => paths.flatMap((path) => {
    const normalized = normalizedRemotePath(path);
    return normalized ? [{ id, path: normalized }] : [];
  }));
  const roots = mappings.flatMap(({ qbittorrent, jellyfin }) => {
    const from = normalizedRemotePath(qbittorrent);
    const to = normalizedRemotePath(jellyfin);
    return from && to ? [{ from, to }] : [];
  }).sort((a, b) => b.from.length - a.from.length);

  const found = new Map<string, { libraryId: string; path: string }>();
  for (const file of files) {
    if (file.priority <= 0 || file.progress < 1 || !VIDEO.test(file.name) || !safeRelativeFile(file.name)) continue;
    const path = normalizedRemotePath(source + '/' + file.name.replaceAll('\\', '/'));
    if (!path) continue;
    const root = roots.find(({ from }) => within(from, path));
    const translated = root ? root.to + path.slice(root.from.length) : path;
    const matches = known.filter((library) => within(library.path, translated))
      .sort((a, b) => b.path.length - a.path.length);
    const best = matches[0];
    if (best && !matches.some((item) => item.id !== best.id && item.path.length === best.path.length)) {
      found.set(translated, { libraryId: best.id, path: translated });
    }
  }
  return [...found.values()];
}
