'use client';

import {
  ClockCircleOutlined,
  CloudDownloadOutlined,
  EditOutlined,
  KeyOutlined,
  PlayCircleOutlined,
  ReloadOutlined,
  ThunderboltOutlined,
} from '@ant-design/icons';
import { Alert, Badge, Button, Result, Spin } from 'antd';
import { useCallback, useEffect, useRef, useState } from 'react';
import { ApiCode, requestApi } from '../../../api-response';
import { withBasePath } from '../../../base-path';
import { EditConfig } from './edit-config';
import { NotificationConfig } from './notification-config';
import { serviceNames } from './system-config';
import type { CheckResult, ServiceConfig, ServiceName, StandardServiceName } from './system-config';
import styles from './system-config.module.css';

type Check = CheckResult | { state: 'checking' };

const statusLabels = {
  unconfigured: { status: 'default', text: '未配置' },
  checking: { status: 'processing', text: '检测中' },
  available: { status: 'success', text: '就绪' },
  unavailable: { status: 'error', text: '无法访问' },
} as const;

const serviceIcons = {
  jellyfin: PlayCircleOutlined,
  qbittorrent: CloudDownloadOutlined,
  deepseek: ThunderboltOutlined,
} as const;

/** 展示集成配置，独立维护基础服务的探测状态。 */
export default function SystemConfigPage() {
  const [configs, setConfigs] = useState<ServiceConfig[]>();
  const [loadError, setLoadError] = useState<{ code?: number; message: string }>();
  const [loadAttempt, setLoadAttempt] = useState(0);
  const [checks, setChecks] = useState<Partial<Record<StandardServiceName, Check>>>({});
  const [editing, setEditing] = useState<ServiceName>();
  const runningChecks = useRef(new Map<StandardServiceName, AbortController>());

  /** 请求最新探测结果，取消该基础服务尚未完成的旧探测。 */
  const refresh = useCallback(async (service: StandardServiceName) => {
    runningChecks.current.get(service)?.abort();
    const controller = new AbortController();
    runningChecks.current.set(service, controller);
    setChecks(current => ({ ...current, [service]: { state: 'checking' } }));
    try {
      const result = await requestApi<CheckResult>(`/api/system-config/${service}/status`, {
        cache: 'no-store',
        signal: controller.signal,
      });
      if (!result || controller.signal.aborted) return;
      const check: CheckResult = result.code === ApiCode.Success && result.data
        ? result.data
        : { state: 'unavailable', checkedAt: null, reason: result.code === ApiCode.Success ? '检测响应缺少服务状态' : result.message };
      setChecks(current => ({ ...current, [service]: check }));
    } catch {
      if (!controller.signal.aborted) {
        setChecks(current => ({
          ...current,
          [service]: { state: 'unavailable', checkedAt: null, reason: '暂时无法获取检测结果，请重试' },
        }));
      }
    } finally {
      if (runningChecks.current.get(service) === controller) runningChecks.current.delete(service);
    }
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    const activeChecks = runningChecks.current;

    /** 加载管理员配置并仅自动检测基础外部服务（Webhook 渠道不主动外发消息）。 */
    async function loadConfigs() {
      try {
        const result = await requestApi<ServiceConfig[]>('/api/system-config', { cache: 'no-store', signal: controller.signal });
        if (!result || controller.signal.aborted) return;
        if (result.code === ApiCode.Success && Array.isArray(result.data)) {
          setConfigs(result.data);
          for (const config of result.data) {
            if (config.service !== 'webhook' && config.baseUrl && config.hasApiKey) {
              void refresh(config.service);
            }
          }
        } else {
          setLoadError({ code: result.code, message: result.code === ApiCode.Success ? '响应缺少系统配置信息' : result.message });
        }
      } catch {
        if (!controller.signal.aborted) setLoadError({ message: '无法读取系统配置，请重试' });
      }
    }

    void loadConfigs();
    return () => {
      controller.abort();
      for (const check of activeChecks.values()) check.abort();
      activeChecks.clear();
    };
  }, [loadAttempt, refresh]);

  /** 清除页面加载错误并重新读取配置。 */
  function retry() {
    setLoadError(undefined);
    setLoadAttempt(current => current + 1);
  }

  /** 保存成功后更新对应卡片，基础服务重新检测。 */
  function saved(updated: ServiceConfig) {
    setConfigs(current => current?.map(config => config.service === updated.service ? updated : config));
    setEditing(undefined);
    if (updated.service === 'webhook') return;
    void refresh(updated.service);
  }

  if (loadError?.code === ApiCode.Forbidden) {
    return (
      <main className="workspace">
        <div className="surface">
          <Result status={403} title={loadError.message} extra={<Button href={withBasePath('/')}>返回首页</Button>} />
        </div>
      </main>
    );
  }

  const selected = configs?.find(config => config.service === editing);
  const selectedCheck = editing && editing !== 'webhook' ? checks[editing] : undefined;
  return (
    <main className="workspace">
      <h1 className={styles.heading}>系统配置</h1>
      {loadError ? (
        <Alert type="error" showIcon title={loadError.message} action={<Button onClick={retry}>重试</Button>} />
      ) : !configs ? (
        <Spin aria-label="正在读取系统配置" />
      ) : (
        <div className={styles.grid}>
          {configs.map(config => {
            if (config.service === 'webhook') return <NotificationConfig key="webhook" config={config} onSave={saved} />;
            const { service } = config;
            const ServiceIcon = serviceIcons[service];

            const standardService = config.service;
            const check = checks[standardService];
            const configured = Boolean(config.baseUrl && config.hasApiKey);
            const state = check?.state ?? (configured ? 'checking' : 'unconfigured');
            const label = statusLabels[state];
            const result = check?.state === 'checking' ? undefined : check;
            const missingModel = standardService === 'deepseek' && config.defaultModel && result?.models
              && !result.models.includes(config.defaultModel);
            return (
              <article key={standardService} className={`surface ${styles.card}`} data-service={standardService}>
                <header className={styles.cardHeader}>
                  <div className={styles.identity}>
                    <span className={styles.serviceIcon}><ServiceIcon aria-hidden="true" /></span>
                    <h2>{serviceNames[standardService]}</h2>
                  </div>
                  <span className={styles.status} data-state={state} aria-live="polite"><Badge {...label} /></span>
                </header>
                <dl className={styles.fields}>
                  <div className={styles.address}>
                    <dt>{standardService === 'deepseek' ? 'API 地址' : '服务地址'}</dt>
                    <dd><code>{config.baseUrl ?? '-'}</code></dd>
                  </div>
                  <div className={styles.field}>
                    <dt>API Key</dt>
                    <dd>
                      <span className={styles.credential} data-configured={config.hasApiKey}>
                        <KeyOutlined aria-hidden="true" />
                        {config.hasApiKey ? '已设置' : '未设置'}
                      </span>
                    </dd>
                  </div>
                  {standardService === 'deepseek' && (
                    <div className={styles.field}><dt>默认模型</dt><dd>{config.defaultModel ?? '-'}</dd></div>
                  )}
                </dl>
                {result?.reason && <p className={styles.failure}>{result.reason}</p>}
                {missingModel && <p className={styles.failure}>默认模型已不在列表中，请重新选择。</p>}
                <footer className={styles.cardFooter}>
                  {result?.checkedAt && (
                    <p className={styles.lastCheck}>
                      <ClockCircleOutlined aria-hidden="true" />
                      <span>最近检查 <time dateTime={result.checkedAt}>{new Date(result.checkedAt).toLocaleString('zh-CN', { hour12: false })}</time></span>
                    </p>
                  )}
                  <div className={styles.actions}>
                    <Button
                      icon={<EditOutlined aria-hidden="true" />}
                      type={configured ? 'default' : 'primary'}
                      onClick={() => setEditing(standardService)}
                      aria-label={`${configured ? '编辑' : '配置'} ${serviceNames[standardService]}`}
                    >
                      {configured ? '编辑' : '配置'}
                    </Button>
                    {configured && (
                      <Button
                        icon={<ReloadOutlined aria-hidden="true" />}
                        type="text"
                        onClick={() => void refresh(standardService)}
                        loading={check?.state === 'checking'}
                        aria-label={`重新检测 ${serviceNames[standardService]}`}
                      >
                        重新检测
                      </Button>
                    )}
                  </div>
                </footer>
              </article>
            );
          })}
        </div>
      )}
      {selected && selected.service !== 'webhook' && (
        <EditConfig
          key={selected.service}
          config={selected}
          check={selectedCheck?.state === 'checking' ? undefined : selectedCheck}
          onClose={() => setEditing(undefined)}
          onSave={saved}
        />
      )}
    </main>
  );
}
