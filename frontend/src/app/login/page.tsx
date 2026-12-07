import { redirect } from 'next/navigation';
import { AuthLayout } from '../auth-layout';
import { getSetupStatus } from '../setup/status';
import { SetupUnavailable } from '../setup/unavailable';
import { LoginForm } from './login-form';

export const metadata = { title: '管理员登录 · 媒体工作流' };
export const dynamic = 'force-dynamic';

export default async function LoginPage() {
  const initialized = await getSetupStatus();
  if (initialized === false) {
    redirect('/setup');
  }

  return (
    <AuthLayout title="管理员登录" description="登录后即可管理 RSS 订阅和服务配置。">
      {initialized === null ? <SetupUnavailable href="/login" /> : <LoginForm />}
    </AuthLayout>
  );
}
