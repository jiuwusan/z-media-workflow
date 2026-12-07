import { Button } from 'antd';
import { redirect } from 'next/navigation';
import { AdminLayout } from './admin-layout';
import { getSetupStatus } from './setup/status';
import { SetupUnavailable } from './setup/unavailable';

export const dynamic = 'force-dynamic';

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
        <section className="connection" aria-labelledby="connection-heading">
          <div>
            <h2 id="connection-heading">后端连接</h2>
            <p>检查 API、MySQL 和 Redis 是否可用。</p>
          </div>
          <Button href="/api/health">查看健康检查</Button>
        </section>
      )}
    </AdminLayout>
  );
}
