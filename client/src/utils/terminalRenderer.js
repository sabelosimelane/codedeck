import { WebglAddon } from '@xterm/addon-webgl';

/**
 * Paint with WebGL when the browser can provide a GPU context.
 * The DOM renderer stays in place when WebGL is unavailable.
 */
export function attachTerminalRenderer(term, { createAddon = () => new WebglAddon() } = {}) {
  if (!term || typeof term.loadAddon !== 'function') {
    throw new Error('attachTerminalRenderer requires a terminal with loadAddon');
  }

  try {
    const addon = createAddon();
    addon.onContextLoss(() => {
      addon.dispose();
    });
    term.loadAddon(addon);
    return addon;
  } catch (err) {
    // A missing GPU context is expected on some browsers; the terminal still
    // paints with xterm's DOM renderer.
    console.warn(`[terminal] webgl renderer unavailable error=${err?.message || err}`);
    return null;
  }
}
