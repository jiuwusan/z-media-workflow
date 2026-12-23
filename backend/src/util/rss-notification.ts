import { createSocket } from 'node:dgram';
import { lookup } from 'node:dns/promises';
import { existsSync } from 'node:fs';
import { isIP } from 'node:net';
import { readAppBasePath } from './env';

export const rssCallbackPath = '/api/rss/download/callback';
export const rssNotificationConfigName = 'rss.download.notifications';
export const rssCallbackProbePath = rssCallbackPath + '/probe';
export const rssCallbackProofHeader = 'X-Media-Workflow-Notification-Proof';
export type NotificationEvent = 'added' | 'completed';
type NotificationOwner = 'unset' | 'managed' | 'external';

export const rssNotificationKeys = {
  added: { enabled: 'autorun_on_torrent_added_enabled', command: 'autorun_on_torrent_added_program' },
  completed: { enabled: 'autorun_enabled', command: 'autorun_program' },
} as const;
export type RssNotificationPreferences = {
  autorun_on_torrent_added_enabled: boolean;
  autorun_on_torrent_added_program: string;
  autorun_enabled: boolean;
  autorun_program: string;
};

/** 仅接受普通 HTTP(S) 访问基准地址（允许无尾斜杠的安全子路径），由后端统一追加固定回调路径。 */
export function rssCallbackOrigin(input: string): string | undefined {
  const match = /^(https?:\/\/[a-z0-9.\-:[\]]+)((?:\/[a-z0-9._~-]+)*)\/?$/iu.exec(input);
  if (!match) return undefined;
  const rawPath = match[2];
  if (rawPath.split('/').some(segment => segment === '.' || segment === '..')) return undefined;
  const url = URL.parse(input);
  if (!url || !['https:', 'http:'].includes(url.protocol) || url.username || url.password
    || url.search || url.hash || !url.hostname) return undefined;
  const pathname = url.pathname.replace(/\/+$/u, '');
  return `${url.origin}${pathname}`;
}

/** 构造固定的 qBittorrent 通知程序，地址和凭据已由调用方校验。 */
export function buildRssHook(event: NotificationEvent, origin: string, token: string): string {
  const body = JSON.stringify({ event, torrentHash: '%K' });
  // 让 curl 编码分类，避免 qBittorrent 替换占位符后破坏 JSON 中的引号。
  return 'curl --max-time 10 -H "Authorization: Bearer ' + token + '" --json "' + body + '"'
    + (event === 'added' ? ' --url-query "category=%L"' : '')
    + ' "' + origin + rssCallbackPath + '"';
}

/** 识别工具箱生成的 JSON 回调命令及其地址。 */
export function describeRssHook(enabled: boolean, command: string, event: NotificationEvent, token: string | undefined) {
  const value = command.trim();
  if (!value) return { enabled, owner: 'unset' as NotificationOwner, callbackUrl: null };

  const target = /\s+"([^"\s]+)"$/u.exec(value)?.[1];
  if (target && token && target.endsWith(rssCallbackPath)) {
    const base = rssCallbackOrigin(target.slice(0, -rssCallbackPath.length));
    if (base && value === buildRssHook(event, base, token)) {
      return { enabled, owner: 'managed' as NotificationOwner, callbackUrl: target };
    }
  }
  return { enabled, owner: 'external' as NotificationOwner, callbackUrl: null };
}

/** 排除无法作为另一台主机的访问地址使用的 IP。 */
function usableAddress(ip: string): boolean {
  if (isIP(ip) === 4) return !/^(?:0|127)\.|^169\.254\./u.test(ip) && Number(ip.split('.')[0]) < 224;
  return isIP(ip) === 6 && !/^(?:::1?$|fe[89ab]|ff|::ffff:)/iu.test(ip);
}

/** 让系统选择去往 qBittorrent 的源地址，建立 UDP 路由但不发送数据。 */
function routeAddress(ip: string, family: number, port: number): Promise<string | null> {
  return new Promise(resolve => {
    const socket = createSocket(family === 6 ? 'udp6' : 'udp4');
    const complete = (address: string | null) => {
      clearTimeout(timer);
      try { socket.close(); } catch { /* 路由探测失败时，套接字可能尚未绑定。 */ }
      resolve(address);
    };
    const timer = setTimeout(() => complete(null), 1500);
    socket.once('error', () => complete(null));
    socket.connect(port, ip, () => complete(socket.address().address));
  });
}

/** 识别本机访问 qBittorrent 时选用的 IP。容器环境无法据此推断宿主机地址。 */
export async function detectRssCallbackHost(
  baseUrl: string, container = existsSync('/.dockerenv') || existsSync('/run/.containerenv'),
): Promise<{ ip: string | null; callbackUrl: string | null; reason: string | null }> {
  if (container) return { ip: null, callbackUrl: null, reason: 'Docker 环境无法从容器网络确认宿主机 IP，请使用共享网络地址或手动配置' };
  const url = URL.parse(baseUrl);
  if (url) {
    try {
      const hosts = await lookup(url.hostname.replace(/^\[|\]$/gu, ''), { all: true });
      const port = Number(url.port || (url.protocol === 'https:' ? 443 : 80));
      const addresses = await Promise.all(hosts.map(({ address, family }) => routeAddress(address, family, port)));
      const ip = addresses.find((address): address is string => !!address && usableAddress(address));
      if (ip) {
        const host = isIP(ip) === 6 ? '[' + ip + ']' : ip;
        return { ip, callbackUrl: 'http://' + host + ':3000' + readAppBasePath() + rssCallbackPath, reason: null };
      }
    } catch {
      // DNS 或路由无法核对时交由管理员填写地址。
    }
  }
  return { ip: null, callbackUrl: null, reason: '未能识别可用的工具箱主机 IP，请手动配置地址' };
}
