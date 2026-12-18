import type { MetadataRoute } from 'next';

/** 输出 Web App Manifest，支持 iOS 与 Android 移动端添加到主屏幕并以独立窗口启动。 */
export default function manifest(): MetadataRoute.Manifest {
  return {
    id: '/',
    name: 'Z Media Workflow',
    short_name: 'Z Media',
    description: 'Z Media Workflow 媒体与订阅工作流',
    start_url: '/',
    scope: '/',
    display: 'standalone',
    background_color: '#f4f7fb',
    theme_color: '#ffffff',
    lang: 'zh-CN',
    icons: [
      { src: '/icon-192.png', sizes: '192x192', type: 'image/png', purpose: 'any' },
      { src: '/icon-512.png', sizes: '512x512', type: 'image/png', purpose: 'any' },
      { src: '/icon-maskable-512.png', sizes: '512x512', type: 'image/png', purpose: 'maskable' },
    ],
  };
}
