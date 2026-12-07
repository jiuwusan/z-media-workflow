import { redirect } from 'next/navigation';
import { AuthLayout } from '../auth-layout';
import { SetupForm } from './setup-form';
import { getSetupStatus } from './status';
import { SetupUnavailable } from './unavailable';

export const metadata = { title: '创建管理员 · 媒体工作流' };

export const dynamic = 'force-dynamic';

export default async function SetupPage() {
  const initialized = await getSetupStatus();
  if (initialized === true) {
    redirect('/');
  }

  return (
    <AuthLayout title="创建管理员" description="首次运行，请设置管理媒体工作流的账号。">
      {initialized === null ? <SetupUnavailable href="/setup" /> : <SetupForm />}
    </AuthLayout>
  );
}
