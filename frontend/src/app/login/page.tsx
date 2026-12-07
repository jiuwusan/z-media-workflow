import { redirect } from 'next/navigation';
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
    <main className="home setup-home">
      <h1>管理员登录</h1>
      {initialized === null ? <SetupUnavailable href="/login" /> : <LoginForm />}
    </main>
  );
}
