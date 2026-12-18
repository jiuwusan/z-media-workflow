'use client';

import { DownloadOutlined, HomeOutlined, LogoutOutlined, MenuOutlined, SettingOutlined, TeamOutlined, UserOutlined, VideoCameraOutlined, WifiOutlined } from '@ant-design/icons';
import { Alert, Button, Drawer, Spin, Tag } from 'antd';
import Link from 'next/link';
import { usePathname, useRouter } from 'next/navigation';
import { useEffect, useState } from 'react';
import type { ReactNode } from 'react';
import { ApiCode, requestApi } from './api-response';
import { useSetupStatus } from './setup/setup-status';
import { SiteHeader } from './site-header';
import styles from './workspace-shell.module.css';

type SignedInUser = { id: number; username: string; role: 'admin' | 'user' };

const menuGroups = [
  {
    label: '概览',
    items: [
      { href: '/', label: '首页', icon: HomeOutlined, access: 'all' },
    ],
  },
  {
    label: '媒体与订阅',
    items: [
      { href: '/admin/rss', label: 'RSS 管理', icon: WifiOutlined, access: 'admin' },
      { href: '/admin/rss-download', label: 'RSS 下载', icon: DownloadOutlined, access: 'admin' },
      { href: '/admin/media-recognition', label: '媒体识别', icon: VideoCameraOutlined, access: 'admin' },
    ],
  },
  {
    label: '系统管理',
    items: [
      { href: '/admin/system-config', label: '系统配置', icon: SettingOutlined, access: 'admin' },
      { href: '/admin/users', label: '用户管理', icon: TeamOutlined, access: 'admin' },
    ],
  },
] as const;

/** 在桌面侧栏和手机抽屉显示相同的角色菜单。 */
function WorkspaceMenu({ role, onNavigate }: { role: SignedInUser['role']; onNavigate?: () => void }) {
  const pathname = usePathname();
  return (
    <nav className={styles.menu} aria-label="主菜单">
      {menuGroups.map(group => {
        const visibleItems = group.items.filter(item => item.access === 'all' || role === 'admin');
        if (!visibleItems.length) return null;
        return (
          <div key={group.label} className={styles.menuGroup}>
            {role === 'admin' && <p className={styles.menuGroupLabel}>{group.label}</p>}
            {visibleItems.map(({ href, label, icon: Icon }) => {
              const current = pathname === href || (href !== '/' && pathname.startsWith(`${href}/`));
              return (
                <Link key={href} href={href} aria-current={current ? 'page' : undefined} onNavigate={onNavigate}>
                  <Icon aria-hidden="true" /><span>{label}</span>
                </Link>
              );
            })}
          </div>
        );
      })}
    </nav>
  );
}

/** 恢复会话后提供响应式菜单、账号区和页面内容。 */
export function WorkspaceShell({ children }: { children: ReactNode }) {
  const router = useRouter();
  const { status, retry } = useSetupStatus();
  const [user, setUser] = useState<SignedInUser>();
  const [error, setError] = useState('');
  const [signingOut, setSigningOut] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);

  useEffect(() => {
    const desktop = window.matchMedia('(min-width: 768px)');
    /** 切到桌面布局时，关闭手机抽屉。 */
    function closeOnDesktop(event: MediaQueryListEvent) {
      if (event.matches) setMenuOpen(false);
    }
    desktop.addEventListener('change', closeOnDesktop);
    return () => desktop.removeEventListener('change', closeOnDesktop);
  }, []);

  useEffect(() => {
    if (status === 'pending') {
      router.replace('/setup');
      return;
    }
    if (status !== 'complete') return;

    const controller = new AbortController();

    /** 根据后端会话恢复当前用户。跳转由统一请求层处理。 */
    async function loadUser() {
      try {
        const result = await requestApi<SignedInUser>('/api/auth/me', { cache: 'no-store', signal: controller.signal });
        if (!result || controller.signal.aborted) return;
        if (result.code === ApiCode.Success && result.data) {
          setUser(result.data);
        } else {
          setError(result.code === ApiCode.Success ? '登录状态响应缺少账号信息' : result.message);
        }
      } catch {
        if (!controller.signal.aborted) setError('暂时无法读取登录状态，请刷新重试');
      }
    }

    void loadUser();
    return () => controller.abort();
  }, [router, status]);

  /** 注销浏览器当前会话并返回登录页。 */
  async function signOut() {
    setError('');
    setSigningOut(true);
    try {
      const result = await requestApi('/api/auth/logout', {
        method: 'POST',
        headers: { 'X-Media-Workflow-Request': '1' },
      });
      if (!result) return;
      if (result.code === ApiCode.Success) {
        router.replace('/login');
      } else {
        setError(result.message);
      }
    } catch {
      setError('退出失败，请稍后重试');
    } finally {
      setSigningOut(false);
    }
  }

  if (!user) {
    return (
      <>
        <SiteHeader />
        <main className="workspace">
          {status === 'unavailable' && (
            <Alert type="error" title="无法读取初始化状态" action={<Button onClick={retry}>重试</Button>} />
          )}
          {error && <Alert type="error" title={error} />}
          {!error && status !== 'unavailable' && <Spin aria-label="正在检查登录状态" />}
        </main>
      </>
    );
  }

  const account = (
    <div className={styles.account}>
      <div className={styles.accountBadge}>
        <UserOutlined aria-hidden="true" />
        <span className={styles.accountName}>{user.username}</span>
        <Tag color={user.role === 'admin' ? 'blue' : 'default'} bordered={false} className={styles.roleTag}>
          {user.role === 'admin' ? '管理员' : '普通用户'}
        </Tag>
      </div>
      <Button
        icon={<LogoutOutlined aria-hidden="true" />}
        onClick={signOut}
        loading={signingOut}
        size="small"
      >
        退出登录
      </Button>
    </div>
  );

  return (
    <div className={styles.shell}>
      <SiteHeader
        menu={
          <Button
            className={styles.menuTrigger}
            icon={<MenuOutlined aria-hidden="true" />}
            aria-label="打开菜单"
            aria-expanded={menuOpen}
            aria-haspopup="dialog"
            onClick={() => setMenuOpen(true)}
          />
        }
        actions={<div className={styles.desktopAccount}>{account}</div>}
      />
      <div className={styles.body}>
        <aside className={styles.sidebar}><WorkspaceMenu role={user.role} /></aside>
        <div className={styles.content}>
          {error && <Alert className={styles.notice} type="error" title={error} />}
          {children}
        </div>
      </div>
      <Drawer
        title="主菜单"
        placement="left"
        size={280}
        open={menuOpen}
        onClose={() => setMenuOpen(false)}
        focusable={{ focusTriggerAfterClose: true, trap: true }}
        footer={<div className={styles.mobileAccount}>{account}</div>}
      >
        <WorkspaceMenu role={user.role} onNavigate={() => setMenuOpen(false)} />
        {error && <Alert className={styles.mobileNotice} type="error" title={error} />}
      </Drawer>
    </div>
  );
}
