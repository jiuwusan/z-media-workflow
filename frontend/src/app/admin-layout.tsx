import Link from 'next/link';
import type { ReactNode } from 'react';

const menu = [
  { href: '/', label: '首页' },
  { href: '/configuration', label: '配置' },
] as const;

type AdminLayoutProps = {
  active: (typeof menu)[number]['href'];
  title: string;
  children: ReactNode;
};

export function AdminLayout({ active, title, children }: AdminLayoutProps) {
  return (
    <div className="admin-layout">
      <aside className="admin-sidebar">
        <div className="admin-brand">媒体工作流</div>
        <nav className="admin-menu" aria-label="管理菜单">
          {menu.map(({ href, label }) => (
            <Link key={href} href={href} aria-current={active === href ? 'page' : undefined}>
              {label}
            </Link>
          ))}
        </nav>
      </aside>
      <main className="admin-content" aria-labelledby="admin-page-title">
        <div className="admin-content-inner">
          <h1 id="admin-page-title">{title}</h1>
          {children}
        </div>
      </main>
    </div>
  );
}
