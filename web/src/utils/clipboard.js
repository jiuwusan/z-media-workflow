export async function copyText(value) {
  if (typeof value !== 'string') {
    if (navigator.clipboard?.write && typeof ClipboardItem === 'function') {
      // Register the write during the click, even if fetching the text takes longer.
      const data = Promise.resolve(value).then(text => new Blob([text], { type: 'text/plain' }));
      data.catch(() => {});
      try { await navigator.clipboard.write([new ClipboardItem({ 'text/plain': data })]); return; } catch {}
    }
    value = await value;
  }
  if (navigator.clipboard?.writeText) {
    try { await navigator.clipboard.writeText(value); return; } catch {}
  }
  const input = document.createElement('textarea');
  input.value = value; input.readOnly = true;
  input.style.cssText = 'position:fixed;left:-9999px;top:0';
  const focused = document.activeElement;
  document.body.append(input);
  try { input.select(); if (!document.execCommand('copy')) throw new Error('复制失败'); }
  finally { input.remove(); focused?.focus?.(); }
}
