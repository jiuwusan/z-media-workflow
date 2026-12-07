import { Button } from 'antd';

export default function HomePage() {
  return (
    <main className="home">
      <h1>媒体工作流</h1>
      <section className="connection" aria-labelledby="connection-heading">
        <div>
          <h2 id="connection-heading">后端连接</h2>
          <p>检查 API、MySQL 和 Redis 是否可用。</p>
        </div>
        <Button href="/api/health" type="primary">查看健康检查</Button>
      </section>
    </main>
  );
}
