import { AntdRegistry } from '@ant-design/nextjs-registry';
import type { Metadata, Viewport } from 'next';
import type { ReactNode } from 'react';
import { withBasePath } from './base-path';
import { UiTheme } from './ui-theme';
import './styles.css';

export const viewport: Viewport = {
  width: 'device-width',
  initialScale: 1,
  viewportFit: 'cover',
  themeColor: '#ffffff',
};

export const metadata: Metadata = {
  title: 'Z Media Workflow',
  description: 'Z Media Workflow 媒体与订阅工作流',
  applicationName: 'Z Media Workflow',
  manifest: withBasePath('/manifest.webmanifest'),
  icons: {
    icon: [
      { url: withBasePath('/favicon.ico'), sizes: 'any' },
      { url: withBasePath('/icon.svg'), type: 'image/svg+xml' },
      { url: withBasePath('/icon-192.png'), type: 'image/png', sizes: '192x192' },
      { url: withBasePath('/icon-512.png'), type: 'image/png', sizes: '512x512' },
    ],
    shortcut: [withBasePath('/favicon.ico')],
    apple: [{ url: withBasePath('/apple-touch-icon.png'), sizes: '180x180', type: 'image/png' }],
  },
  appleWebApp: {
    capable: true,
    title: 'Z Media',
    statusBarStyle: 'default',
  },
  // Next.js 16 将 appleWebApp.capable 仅渲染为 mobile-web-app-capable，补充保留旧标签以兼容局域网 HTTP 下的 iOS Safari 独立窗口启动。
  other: {
    'apple-mobile-web-app-capable': 'yes',
  },
};

/** 为所有路由提供全站组件主题。 */
export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="zh-CN">
      <body>
        <AntdRegistry layer>
          <UiTheme>{children}</UiTheme>
        </AntdRegistry>
      </body>
    </html>
  );
}
