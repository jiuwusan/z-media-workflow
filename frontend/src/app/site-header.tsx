import type { ReactNode } from 'react';
import { Brand } from './brand';

/** 显示品牌，并按页面布局放置菜单按钮和账号操作。 */
export function SiteHeader({ menu, actions }: { menu?: ReactNode; actions?: ReactNode }) {
  return (
    <header className="site-header">
      <div className="site-header-inner">
        <div className="site-header-brand">
          {menu}
          <Brand />
        </div>
        {actions}
      </div>
    </header>
  );
}

/** 为独立页面保留现有品牌栏。 */
export default function StandaloneLayout({ children }: { children: ReactNode }) {
  return <><SiteHeader />{children}</>;
}
