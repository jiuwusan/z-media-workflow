import { Button } from 'antd';

export function SetupUnavailable({ href }: { href: string }) {
  return (
    <section className="connection" aria-labelledby="unavailable-heading">
      <div>
        <h2 id="unavailable-heading">无法读取初始化状态</h2>
        <p>确认后端已启动并完成数据库迁移后重试。</p>
      </div>
      <Button href={href}>重试</Button>
    </section>
  );
}
