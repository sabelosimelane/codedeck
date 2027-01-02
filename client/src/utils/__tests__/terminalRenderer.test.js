import { afterEach, describe, expect, it, vi } from 'vitest';
import { attachTerminalRenderer } from '../terminalRenderer.js';

describe('attachTerminalRenderer', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('loads the WebGL renderer onto the terminal', () => {
    const term = { loadAddon: vi.fn() };
    const addon = { onContextLoss: vi.fn(), dispose: vi.fn() };

    const result = attachTerminalRenderer(term, { createAddon: () => addon });

    expect(term.loadAddon).toHaveBeenCalledWith(addon);
    expect(result).toBe(addon);
  });

  it('disposes the WebGL renderer when the GPU context is lost', () => {
    const term = { loadAddon: vi.fn() };
    let onContextLoss;
    const addon = {
      onContextLoss: vi.fn((handler) => { onContextLoss = handler; }),
      dispose: vi.fn(),
    };

    attachTerminalRenderer(term, { createAddon: () => addon });
    onContextLoss();

    expect(addon.dispose).toHaveBeenCalledTimes(1);
  });

  it('keeps the DOM renderer when WebGL cannot be created', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const term = { loadAddon: vi.fn() };

    const result = attachTerminalRenderer(term, {
      createAddon: () => { throw new Error('WebGL unavailable'); },
    });

    expect(result).toBeNull();
    expect(term.loadAddon).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledWith('[terminal] webgl renderer unavailable error=WebGL unavailable');
  });

  it('keeps the DOM renderer when loading the WebGL addon fails', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const term = {
      loadAddon: vi.fn(() => { throw new Error('allowTransparency is enabled'); }),
    };
    const addon = { onContextLoss: vi.fn(), dispose: vi.fn() };

    const result = attachTerminalRenderer(term, { createAddon: () => addon });

    expect(result).toBeNull();
    expect(warn).toHaveBeenCalledWith('[terminal] webgl renderer unavailable error=allowTransparency is enabled');
  });

  it('rejects a missing terminal', () => {
    expect(() => attachTerminalRenderer(null)).toThrow('attachTerminalRenderer requires a terminal with loadAddon');
  });

  it('rejects a terminal without loadAddon', () => {
    expect(() => attachTerminalRenderer({})).toThrow('attachTerminalRenderer requires a terminal with loadAddon');
  });
});
