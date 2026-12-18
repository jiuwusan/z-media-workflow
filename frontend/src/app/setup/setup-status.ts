'use client';

import { useEffect, useState } from 'react';
import { ApiCode, requestApi } from '../api-response';

type SetupStatus = 'loading' | 'pending' | 'complete' | 'unavailable';

/** 为首页和初始化页提供共享的初始化状态查询和重试入口。 */
export function useSetupStatus() {
  const [status, setStatus] = useState<SetupStatus>('loading');
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    const controller = new AbortController();

    /** 读取最新初始化状态，页面卸载后停止处理响应。 */
    async function checkStatus() {
      try {
        const result = await requestApi<{ initialized: boolean }>('/api/setup/status', {
          cache: 'no-store',
          signal: controller.signal,
        });
        if (!result) return;
        if (result.code !== ApiCode.Success || typeof result.data?.initialized !== 'boolean') {
          throw new Error('Could not read setup status');
        }
        if (!controller.signal.aborted) setStatus(result.data.initialized ? 'complete' : 'pending');
      } catch {
        if (!controller.signal.aborted) setStatus('unavailable');
      }
    }

    void checkStatus();
    return () => controller.abort();
  }, [attempt]);

  /** 重新进入加载状态并发起一次新请求。 */
  function retry() {
    setStatus('loading');
    setAttempt(count => count + 1);
  }

  return { status, retry };
}
