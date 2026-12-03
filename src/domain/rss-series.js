import { createHash } from 'node:crypto';
import { posix, win32 } from 'node:path';
import { isVideo, normalizeName } from './media.js';
import { AppError } from '../util/error.js';

export function rssKey(...parts) {
  return createHash('sha256').update(JSON.stringify(parts)).digest('hex');
}

export function isRssEngineTorrent(torrent) {
  const tags = typeof torrent?.tags === 'string' ? torrent.tags.split(',') : torrent?.tags;
  return Array.isArray(tags) && tags.some(tag => /^zmw-rss-[\da-f-]{36}$/iu.test(tag.trim()));
}

export function rssArticles(tree) {
  const entries = new Map();
  function visit(node, depth, feedLabel) {
    if (!node || typeof node !== 'object' || depth > 24) return;
    if (typeof node.url === 'string' && Array.isArray(node.articles)) {
      entries.set(node.url, node.articles.flatMap(article => {
        if (typeof article?.title !== 'string' || !article.title.trim() || article.title.length > 2000) return [];
        const { id, title, date, torrentURL } = article;
        return [{ key: rssKey(node.url, id ?? title, title), feed: node.url, feedLabel, title, source: typeof torrentURL === 'string' ? torrentURL : '', date: Date.parse(date) || 0 }];
      }));
      return;
    }
    for (const [name, child] of Object.entries(node)) visit(child, depth + 1, feedLabel ? `${feedLabel} / ${name}` : name);
  }
  visit(tree, 0);
  return entries;
}

export function validateRssRule(input) {
  const { name, enabled = false, include = '', exclude = '', regex = true, category, packCategory, feeds, priority = 0 } = input ?? {};
  if (typeof name !== 'string' || !name.trim() || name.length > 200) throw new AppError('请输入规则名称（最多 200 字）');
  if (typeof enabled !== 'boolean' || typeof regex !== 'boolean' || !Number.isSafeInteger(priority)) throw new AppError('规则状态、匹配模式或优先级无效');
  if ([include, exclude].some(value => typeof value !== 'string' || value.length > 4000)) throw new AppError('包含或排除条件过长');
  if (typeof category !== 'string' || !category.trim() || category.length > 200) throw new AppError('请选择下载分类');
  if (typeof packCategory !== 'string' || !packCategory.trim() || packCategory.length > 200 || packCategory === category) throw new AppError('请选择不同的分集分类和全集分类');
  if (!Array.isArray(feeds) || !feeds.length || feeds.length > 100 || new Set(feeds).size !== feeds.length || feeds.some(feed => {
    if (typeof feed !== 'string' || feed.length > 4000) return true;
    try { return !['http:', 'https:'].includes(new URL(feed).protocol); } catch { return true; }
  })) throw new AppError('请选择有效且不重复的订阅源');
  for (const [label, value] of [['包含条件', include], ['排除条件', exclude]]) {
    value.split(/\r?\n/).forEach((line, index) => {
      if (regex && line.trim()) { try { new RegExp(line.trim(), 'iu'); } catch { throw new AppError(`${label}第 ${index + 1} 行正则无效`); } }
    });
  }
  return { name: name.trim(), enabled, include, exclude, regex, category, packCategory, feeds, priority };
}

export function rssIsPack(title) {
  const text = title.normalize('NFKC');
  return !/非全集|全集(?:预告|试看)/u.test(text) && (Boolean(rssPackCount(text))
    || /全集|全[一二三四五六七八九十\d]*季|完结(?:打包|合集)|(?<![a-z])(?:complete[ ._-]+season|season[ ._-]+pack|S\d{1,3}[ ._-]+complete)(?![a-z])/iu.test(text));
}

export function rssPackCount(title) {
  return Number(/全\s*(\d{1,4})\s*[集话話]/u.exec(title.normalize('NFKC'))?.[1]) || null;
}

function remotePath(value) {
  if (typeof value !== 'string' || !value || /[\u0000-\u001f]/u.test(value) || /^[\\/]{2}[?.][\\/]/u.test(value)) return null;
  const windows = /^[a-z]:[\\/]|^(?:\\\\|\/\/)[^\\/]/i.test(value);
  const path = windows ? win32 : posix;
  if (!path.isAbsolute(value) || (windows && !/^(?:[a-z]:[\\/]|[\\/]{2}[^\\/]+[\\/][^\\/]+)/i.test(value)) || (!windows && value.includes('\\'))) return null;
  if (value.split(/[\\/]/u).some(part => part === '..' || (windows && /[. ]$/u.test(part)))) return null;
  const normalized = path.normalize(value).replaceAll('\\', '/').replace(/\/+$/u, '');
  return { windows, normalized: windows ? normalized.toLowerCase() : normalized };
}

const containsPath = (root, path) => root === path || path.startsWith(root + '/');

export function rssCategoryRoots(categories, category, packCategory) {
  if (!categories || !category || !packCategory || !Object.hasOwn(categories, category) || !Object.hasOwn(categories, packCategory)) return null;
  const episodes = remotePath(categories[category]?.savePath), pack = remotePath(categories[packCategory]?.savePath);
  if (!episodes?.normalized || !pack?.normalized || episodes.windows !== pack.windows) return null;
  const oldPath = episodes.normalized.toLowerCase(), newPath = pack.normalized.toLowerCase();
  if (containsPath(oldPath, newPath) || containsPath(newPath, oldPath)) return null;
  return { episodes, pack };
}

export function rssTorrentWithin(torrent, root) {
  const path = remotePath(torrent?.savePath);
  return Boolean(path && path.windows === root.windows && containsPath(root.normalized, path.normalized) && torrent.files.length && torrent.files.every(file =>
    !/[\u0000-\u001f:]/u.test(file.name) && file.name.split(/[\\/]/u).every(part => part && part !== '.' && part !== '..' && (!path.windows || !/[. ]$/u.test(part)))));
}

const seasonEpisode = /(?<![a-z0-9])S(\d{1,3})[ ._-]*EP?(\d{1,4})(?:[ ._-]*[-~–—][ ._-]*(?:EP?)?(\d{1,4}))?(?![a-z0-9])/giu;
const episodeOnly = /(?<![a-z0-9])EP?(\d{1,4})(?:[ ._-]*[-~–—][ ._-]*(?:EP?)?(\d{1,4}))?(?![a-z0-9])|第\s*(\d{1,4})(?:\s*[-~–—至到]\s*(\d{1,4}))?\s*[集话話]/giu;
const releaseTag = /(?<![a-z0-9])(?:8k|4k|2160p|1080p|720p|WEB[ ._-]?(?:DL|Rip)|Blu[ ._-]?Ray|HEVC|[HX][ ._-]?26[45]|HDR10\+?|HDR|Dolby[ ._-]?Vision|DV|AAC|DDP|DTS(?:[ ._-]?HD)?|ATMOS)(?![a-z0-9])/giu;

function episodeMarkers(text) {
  const explicit = [...text.matchAll(seasonEpisode)];
  return [...explicit.map(match => ({ match, season: Number(match[1]), start: Number(match[2]), end: Number(match[3] ?? match[2]) })), ...[...text.matchAll(episodeOnly)]
    .filter(match => !explicit.some(part => part.index <= match.index && match.index < part.index + part[0].length))
    .map(match => ({ match, start: Number(match[1] ?? match[3]), end: Number(match[2] ?? match[1] ?? match[4] ?? match[3]) }))];
}

export function rssTitleEpisodes(title) {
  const markers = episodeMarkers(title.normalize('NFKC'));
  if (!markers.length) return [];
  const [{ start, end }] = markers;
  if (start < 1 || end < start || end - start > 200 || markers.some(marker => marker.start !== start || marker.end !== end)) return [];
  return Array.from({ length: end - start + 1 }, (_, index) => start + index);
}

function chineseSeason(text) {
  if (/^\d+$/u.test(text)) return Number(text);
  const numbers = '〇一二三四五六七八九';
  if (text.length === 1 && text !== '十') return numbers.indexOf(text);
  const match = /^([一二三四五六七八九]?)十([一二三四五六七八九]?)$/u.exec(text);
  return match ? (match[1] ? numbers.indexOf(match[1]) : 1) * 10 + (match[2] ? numbers.indexOf(match[2]) : 0) : -1;
}

export function rssSeason(title) {
  const normalized = title.normalize('NFKC');
  const seasons = new Set(episodeMarkers(normalized).map(marker => marker.season).filter(value => value !== undefined));
  for (const match of normalized.matchAll(/(?<![a-z0-9])(?:S|Season[ ._-]*)0*(\d{1,3})(?![a-z0-9])|第\s*([〇一二三四五六七八九十\d]+)\s*季/giu)) {
    seasons.add(match[1] === undefined ? chineseSeason(match[2]) : Number(match[1]));
  }
  if (seasons.size > 1 || [...seasons].some(season => season < 0 || season > 999)) throw new AppError('标题包含不一致的季号');
  return { season: seasons.values().next().value ?? 1, explicit: seasons.size > 0 };
}

export function rssTemplate(title, { season, explicit }) {
  const normalized = title.normalize('NFKC');
  if (!rssTitleEpisodes(normalized).length) return null;
  const markers = episodeMarkers(normalized).sort((a, b) => a.match.index - b.match.index);
  const before = normalized.slice(0, markers[0].match.index).trim();
  if (!/\p{L}/u.test(before)) return null;
  let end = markers[0].match.index;
  const parts = markers.map(({ match, season: markerSeason }) => {
    const text = normalized.slice(end, match.index);
    end = match.index + match[0].length;
    return [text.replace(releaseTag, '').replace(/[\s._\-\[\]()+]+/gu, ' ').trim(), markerSeason !== undefined ? 'SE' : match[3] ? 'zh' : 'E'];
  });
  const after = normalized.slice(end).replace(releaseTag, '').replace(/[\s._\-\[\]()+]+/gu, ' ').trim();
  // Keep the existing cache key shape for feeds that use a single marker.
  return [before, markers.length === 1 ? parts[0][1] : parts, after, season, explicit];
}

export function rssIdentity(value) {
  const name = typeof value?.name === 'string' ? value.name.trim() : '';
  if (!name || name.length > 200 || !normalizeName(name)) return null;
  const year = value.year == null ? null : value.year;
  if (year !== null && (!Number.isInteger(year) || year < 1800 || year > 2200)) return null;
  return { name, year, nameKey: rssKey('series-name', normalizeName(name)), workId: rssKey('series', normalizeName(name), year) };
}

export function episodeFiles(files, season, strict = false) {
  const results = [];
  for (const file of files) {
    if (!isVideo(file.name) || /(?:^|[ ._/-])(?:sample|trailer)(?:$|[ ._/-])/iu.test(file.name)) continue;
    const parts = file.name.normalize('NFKC').split(/[\\/]/u);
    const named = parts.at(-1);
    const markers = episodeMarkers(named);
    if (!markers.length) {
      if (strict) throw new AppError('文件清单包含无法识别集号的正片');
      continue;
    }
    const fileSeason = rssSeason(parts.join('/'));
    if (fileSeason.explicit && fileSeason.season !== season) throw new AppError('种子文件季号与确认季号不一致');
    const episodes = rssTitleEpisodes(named);
    if (!episodes.length) throw new AppError('种子文件集号范围无效');
    const first = Math.min(...markers.map(({ match }) => match.index));
    const title = named.slice(0, first).replace(/^\s*(?:\[[^\]]*\]\s*)+/u, '').replace(releaseTag, '').replace(/\b(?:19|20)\d{2}\b/gu, '');
    results.push({ index: file.index, episodes, ...(strict ? { workStem: normalizeName(title) } : {}) });
  }
  return results;
}
