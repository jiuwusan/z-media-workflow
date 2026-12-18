import { AntdRegistry } from '@ant-design/nextjs-registry';
import type { Metadata } from 'next';
import type { ReactNode } from 'react';
import { UiTheme } from './ui-theme';
import './styles.css';

export const metadata: Metadata = {
  title: 'Z Media Workflow',
  description: 'Z Media Workflow 媒体与订阅工作流',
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
