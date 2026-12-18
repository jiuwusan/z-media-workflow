'use client';

import { DatabaseOutlined, ReloadOutlined, ThunderboltOutlined } from '@ant-design/icons';
import { Alert, Badge, Button, Spin } from 'antd';
import { useEffect, useState } from 'react';
import { ApiCode, requestApi } from '../api-response';
import styles from './service-status.module.css';

type DependencyState = 'up' | 'down';
type ReadinessReport = {
  status: 'ok' | 'unavailable';
  dependencies: { mariadb: DependencyState; redis: DependencyState };
};

const services = [
  { key: 'mariadb', name: 'MariaDB', role: '主数据库 · 账号与配置存储', icon: DatabaseOutlined },
  { key: 'redis', name: 'Redis', role: '缓存与会话 · 登录态与队列', icon: ThunderboltOutlined },
] as const;

/** 校验服务状态响应，确保两项依赖均有明确结果。 */
function hasReadinessReport(data?: ReadinessReport): data is ReadinessReport {
  return (data?.status === 'ok' || data?.status === 'unavailable')
    && (data.dependencies?.mariadb === 'up' || data.dependencies?.mariadb === 'down')
    && (data.dependencies?.redis === 'up' || data.dependencies?.redis === 'down');
}

/** 在首页展示 MariaDB 和 Redis 的就绪状态。 */
export function ServiceStatusPanel() {
  const [report, setReport] = useState<ReadinessReport>();
  const [error, setError] = useState('');
  const [checking, setChecking] = useState(true);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    const controller = new AbortController();

    /** 读取就绪检查，同时保留业务码 1503 返回的依赖详情。 */
    async function checkReadiness() {
      try {
        const result = await requestApi<ReadinessReport>('/api/health/ready', { cache: 'no-store', signal: controller.signal });
        if (!result || controller.signal.aborted) return;
        if ((result.code === ApiCode.Success || result.code === ApiCode.Unavailable) && hasReadinessReport(result.data)) {
          setReport(result.data);
          setError(result.code === ApiCode.Unavailable ? result.message : '');
        } else {
          setReport(undefined);
          setError(result.code === ApiCode.Success ? '响应缺少服务状态' : result.message);
        }
      } catch {
        if (!controller.signal.aborted) {
          setReport(undefined);
          setError('无法读取服务状态，请重试');
        }
      } finally {
        if (!controller.signal.aborted) setChecking(false);
      }
    }

    void checkReadiness();
    return () => controller.abort();
  }, [attempt]);

  /** 保留已有结果并发起一次新的就绪检查。 */
  function refresh() {
    setChecking(true);
    setAttempt(current => current + 1);
  }

  return (
    <section aria-labelledby="service-status-heading">
      <div className={styles.heading}>
        <div>
          <h1 id="service-status-heading">服务状态</h1>
          <p className="page-description">实时检查核心基础依赖的连通性与就绪状态</p>
        </div>
        <Button icon={<ReloadOutlined aria-hidden="true" />} onClick={refresh} loading={checking}>
          重新检查
        </Button>
      </div>
      <div className={styles.results} aria-live="polite" aria-busy={checking}>
        {error && <Alert showIcon type={report ? 'warning' : 'error'} title={error} />}
        {!report && checking && <Spin aria-label="正在检查服务状态" />}
        {report && (
          <div className={styles.grid}>
            {services.map(({ key, name, role, icon: Icon }) => {
              const up = report.dependencies[key] === 'up';
              return (
                <article key={key} className={`surface ${styles.card}`}>
                  <div className={styles.cardTop}>
                    <div className={styles.identity}>
                      <span className={styles.serviceIcon} data-state={up ? 'up' : 'down'}>
                        <Icon aria-hidden="true" />
                      </span>
                      <div>
                        <h2>{name}</h2>
                        <p className={styles.role}>{role}</p>
                      </div>
                    </div>
                    <span className={styles.status} data-state={up ? 'up' : 'down'}>
                      <Badge status={up ? 'success' : 'error'} text={up ? '就绪' : '不可用'} />
                    </span>
                  </div>
                </article>
              );
            })}
          </div>
        )}
      </div>
    </section>
  );
}
