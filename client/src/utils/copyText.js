export async function copyText(text, what, showToast) {
  if (typeof text !== 'string' || !text) throw new TypeError('text to copy must be a non-empty string');
  try {
    if (typeof navigator.clipboard?.writeText !== 'function') throw new Error('Clipboard API unavailable');
    await navigator.clipboard.writeText(text);
    showToast({ type: 'success', message: `${what} copied` });
  } catch (error) {
    console.warn('Clipboard write failed', error.name);
    showToast({ type: 'error', message: 'Failed to copy' });
  }
}
