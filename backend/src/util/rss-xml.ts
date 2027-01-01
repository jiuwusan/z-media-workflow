import { createHash } from 'node:crypto';
import { canonicalTorrentUrl, hasRssTorrent } from './rss-download-match';

const maxXmlDepth = 64;
const maxIndexedKeyLength = 500;

export class RssXmlParseError extends Error {
  constructor(message = '订阅地址返回的不是有效的 RSS 或 Atom XML') {
    super(message);
    this.name = 'RssXmlParseError';
  }
}

export interface ParsedRssXmlArticle {
  articleGuid: string;
  title: string;
  link: string | null;
  torrentUrl: string | null;
  canonicalTorrentUrl: string | null;
  category: string | null;
  author: string | null;
  comments: string | null;
  description: string | null;
  publishedAt: Date | null;
  rawDate: string | null;
}

export interface ParsedRssXmlFeed {
  siteTitle: string | null;
  lastBuildDate: string | null;
  articles: ParsedRssXmlArticle[];
}

interface XmlNode {
  name: string;
  localName: string;
  attrs: Record<string, string>;
  textParts: string[];
  children: XmlNode[];
}

const namedEntities: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: '\u00A0',
};

/** 单遍解码标准 XML 字符实体与数值字符引用，避免二次反转义。 */
export function decodeXmlEntities(input: string): string {
  if (!input.includes('&')) return input;
  return input.replace(/&(#x[0-9a-fA-F]+|#[0-9]+|[a-zA-Z][a-zA-Z0-9]{1,7});/gu, (full, entity: string) => {
    if (entity[0] === '#') {
      const code = entity[1] === 'x' || entity[1] === 'X'
        ? Number.parseInt(entity.slice(2), 16)
        : Number.parseInt(entity.slice(1), 10);
      if (
        Number.isInteger(code)
        && (code === 0x09 || code === 0x0a || code === 0x0d || (code >= 0x20 && code <= 0x10ffff))
        && !(code >= 0xd800 && code <= 0xdfff)
      ) {
        return String.fromCodePoint(code);
      }
      return full;
    }
    return namedEntities[entity] ?? full;
  });
}

/** 剥离订阅 URL 中的用户信息、查询参数与锚点，确保日志与报错消息绝不泄露 passkey/sign/token。 */
export function redactFeedUrl(rawUrl: string): string {
  const parsed = URL.parse(rawUrl.trim());
  if (!parsed) return '订阅地址';
  return `${parsed.protocol}//${parsed.host}${parsed.pathname}`;
}

/** 将候选订阅名称清洗为合法的单标签订阅名（替换英文逗号与控制字符并折叠空白）。 */
export function sanitizeExtractedFeedName(raw: string | null | undefined, fallbackUrl: string): string {
  const cleaned = (raw ?? '')
    .replace(/[\u0000-\u001f\u007f,]+/gu, ' ')
    .replace(/\s+/gu, ' ')
    .trim()
    .slice(0, 128)
    .trim();
  if (cleaned) return cleaned;
  const host = URL.parse(fallbackUrl)?.hostname?.replace(/[\u0000-\u001f\u007f,]+/gu, '').trim().slice(0, 128);
  return host || 'RSS 订阅';
}

/** 控制唯一索引与规范种子键长度，超长值稳定哈希为固定长度字符串。 */
export function normalizeIndexedRssKey(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.length <= maxIndexedKeyLength) return trimmed;
  return 'sha256:' + createHash('sha256').update(trimmed).digest('hex');
}

/** 取 XML 标签去掉命名空间前缀的小写本地名。 */
function toLocalTagName(rawName: string): string {
  const lower = rawName.toLowerCase();
  const colonIdx = lower.indexOf(':');
  return colonIdx >= 0 ? lower.slice(colonIdx + 1) : lower;
}

/** 扫描标签内部属性直到闭合 `>`，正确跳过引号包裹的 `>` 与 `/`。 */
function readTagEnd(xml: string, start: number): number {
  let quote = '';
  for (let i = start; i < xml.length; i++) {
    const ch = xml[i];
    if (quote) {
      if (ch === quote) quote = '';
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === '>') {
      return i;
    }
  }
  return -1;
}

/** 跳过安全的 `<!DOCTYPE ...>` 声明，若包含 `<!ENTITY` 实体定义则立即拒绝以杜绝 XXE 与实体膨胀攻击。 */
function skipSafeDoctype(xml: string, start: number): number {
  let depth = 0;
  let quote = '';
  for (let i = start + 9; i < xml.length; i++) {
    const ch = xml[i];
    if (quote) {
      if (ch === quote) quote = '';
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === '[') {
      depth++;
    } else if (ch === ']') {
      if (depth > 0) depth--;
    } else if (ch === '>' && depth === 0) {
      const slice = xml.slice(start, i + 1);
      if (/<!ENTITY\b/iu.test(slice)) {
        throw new RssXmlParseError('不支持包含自定义或外部实体声明的 XML');
      }
      return i + 1;
    }
  }
  throw new RssXmlParseError();
}

/** 解析起始标签中的标签名、键值属性表与自闭合标记。 */
function parseOpenTag(tagBody: string): { name: string; attrs: Record<string, string>; selfClosing: boolean } {
  let body = tagBody.trim();
  const selfClosing = body.endsWith('/');
  if (selfClosing) body = body.slice(0, -1).trim();
  const nameMatch = /^([A-Za-z_][\w:.-]*)/u.exec(body);
  if (!nameMatch) throw new RssXmlParseError();
  const name = nameMatch[1].toLowerCase();
  const rest = body.slice(nameMatch[0].length);
  const attrs: Record<string, string> = {};
  const attrPattern = /([A-Za-z_][\w:.-]*)\s*=\s*(?:"([^"]*)"|'([^']*)')/gu;
  for (const match of rest.matchAll(attrPattern)) {
    const attrName = match[1].toLowerCase();
    const rawVal = match[2] ?? match[3] ?? '';
    attrs[attrName] = decodeXmlEntities(rawVal);
  }
  return { name, attrs, selfClosing };
}

/** 将 XML 文本解析为轻量元素树，保留 CDATA 原样内容并拒绝未闭合/畸形结构。 */
function parseXmlRoot(rawXml: string): XmlNode {
  const xml = rawXml.replace(/^\uFEFF/u, '').trim();
  if (!xml.startsWith('<')) throw new RssXmlParseError();

  const stack: XmlNode[] = [];
  let root: XmlNode | null = null;
  let pos = 0;

  while (pos < xml.length) {
    const lt = xml.indexOf('<', pos);
    if (lt < 0) {
      const trailing = xml.slice(pos);
      if (stack.length > 0 && trailing) {
        stack[stack.length - 1].textParts.push(decodeXmlEntities(trailing));
      } else if (trailing.trim()) {
        throw new RssXmlParseError();
      }
      break;
    }

    if (lt > pos) {
      const text = xml.slice(pos, lt);
      if (stack.length > 0) {
        stack[stack.length - 1].textParts.push(decodeXmlEntities(text));
      } else if (text.trim()) {
        throw new RssXmlParseError();
      }
    }

    if (xml.startsWith('<!--', lt)) {
      const endComment = xml.indexOf('-->', lt + 4);
      if (endComment < 0) throw new RssXmlParseError();
      pos = endComment + 3;
      continue;
    }

    if (xml.startsWith('<![CDATA[', lt)) {
      if (stack.length === 0) throw new RssXmlParseError();
      const endCdata = xml.indexOf(']]>', lt + 9);
      if (endCdata < 0) throw new RssXmlParseError();
      stack[stack.length - 1].textParts.push(xml.slice(lt + 9, endCdata));
      pos = endCdata + 3;
      continue;
    }

    if (xml.startsWith('<?', lt)) {
      const endPi = xml.indexOf('?>', lt + 2);
      if (endPi < 0) throw new RssXmlParseError();
      pos = endPi + 2;
      continue;
    }

    if (/^<!DOCTYPE\b/iu.test(xml.slice(lt, lt + 10))) {
      pos = skipSafeDoctype(xml, lt);
      continue;
    }

    if (xml.startsWith('<!', lt)) {
      throw new RssXmlParseError();
    }

    const gt = readTagEnd(xml, lt + 1);
    if (gt < 0) throw new RssXmlParseError();
    const inner = xml.slice(lt + 1, gt).trim();
    if (!inner) throw new RssXmlParseError();

    if (inner.startsWith('/')) {
      const closeName = inner.slice(1).trim().toLowerCase();
      const top = stack.pop();
      if (!top || top.name !== closeName) throw new RssXmlParseError();
      pos = gt + 1;
      continue;
    }

    if (root && stack.length === 0) {
      throw new RssXmlParseError();
    }

    const { name, attrs, selfClosing } = parseOpenTag(inner);
    const node: XmlNode = {
      name,
      localName: toLocalTagName(name),
      attrs,
      textParts: [],
      children: [],
    };

    if (stack.length > 0) {
      stack[stack.length - 1].children.push(node);
    } else {
      root = node;
    }

    if (!selfClosing) {
      if (stack.length + 1 > maxXmlDepth) throw new RssXmlParseError('XML 嵌套层级超出安全上限');
      stack.push(node);
    }
    pos = gt + 1;
  }

  if (!root || stack.length !== 0) throw new RssXmlParseError();
  return root;
}

/** 读取节点拼接文本并按需裁剪首尾空白。 */
function nodeText(node: XmlNode | undefined, trim = true): string {
  if (!node) return '';
  const joined = node.textParts.join('');
  return trim ? joined.trim() : joined;
}

/** 查找首个匹配指定名称的直接子节点。 */
function findChild(parent: XmlNode, predicate: (child: XmlNode) => boolean): XmlNode | undefined {
  return parent.children.find(predicate);
}

/** 判断链接本身是否直接指向种子下载端点或磁力链接。 */
function looksLikeDirectTorrentLink(url: string): boolean {
  if (!hasRssTorrent({ torrentURL: url })) return false;
  return /^magnet:\?/iu.test(url)
    || /\.torrent(?:[?#]|$)/iu.test(url)
    || /\/(?:download\.php|dlv2)\b/iu.test(url);
}

/** 解析发布时间文本，无效日期返回 null。 */
function parsePubDate(raw: string | null): Date | null {
  if (!raw) return null;
  const ts = Date.parse(raw);
  return Number.isFinite(ts) ? new Date(ts) : null;
}

/** 从单条 RSS 2.0 / RDF `<item>` 节点提取标准化文章结构。 */
function extractRssItem(item: XmlNode): ParsedRssXmlArticle | null {
  const titleText = nodeText(findChild(item, c => c.localName === 'title'));
  const rawGuid = nodeText(findChild(item, c => c.localName === 'guid'));
  const plainLinkNode = findChild(item, c => c.name === 'link' && Boolean(nodeText(c)));
  const atomAltLink = findChild(item, c => c.localName === 'link' && (!c.attrs.rel || c.attrs.rel === 'alternate') && Boolean(c.attrs.href));
  const link = (nodeText(plainLinkNode) || atomAltLink?.attrs.href?.trim() || '') || null;

  const contentEncoded = nodeText(findChild(item, c => c.name === 'content:encoded' || c.localName === 'encoded'));
  const descText = nodeText(findChild(item, c => c.localName === 'description'));
  const description = (contentEncoded || descText) || null;

  const categories = item.children
    .filter(c => c.localName === 'category')
    .map(c => nodeText(c))
    .filter(Boolean);
  const category = categories.length ? categories.join(', ').slice(0, 255) : null;

  const author = (
    nodeText(findChild(item, c => c.localName === 'author'))
    || nodeText(findChild(item, c => c.name === 'dc:creator' || c.localName === 'creator'))
  ).slice(0, 255) || null;

  const comments = nodeText(findChild(item, c => c.localName === 'comments')) || null;
  const rawDate = (
    nodeText(findChild(item, c => c.localName === 'pubdate'))
    || nodeText(findChild(item, c => c.name === 'dc:date' || c.localName === 'date'))
  ).slice(0, 128) || null;

  const enclosures = item.children.filter(c => c.localName === 'enclosure' && typeof c.attrs.url === 'string');
  const validEnclosures = enclosures
    .map(c => ({ url: c.attrs.url.trim(), type: (c.attrs.type ?? '').toLowerCase() }))
    .filter(entry => hasRssTorrent({ torrentURL: entry.url }));
  const preferredEnclosure = validEnclosures.find(e => e.type.includes('bittorrent') || /^magnet:\?/iu.test(e.url))
    ?? validEnclosures[0];

  const mediaContent = findChild(
    item,
    c => c.name === 'media:content'
      && (c.attrs.type ?? '').toLowerCase().includes('bittorrent')
      && Boolean(c.attrs.url && hasRssTorrent({ torrentURL: c.attrs.url.trim() })),
  );

  let torrentUrl: string | null = preferredEnclosure?.url
    ?? (mediaContent?.attrs.url ? mediaContent.attrs.url.trim() : null);
  if (!torrentUrl && link && looksLikeDirectTorrentLink(link)) {
    torrentUrl = link;
  }

  const fallbackTitle = titleText || rawGuid || torrentUrl || link || '';
  if (!fallbackTitle) return null;

  const rawCanonical = torrentUrl ? canonicalTorrentUrl(torrentUrl) : null;
  const canonicalKey = rawCanonical ? normalizeIndexedRssKey(rawCanonical) : null;
  const computedGuid = rawGuid
    || rawCanonical
    || link
    || ('sha256:' + createHash('sha256').update(`${fallbackTitle}\0${rawDate ?? ''}`).digest('hex'));

  return {
    articleGuid: normalizeIndexedRssKey(computedGuid),
    title: fallbackTitle,
    link,
    torrentUrl,
    canonicalTorrentUrl: canonicalKey,
    category,
    author,
    comments,
    description,
    publishedAt: parsePubDate(rawDate),
    rawDate,
  };
}

/** 从单条 Atom `<entry>` 节点提取标准化文章结构。 */
function extractAtomEntry(entry: XmlNode): ParsedRssXmlArticle | null {
  const titleText = nodeText(findChild(entry, c => c.localName === 'title'));
  const rawId = nodeText(findChild(entry, c => c.localName === 'id'));

  const linkNodes = entry.children.filter(c => c.localName === 'link');
  const enclosureNode = linkNodes.find(c => {
    const href = c.attrs.href?.trim() ?? '';
    const rel = (c.attrs.rel ?? '').toLowerCase();
    const type = (c.attrs.type ?? '').toLowerCase();
    return (rel === 'enclosure' || type.includes('bittorrent')) && hasRssTorrent({ torrentURL: href });
  });
  const altNode = linkNodes.find(c => {
    const rel = (c.attrs.rel ?? 'alternate').toLowerCase();
    return rel === 'alternate' && Boolean(c.attrs.href?.trim() || nodeText(c));
  }) ?? linkNodes.find(c => Boolean(c.attrs.href?.trim()));

  const link = (altNode?.attrs.href?.trim() || nodeText(altNode) || '') || null;
  let torrentUrl = enclosureNode?.attrs.href?.trim() || null;
  if (!torrentUrl && link && looksLikeDirectTorrentLink(link)) {
    torrentUrl = link;
  }

  const contentText = nodeText(findChild(entry, c => c.localName === 'content'));
  const summaryText = nodeText(findChild(entry, c => c.localName === 'summary'));
  const description = (contentText || summaryText) || null;

  const categories = entry.children
    .filter(c => c.localName === 'category')
    .map(c => (c.attrs.label || c.attrs.term || nodeText(c)).trim())
    .filter(Boolean);
  const category = categories.length ? categories.join(', ').slice(0, 255) : null;

  const authorNode = findChild(entry, c => c.localName === 'author');
  const authorName = authorNode
    ? (nodeText(findChild(authorNode, c => c.localName === 'name')) || nodeText(authorNode))
    : '';
  const author = authorName.slice(0, 255) || null;

  const rawDate = (
    nodeText(findChild(entry, c => c.localName === 'published'))
    || nodeText(findChild(entry, c => c.localName === 'updated'))
  ).slice(0, 128) || null;

  const fallbackTitle = titleText || rawId || torrentUrl || link || '';
  if (!fallbackTitle) return null;

  const rawCanonical = torrentUrl ? canonicalTorrentUrl(torrentUrl) : null;
  const canonicalKey = rawCanonical ? normalizeIndexedRssKey(rawCanonical) : null;
  const computedGuid = rawId
    || rawCanonical
    || link
    || ('sha256:' + createHash('sha256').update(`${fallbackTitle}\0${rawDate ?? ''}`).digest('hex'));

  return {
    articleGuid: normalizeIndexedRssKey(computedGuid),
    title: fallbackTitle,
    link,
    torrentUrl,
    canonicalTorrentUrl: canonicalKey,
    category,
    author,
    comments: null,
    description,
    publishedAt: parsePubDate(rawDate),
    rawDate,
  };
}

/** 解析 RSS 2.0、RDF 或 Atom XML 文本，输出频道元信息与按 GUID 去重后的标准化文章列表。 */
export function parseRssFeedXml(rawXml: string): ParsedRssXmlFeed {
  if (typeof rawXml !== 'string' || !rawXml.trim()) {
    throw new RssXmlParseError();
  }
  const root = parseXmlRoot(rawXml);
  let siteTitle: string | null = null;
  let lastBuildDate: string | null = null;
  const rawArticles: Array<ParsedRssXmlArticle | null> = [];

  if (root.localName === 'rss') {
    const channel = findChild(root, c => c.localName === 'channel');
    if (!channel) throw new RssXmlParseError();
    siteTitle = nodeText(findChild(channel, c => c.localName === 'title')).slice(0, 255) || null;
    lastBuildDate = (
      nodeText(findChild(channel, c => c.localName === 'lastbuilddate'))
      || nodeText(findChild(channel, c => c.localName === 'pubdate'))
    ).slice(0, 128) || null;
    for (const child of channel.children) {
      if (child.localName === 'item') rawArticles.push(extractRssItem(child));
    }
  } else if (root.localName === 'rdf') {
    const channel = findChild(root, c => c.localName === 'channel');
    if (channel) {
      siteTitle = nodeText(findChild(channel, c => c.localName === 'title')).slice(0, 255) || null;
      lastBuildDate = (
        nodeText(findChild(channel, c => c.localName === 'date'))
        || nodeText(findChild(channel, c => c.localName === 'pubdate'))
      ).slice(0, 128) || null;
    }
    for (const child of [...root.children, ...(channel?.children ?? [])]) {
      if (child.localName === 'item') rawArticles.push(extractRssItem(child));
    }
  } else if (root.localName === 'feed') {
    siteTitle = nodeText(findChild(root, c => c.localName === 'title')).slice(0, 255) || null;
    lastBuildDate = (
      nodeText(findChild(root, c => c.localName === 'updated'))
      || nodeText(findChild(root, c => c.localName === 'published'))
    ).slice(0, 128) || null;
    for (const child of root.children) {
      if (child.localName === 'entry') rawArticles.push(extractAtomEntry(child));
    }
  } else {
    throw new RssXmlParseError();
  }

  const seenGuids = new Set<string>();
  const articles: ParsedRssXmlArticle[] = [];
  for (const item of rawArticles) {
    if (!item || seenGuids.has(item.articleGuid)) continue;
    seenGuids.add(item.articleGuid);
    articles.push(item);
  }

  return {
    siteTitle,
    lastBuildDate,
    articles,
  };
}
