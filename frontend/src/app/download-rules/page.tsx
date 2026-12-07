import { cookies } from 'next/headers';
import { redirect } from 'next/navigation';
import { AdminLayout } from '../admin-layout';
import { responseErrorMessage } from '../subscriptions/subscription-data';
import { configurationError, type RuleConfiguration } from './download-rules-data';
import { DownloadRules } from './download-rules';

export const metadata = { title: '下载规则 · 媒体工作流' };

async function getRules(token: string): Promise<RuleConfiguration | { error: string } | 'unauthenticated'> {
  const backendUrl = process.env.BACKEND_URL ?? 'http://127.0.0.1:3000';
  try {
    const response = await fetch(`${backendUrl.replace(/\/$/, '')}/download-rules`, {
      cache: 'no-store',
      signal: AbortSignal.timeout(7000),
      headers: { Cookie: `zmw_session=${token}` },
    });
    if (response.status === 401) return 'unauthenticated';
    if (!response.ok) return { error: await responseErrorMessage(response, configurationError) };
    return await response.json() as RuleConfiguration;
  } catch {
    return { error: configurationError };
  }
}

export default async function DownloadRulesPage() {
  const token = (await cookies()).get('zmw_session')?.value;
  if (!token || !/^[0-9a-f]{64}$/.test(token)) redirect('/login');

  const initial = await getRules(token);
  if (initial === 'unauthenticated') redirect('/login');

  return (
    <AdminLayout active="/download-rules" title="下载规则" description="管理电视剧 RSS 下载规则、定时扫描和下载任务。">
      <DownloadRules initial={'rules' in initial ? initial : null} initialError={'error' in initial ? initial.error : undefined} />
    </AdminLayout>
  );
}
