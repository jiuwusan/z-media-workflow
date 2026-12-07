'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { workflowRequest } from './data';

type ReadState<T> = { path: string; value?: T; error?: string; revision: number };

export function useWorkflowRead<T>(path: string | undefined, fallback: string, interval = 0) {
  const [state, setState] = useState<ReadState<T>>();
  const [revision, setRevision] = useState(0);
  const reload = useCallback(() => setRevision((value) => value + 1), []);

  useEffect(() => {
    if (!path) return;
    const request = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    async function read(url: string) {
      try {
        const value = await workflowRequest<T>(url, fallback, { signal: request.signal });
        if (!request.signal.aborted) setState({ path: url, value, revision });
      } catch (error) {
        if (!request.signal.aborted) {
          setState((previous) => ({
            path: url, value: previous?.path === url ? previous.value : undefined,
            error: error instanceof Error ? error.message : fallback, revision,
          }));
        }
      }
      if (!request.signal.aborted && interval) timer = setTimeout(() => { void read(url); }, interval);
    }
    void read(path);
    return () => {
      request.abort();
      clearTimeout(timer);
    };
  }, [path, fallback, interval, revision]);

  const current = state?.path === path ? state : undefined;
  return { data: current?.value, error: current?.error, loading: Boolean(path && current?.revision !== revision), reload };
}

export function useWorkflowAction() {
  const running = useRef(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  async function run(action: () => Promise<void>, fallback: string) {
    if (running.current) return;
    running.current = true;
    setBusy(true);
    setError(undefined);
    try {
      await action();
    } catch (error) {
      setError(error instanceof Error ? error.message : fallback);
    } finally {
      running.current = false;
      setBusy(false);
    }
  }
  return { busy, error, run };
}
