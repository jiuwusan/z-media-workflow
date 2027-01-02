export const jellyfinClientHeader = 'MediaBrowser Client="Z Media Workflow", Device="Server", DeviceId="z-media-workflow", Version="1.0.0"';

/** 生成兼容 Jellyfin 10.11 与 12.x 的标准 MediaBrowser 鉴权头（12.0+ 默认禁用 X-Emby-Token，Token 按 URL 解码）。 */
export function jellyfinAuthHeader(apiKey: string): string {
  return `${jellyfinClientHeader}, Token="${encodeURIComponent(apiKey)}"`;
}
