import { Alert, Button } from 'antd';
import { cookies } from 'next/headers';
import { redirect } from 'next/navigation';
import type { ComponentProps, ReactNode } from 'react';
import { AdminLayout } from '../admin-layout';

type WorkflowPageProps = Pick<ComponentProps<typeof AdminLayout>, 'active' | 'title' | 'description'> & {
  children: ReactNode;
};

export async function WorkflowPage({ active, title, description, children }: WorkflowPageProps) {
  const token = (await cookies()).get('zmw_session')?.value;
  if (!token || !/^[0-9a-f]{64}$/.test(token)) redirect('/login');

  const backend = (process.env.BACKEND_URL ?? 'http://127.0.0.1:3000').replace(/\/$/, '');
  const session = await fetch(`${backend}/auth/session`, {
    cache: 'no-store', signal: AbortSignal.timeout(3000), headers: { Cookie: `zmw_session=${token}` },
  }).catch(() => null);
  if (session?.status === 401) redirect('/login');

  return (
    <AdminLayout active={active} title={title} description={description}>
      {session?.ok ? children : (
        <section className="setup-panel" aria-label="会话验证失败">
          <Alert className="setup-error" title="暂时无法验证登录状态。" type="error" showIcon />
          <Button href={active}>重试</Button>
        </section>
      )}
    </AdminLayout>
  );
}
