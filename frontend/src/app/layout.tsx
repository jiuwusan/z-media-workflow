import { AntdRegistry } from '@ant-design/nextjs-registry';
import type { Metadata } from 'next';
import type { ReactNode } from 'react';
import { UiTheme } from './ui-theme';
import './globals.css';

export const metadata: Metadata = {
  title: '媒体工作流',
  description: '媒体工作流管理端',
};

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="zh-CN">
      <body>
        <AntdRegistry><UiTheme>{children}</UiTheme></AntdRegistry>
      </body>
    </html>
  );
}
