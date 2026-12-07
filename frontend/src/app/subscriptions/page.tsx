import { cookies } from 'next/headers';
import { redirect } from 'next/navigation';
import { AdminLayout } from '../admin-layout';
import { INITIAL_LOAD_ERROR, responseErrorMessage, type SubscriptionFeed } from './subscription-data';
import { SubscriptionManager } from './subscription-manager';

export const metadata = { title: '订阅管理 · 媒体工作流' };

async function getSubscriptions(token: string): Promise<
  { feeds: SubscriptionFeed[] } | { error: string } | 'unauthenticated'
> {
  const backendUrl = process.env.BACKEND_URL ?? 'http://127.0.0.1:3000';
  try {
    const response = await fetch(`${backendUrl.replace(/\/$/, '')}/subscriptions`, {
      cache: 'no-store',
      signal: AbortSignal.timeout(7000),
      headers: { Cookie: `zmw_session=${token}` },
    });
    if (response.status === 401) return 'unauthenticated';
    if (!response.ok) return { error: await responseErrorMessage(response, INITIAL_LOAD_ERROR) };
    return await response.json() as { feeds: SubscriptionFeed[] };
  } catch {
    return { error: INITIAL_LOAD_ERROR };
  }
}

export default async function SubscriptionsPage() {
  const token = (await cookies()).get('zmw_session')?.value;
  if (!token || !/^[0-9a-f]{64}$/.test(token)) {
    redirect('/login');
  }

  const subscriptions = await getSubscriptions(token);
  if (subscriptions === 'unauthenticated') redirect('/login');

  return (
    <AdminLayout active="/subscriptions" title="订阅管理" description="管理 qBittorrent RSS 订阅，查看各来源的最新文章。">
      <SubscriptionManager
        initialFeeds={'feeds' in subscriptions ? subscriptions.feeds : null}
        initialError={'error' in subscriptions ? subscriptions.error : undefined}
      />
    </AdminLayout>
  );
}
