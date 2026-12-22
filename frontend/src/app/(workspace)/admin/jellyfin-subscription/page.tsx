'use client';

import { Alert, Button, Tabs, Tag } from 'antd';
import Link from 'next/link';
import { useCallback, useEffect, useState } from 'react';
import { failureText, subscriptionRequest } from './jellyfin-subscription-api';
import type {
  JellyfinSubscriptionSettingsSummary,
  ManagedUsersResponse,
} from './jellyfin-subscription-api';
import styles from './jellyfin-subscription.module.css';
import { SettingsTab } from './settings-tab';
import { SubscriptionsTab } from './subscriptions-tab';
import { UsersTab } from './users-tab';

type TabKey = 'subscriptions' | 'users' | 'settings';

/** Jellyfin 订阅管理主页：整合订阅列表、托管用户与媒体库、全局连接与代理三页签。 */
export default function JellyfinSubscriptionPage() {
  const [activeTab, setActiveTab] = useState<TabKey>('subscriptions');
  const [settings, setSettings] = useState<JellyfinSubscriptionSettingsSummary | null>(null);
  const [settingsLoading, setSettingsLoading] = useState(true);
  const [usersData, setUsersData] = useState<ManagedUsersResponse>({
    jellyfinAvailable: false,
    libraries: [],
    items: [],
  });
  const [usersLoading, setUsersLoading] = useState(true);
  const [topError, setTopError] = useState('');
  const [subRefreshToken, setSubRefreshToken] = useState(0);

  /** 加载全局连接与代理配置摘要。 */
  const loadSettings = useCallback(async () => {
    setSettingsLoading(true);
    try {
      const data = await subscriptionRequest<JellyfinSubscriptionSettingsSummary>('settings');
      if (data) setSettings(data);
    } catch (err) {
      setTopError(failureText(err));
    } finally {
      setSettingsLoading(false);
    }
  }, []);

  /** 加载本地托管用户及实时 Jellyfin 媒体库对齐数据。 */
  const loadUsers = useCallback(async () => {
    setUsersLoading(true);
    try {
      const data = await subscriptionRequest<ManagedUsersResponse>('users');
      if (data) setUsersData(data);
    } catch (err) {
      setTopError(failureText(err));
    } finally {
      setUsersLoading(false);
    }
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    async function initialize() {
      try {
        const [settingsRes, usersRes] = await Promise.all([
          subscriptionRequest<JellyfinSubscriptionSettingsSummary>('settings', { signal: controller.signal }),
          subscriptionRequest<ManagedUsersResponse>('users', { signal: controller.signal }),
        ]);
        if (controller.signal.aborted) return;
        if (settingsRes) setSettings(settingsRes);
        if (usersRes) setUsersData(usersRes);
      } catch (err) {
        if (!controller.signal.aborted) setTopError(failureText(err));
      } finally {
        if (!controller.signal.aborted) {
          setSettingsLoading(false);
          setUsersLoading(false);
        }
      }
    }
    void initialize();
    return () => controller.abort();
  }, []);

  /** 变更影响跨页签数据时同步刷新统计与订阅列表。 */
  const handleUsersOrSettingsChanged = useCallback(async () => {
    await Promise.all([loadSettings(), loadUsers()]);
    setSubRefreshToken(count => count + 1);
  }, [loadSettings, loadUsers]);

  return (
    <main className={`workspace ${styles.page}`}>
      <div className={styles.heading}>
        <h1>Jellyfin 订阅</h1>
        <div className={styles.headingTags}>
          {settings && (
            <>
              <Tag color={settings.jellyfinConfigured ? 'success' : 'warning'} variant="filled">
                {settings.jellyfinConfigured ? 'Jellyfin 已配置' : 'Jellyfin 未配置'}
              </Tag>
              <Tag color={settings.proxy ? 'cyan' : 'default'} variant="filled">
                {settings.proxy ? `全局代理：${settings.proxy.host}:${settings.proxy.port}` : '未配置全局代理'}
              </Tag>
            </>
          )}
        </div>
      </div>

      {settings && !settings.jellyfinConfigured && (
        <Alert
          type="warning"
          showIcon
          title="请先在系统配置中配置 Jellyfin 服务地址与 API Key"
          description="未配置全局 Jellyfin 时无法新建或纳管用户；已有订阅的已发布快照仍可继续向客户端提供只读拉取。"
          action={
            <Link href="/admin/system-config">
              <Button size="small">前往系统配置</Button>
            </Link>
          }
        />
      )}

      {topError && <Alert type="error" showIcon title={topError} />}

      <Tabs
        className={styles.tabs}
        activeKey={activeTab}
        onChange={key => setActiveTab(key as TabKey)}
        items={[
          {
            key: 'subscriptions',
            label: '订阅列表',
            children: (
              <SubscriptionsTab
                settings={settings}
                managedUsers={usersData.items}
                onGoToUsersTab={() => setActiveTab('users')}
                onDataMutated={async () => {
                  await Promise.all([loadSettings(), loadUsers()]);
                }}
                refreshToken={subRefreshToken}
              />
            ),
          },
          {
            key: 'users',
            label: '用户与媒体库',
            children: (
              <UsersTab
                jellyfinAvailable={usersData.jellyfinAvailable}
                libraries={usersData.libraries}
                users={usersData.items}
                loading={usersLoading}
                onRefresh={loadUsers}
                onUsersChanged={handleUsersOrSettingsChanged}
              />
            ),
          },
          {
            key: 'settings',
            label: '连接与代理',
            children: (
              <SettingsTab
                settings={settings}
                loading={settingsLoading}
                onRefresh={loadSettings}
                onSettingsSaved={next => {
                  setSettings(next);
                  setSubRefreshToken(count => count + 1);
                }}
              />
            ),
          },
        ]}
      />
    </main>
  );
}
