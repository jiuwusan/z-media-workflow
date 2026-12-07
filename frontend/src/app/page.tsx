import { Button } from 'antd';
import Link from 'next/link';
import { redirect } from 'next/navigation';
import { AdminLayout } from './admin-layout';
import { UiIcon } from './brand';
import { getSetupStatus } from './setup/status';
import { SetupUnavailable } from './setup/unavailable';

export const dynamic = 'force-dynamic';

const shortcuts = [
  { href: '/subscriptions', title: '订阅管理', description: '管理 qBittorrent RSS 订阅源并浏览文章。', icon: 'rss' },
  { href: '/download-rules', title: '下载规则', description: '配置自动下载规则并查看执行记录。', icon: 'download' },
  { href: '/configuration', title: '服务配置', description: '管理 qBittorrent、Jellyfin 和 DeepSeek 的连接。', icon: 'settings' },
] as const;

export default async function HomePage() {
  const initialized = await getSetupStatus();
  if (initialized === false) {
    redirect('/setup');
  }

  return (
    <AdminLayout active="/" title="首页">
      {initialized === null ? (
        <SetupUnavailable href="/" />
      ) : (
        <>
          <section className="dashboard-hero" aria-labelledby="workspace-heading">
            <div className="dashboard-hero-copy">
              <h2 id="workspace-heading">管理你的媒体工作流</h2>
              <p>在一个管理端查看订阅更新、维护服务连接。</p>
              <Link className="hero-link" href="/subscriptions">
                查看订阅 <span aria-hidden="true">→</span>
              </Link>
            </div>
          </section>
          <section className="dashboard-section" aria-labelledby="shortcut-heading">
            <h2 id="shortcut-heading">常用入口</h2>
            <div className="dashboard-shortcuts">
              {shortcuts.map(({ href, title, description, icon }) => (
                <Link key={href} className="shortcut" href={href}>
                  <UiIcon name={icon} />
                  <div><h3>{title}</h3><p>{description}</p></div>
                  <span className="shortcut-arrow" aria-hidden="true">→</span>
                </Link>
              ))}
            </div>
          </section>
          <section className="connection" aria-labelledby="connection-heading">
            <UiIcon name="health" />
            <div className="connection-copy">
              <h2 id="connection-heading">系统连接</h2>
              <p>检查 API、MySQL 和 Redis 的运行状态。</p>
            </div>
            <Button href="/api/health">查看健康检查</Button>
          </section>
        </>
      )}
    </AdminLayout>
  );
}
