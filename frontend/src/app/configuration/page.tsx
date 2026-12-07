import { cookies } from 'next/headers';
import { redirect } from 'next/navigation';
import { Alert, Button } from 'antd';
import { AdminLayout } from '../admin-layout';
import { ConfigurationForm, type Configuration } from './configuration-form';

export const metadata = { title: '配置 · 媒体工作流' };

async function getConfiguration(token: string): Promise<Configuration | 'unauthenticated' | null> {
  const backendUrl = process.env.BACKEND_URL ?? 'http://127.0.0.1:3000';
  try {
    const response = await fetch(`${backendUrl.replace(/\/$/, '')}/configuration`, {
      cache: 'no-store',
      signal: AbortSignal.timeout(3000),
      headers: { Cookie: `zmw_session=${token}` },
    });
    if (response.status === 401) {
      return 'unauthenticated';
    }
    return response.ok ? await response.json() as Configuration : null;
  } catch {
    return null;
  }
}

export default async function ConfigurationPage() {
  const token = (await cookies()).get('zmw_session')?.value;
  if (!token || !/^[0-9a-f]{64}$/.test(token)) {
    redirect('/login');
  }

  const configuration = await getConfiguration(token);
  if (configuration === 'unauthenticated') {
    redirect('/login');
  }

  return (
    <AdminLayout active="/configuration" title="服务配置" description="管理外部服务的连接地址和 API Key。">
      {configuration ? (
        <ConfigurationForm initial={configuration} />
      ) : (
        <section className="setup-panel" aria-label="配置加载失败">
          <Alert className="setup-error" title="暂时无法读取配置。" type="error" showIcon role="alert" />
          <Button href="/configuration">重试</Button>
        </section>
      )}
    </AdminLayout>
  );
}
