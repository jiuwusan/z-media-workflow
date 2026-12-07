import { redirect } from 'next/navigation';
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
    <main className="home setup-home">
      <h1>创建管理员</h1>
      {initialized === null ? <SetupUnavailable href="/setup" /> : <SetupForm />}
    </main>
  );
}
