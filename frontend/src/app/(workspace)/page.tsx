import { ServiceStatusPanel } from './service-status-panel';

/** 展示首页与当前依赖服务状态。 */
export default function Home() {
  return (
    <main className="workspace">
      <ServiceStatusPanel />
    </main>
  );
}
