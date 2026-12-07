export async function getSetupStatus(): Promise<boolean | null> {
  const backendUrl = process.env.BACKEND_URL ?? 'http://127.0.0.1:3000';
  try {
    const response = await fetch(`${backendUrl.replace(/\/$/, '')}/setup/status`, {
      cache: 'no-store',
      signal: AbortSignal.timeout(3000),
    });
    if (!response.ok) {
      return null;
    }

    const result: unknown = await response.json();
    if (typeof result === 'object' && result !== null && 'initialized' in result &&
        typeof result.initialized === 'boolean') {
      return result.initialized;
    }
  } catch {
    return null;
  }
  return null;
}
