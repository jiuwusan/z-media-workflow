import http from 'node:http';
import https from 'node:https';
import { isIP } from 'node:net';
import tls from 'node:tls';

const maxDescriptionLength = 16_000;
const maxDescriptionTextLength = 8_000;
const maxCandidateImages = 20;
const maxPosterBytes = 5 * 1024 * 1024;
const defaultPosterTimeoutMs = 15_000;
const maxPosterRedirects = 3;
const allowedPosterMime = /^image\/(?:jpeg|jpg|png|webp|gif)$/iu;

/** 截断常见 PT 描述尾部的影片参数、MediaInfo 与截屏区，保留前半段海报与作品介绍。 */
const tailCutPatterns = [
  /【\s*(?:影片参数|媒体参数|视频参数|视频截图|影片截图|截\s*图)\s*】/iu,
  /General\s+Information\s*:/iu,
  /(?:^|\n|>)\s*(?:\[?MEDIAINFO\]?|MediaInfo)\b/iu,
  /(?:^|\n|>)\s*(?:Screenshots?|Screen\s*Shots?)\s*:?/iu,
];

export interface PosterHttpProxy {
  host: string;
  port: number;
  username?: string;
  password?: string;
}

export interface DownloadedPoster {
  contentType: string;
  buffer: Buffer;
}

/** 清洗并裁剪 RSS 文章 description：去除尾部参数/截屏区并过滤无实质内容的纯空白标签。 */
export function cleanRssDescription(raw: string | null | undefined): string | null {
  if (typeof raw !== 'string') return null;
  let text = raw.replace(/\r\n?/gu, '\n');
  let cutIndex = text.length;
  for (const pattern of tailCutPatterns) {
    const match = pattern.exec(text);
    if (match && match.index < cutIndex) cutIndex = match.index;
  }
  text = text.slice(0, cutIndex).trim();
  if (!text) return null;

  const hasImage = /<img\b[^>]*\bsrc\s*=/iu.test(text);
  const plainText = text
    .replace(/<[^>]*>/gu, ' ')
    .replace(/&nbsp;|&#160;/giu, ' ')
    .replace(/\s+/gu, ' ')
    .trim();
  if (!plainText && !hasImage) return null;

  return text.length > maxDescriptionLength ? text.slice(0, maxDescriptionLength).trimEnd() : text;
}

/** 解码常见 HTML 实体，供纯文本摘要与图片链接清洗使用。 */
function decodeHtmlEntities(input: string): string {
  return input
    .replace(/&nbsp;|&#160;/giu, ' ')
    .replace(/&amp;/giu, '&')
    .replace(/&lt;/giu, '<')
    .replace(/&gt;/giu, '>')
    .replace(/&quot;/giu, '"')
    .replace(/&#39;|&apos;/giu, "'");
}

/** 从裁剪后的 RSS description HTML 提取纯文本摘要与按出现顺序去重的图片 URL 列表。 */
export function extractDescriptionPayload(rawHtml: string): { text: string; imageUrls: string[] } {
  const cleaned = cleanRssDescription(rawHtml);
  if (!cleaned) return { text: '', imageUrls: [] };

  const imageUrls: string[] = [];
  const seen = new Set<string>();
  for (const match of cleaned.matchAll(/<img\b[^>]*\bsrc\s*=\s*(?:"([^"]+)"|'([^']+)'|([^\s>]+))/giu)) {
    const candidate = decodeHtmlEntities((match[1] ?? match[2] ?? match[3] ?? '').trim());
    if (!/^https?:\/\//iu.test(candidate) || seen.has(candidate)) continue;
    seen.add(candidate);
    imageUrls.push(candidate);
    if (imageUrls.length >= maxCandidateImages) break;
  }

  // 剥离站点顶部免责声明 <fieldset>、脚本样式与 HTML 标签，保留清晰的换行结构。
  const withoutFieldsets = cleaned
    .replace(/<fieldset\b[\s\S]*?<\/fieldset>/giu, '\n')
    .replace(/<(?:script|style)\b[\s\S]*?<\/(?:script|style)>/giu, '\n')
    .replace(/<br\s*\/?>/giu, '\n')
    .replace(/<\/(?:p|div|li|tr|h[1-6])>/giu, '\n')
    .replace(/<[^>]*>/gu, '');
  const text = decodeHtmlEntities(withoutFieldsets)
    .split('\n')
    .map(line => line.replace(/[ \t\u3000]+/gu, ' ').trim())
    .filter(Boolean)
    .join('\n')
    .slice(0, maxDescriptionTextLength);

  return { text, imageUrls };
}

/** 判断 IPv4 地址是否属于私网、回环、链路本地或保留网段。 */
function isPrivateIpv4(ip: string): boolean {
  const parts = ip.split('.').map(Number);
  if (parts.length !== 4 || parts.some(part => !Number.isInteger(part) || part < 0 || part > 255)) return true;
  const [a, b] = parts;
  return a === 0 || a === 10 || a === 127
    || (a === 100 && b >= 64 && b <= 127)
    || (a === 169 && b === 254)
    || (a === 172 && b >= 16 && b <= 31)
    || (a === 192 && b === 168)
    || a >= 224;
}

/** 判断主机名或 IP 是否属于内网/回环地址，防止 SSRF。 */
export function isPublicHttpUrl(rawUrl: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return false;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
  if (parsed.username || parsed.password) return false;
  const host = parsed.hostname.replace(/^\[|\]$/gu, '').toLowerCase();
  if (!host || host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.internal')) {
    return false;
  }
  const ipVersion = isIP(host);
  if (ipVersion === 4) return !isPrivateIpv4(host);
  if (ipVersion === 6) {
    if (host === '::' || host === '::1') return false;
    if (/^(?:fc|fd)[0-9a-f]{2}:/iu.test(host) || /^fe[89ab][0-9a-f]:/iu.test(host)) return false;
    const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/iu.exec(host);
    if (mapped) return !isPrivateIpv4(mapped[1]);
    return true;
  }
  return host.includes('.');
}

/** 从 Node HTTP 响应流读取并校验体积上限。 */
function readResponseBuffer(response: http.IncomingMessage, maxBytes: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    response.on('data', (chunk: Buffer) => {
      total += chunk.byteLength;
      if (total > maxBytes) {
        response.destroy();
        reject(new Error('海报体积超过 5 MB 上限'));
        return;
      }
      chunks.push(chunk);
    });
    response.on('end', () => resolve(Buffer.concat(chunks, total)));
    response.on('error', reject);
  });
}

/** 通过可选 HTTP 代理发起单次 GET 请求，不自动跟随重定向以便逐跳校验目标地址。 */
async function requestOnce(
  target: URL,
  proxy: PosterHttpProxy | null | undefined,
  timeoutMs: number,
): Promise<{ statusCode: number; headers: http.IncomingHttpHeaders; body: Buffer }> {
  const headers: Record<string, string> = {
    'User-Agent': 'Z-Media-Workflow/1.0',
    Accept: 'image/jpeg,image/png,image/webp,image/gif,*/*;q=0.5',
  };
  if (!proxy) {
    const mod = target.protocol === 'https:' ? https : http;
    return new Promise((resolve, reject) => {
      const req = mod.request(target, { method: 'GET', headers, timeout: timeoutMs }, async res => {
        try {
          const statusCode = res.statusCode ?? 0;
          if (statusCode >= 300 && statusCode < 400 && res.headers.location) {
            res.resume();
            resolve({ statusCode, headers: res.headers, body: Buffer.alloc(0) });
            return;
          }
          const body = await readResponseBuffer(res, maxPosterBytes);
          resolve({ statusCode, headers: res.headers, body });
        } catch (error) {
          reject(error);
        }
      });
      req.on('timeout', () => req.destroy(new Error('海报下载超时')));
      req.on('error', reject);
      req.end();
    });
  }

  const proxyAuth = proxy.username || proxy.password
    ? 'Basic ' + Buffer.from(`${proxy.username ?? ''}:${proxy.password ?? ''}`).toString('base64')
    : undefined;

  if (target.protocol === 'http:') {
    return new Promise((resolve, reject) => {
      const req = http.request({
        host: proxy.host,
        port: proxy.port,
        method: 'GET',
        path: target.toString(),
        headers: {
          ...headers,
          Host: target.host,
          ...(proxyAuth ? { 'Proxy-Authorization': proxyAuth } : {}),
        },
        timeout: timeoutMs,
      }, async res => {
        try {
          const statusCode = res.statusCode ?? 0;
          if (statusCode >= 300 && statusCode < 400 && res.headers.location) {
            res.resume();
            resolve({ statusCode, headers: res.headers, body: Buffer.alloc(0) });
            return;
          }
          const body = await readResponseBuffer(res, maxPosterBytes);
          resolve({ statusCode, headers: res.headers, body });
        } catch (error) {
          reject(error);
        }
      });
      req.on('timeout', () => req.destroy(new Error('海报下载超时')));
      req.on('error', reject);
      req.end();
    });
  }

  // HTTPS 目标经由 HTTP CONNECT 隧道建立 TLS 连接。
  const targetPort = target.port ? Number(target.port) : 443;
  return new Promise((resolve, reject) => {
    const connectReq = http.request({
      host: proxy.host,
      port: proxy.port,
      method: 'CONNECT',
      path: `${target.hostname}:${targetPort}`,
      headers: {
        Host: `${target.hostname}:${targetPort}`,
        ...(proxyAuth ? { 'Proxy-Authorization': proxyAuth } : {}),
      },
      timeout: timeoutMs,
    });
    connectReq.on('timeout', () => connectReq.destroy(new Error('代理连接超时')));
    connectReq.on('error', reject);
    connectReq.on('connect', (connectRes, socket) => {
      if (connectRes.statusCode !== 200) {
        socket.destroy();
        reject(new Error(`代理隧道建立失败（HTTP ${connectRes.statusCode ?? 0}）`));
        return;
      }
      const tlsSocket = tls.connect({ socket, servername: target.hostname });
      const req = https.request({
        host: target.hostname,
        port: targetPort,
        path: target.pathname + target.search,
        method: 'GET',
        headers,
        createConnection: () => tlsSocket,
        timeout: timeoutMs,
      }, async res => {
        try {
          const statusCode = res.statusCode ?? 0;
          if (statusCode >= 300 && statusCode < 400 && res.headers.location) {
            res.resume();
            resolve({ statusCode, headers: res.headers, body: Buffer.alloc(0) });
            return;
          }
          const body = await readResponseBuffer(res, maxPosterBytes);
          resolve({ statusCode, headers: res.headers, body });
        } catch (error) {
          reject(error);
        }
      });
      req.on('timeout', () => req.destroy(new Error('海报下载超时')));
      req.on('error', reject);
      req.end();
    });
    connectReq.end();
  });
}

/** 安全下载远端海报图片，逐跳校验地址、复用可选代理并校验位图类型与体积上限。 */
export async function downloadRemotePoster(
  rawUrl: string,
  options?: { proxy?: PosterHttpProxy | null; timeoutMs?: number; allowPrivate?: boolean },
): Promise<DownloadedPoster> {
  const timeoutMs = options?.timeoutMs ?? defaultPosterTimeoutMs;
  let currentUrl = rawUrl.trim();
  for (let hop = 0; hop <= maxPosterRedirects; hop++) {
    if (!options?.allowPrivate && !isPublicHttpUrl(currentUrl)) {
      throw new Error('海报地址无效或不支持内网地址');
    }
    let parsed: URL;
    try {
      parsed = new URL(currentUrl);
    } catch {
      throw new Error('海报地址格式无效');
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      throw new Error('海报地址仅支持 HTTP/HTTPS');
    }
    const response = await requestOnce(parsed, options?.proxy, timeoutMs);
    if (response.statusCode >= 300 && response.statusCode < 400 && response.headers.location) {
      if (hop === maxPosterRedirects) throw new Error('海报地址重定向次数过多');
      currentUrl = new URL(response.headers.location, parsed).toString();
      continue;
    }
    if (response.statusCode !== 200) {
      throw new Error(`海报下载失败（HTTP ${response.statusCode}）`);
    }
    const rawMime = (response.headers['content-type'] ?? '').split(';', 1)[0].trim().toLowerCase();
    if (!allowedPosterMime.test(rawMime)) {
      throw new Error('海报响应格式不受支持');
    }
    if (!response.body.byteLength) {
      throw new Error('海报响应内容为空');
    }
    return {
      contentType: rawMime === 'image/jpg' ? 'image/jpeg' : rawMime,
      buffer: response.body,
    };
  }
  throw new Error('海报下载未完成');
}
