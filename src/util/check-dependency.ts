export async function checkDependency(
  probe: () => Promise<unknown>,
  timeoutMs: number,
): Promise<'up' | 'down'> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<'down'>((resolve) => {
    timer = setTimeout(() => resolve('down'), timeoutMs);
  });

  try {
    return await Promise.race([
      Promise.resolve().then(probe).then(() => 'up' as const, () => 'down' as const),
      timeout,
    ]);
  } finally {
    clearTimeout(timer);
  }
}
