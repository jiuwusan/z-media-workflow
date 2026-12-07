import Link from 'next/link';
import type { ReactNode } from 'react';
import { Brand, UiIcon } from './brand';

const menu = [
  { href: '/', label: '首页', icon: 'home' },
  { href: '/subscriptions', label: '订阅管理', icon: 'rss' },
  { href: '/download-rules', label: '下载规则', icon: 'download' },
  { href: '/tasks', label: '任务管理', icon: 'tasks' },
  { href: '/recognition', label: '媒体识别', icon: 'search' },
  { href: '/torrent-naming', label: '命名检查', icon: 'naming' },
  { href: '/torrent-notifications', label: '种子通知', icon: 'notifications' },
  { href: '/torrent-cleanup', label: '种子清理', icon: 'cleanup' },
  { href: '/library', label: '媒体库', icon: 'library' },
  { href: '/configuration', label: '配置', icon: 'settings' },
] as const;

type AdminLayoutProps = {
  active: (typeof menu)[number]['href'];
  title: string;
  description?: string;
  children: ReactNode;
};

export function AdminLayout({ active, title, description, children }: AdminLayoutProps) {
  return (
    <div className="admin-layout">
      <aside className="admin-sidebar">
        <Brand />
        <nav className="admin-menu" aria-label="管理菜单">
          {menu.map(({ href, label, icon }) => (
            <Link key={href} href={href} aria-current={active === href ? 'page' : undefined}>
              <UiIcon name={icon} />
              {label}
            </Link>
          ))}
        </nav>
      </aside>
      <main className="admin-content" aria-labelledby="admin-page-title">
        <div className="admin-content-inner">
          <header className="page-heading">
            <h1 id="admin-page-title">{title}</h1>
            {description && <p>{description}</p>}
          </header>
          {children}
        </div>
      </main>
    </div>
  );
}
