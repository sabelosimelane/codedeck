import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render } from '@testing-library/react';
import React from 'react';

const mocks = vi.hoisted(() => ({
  term: null,
  termOptions: null,
  webglAddon: null,
}));

global.ResizeObserver = class { observe() {} disconnect() {} };

vi.mock('@xterm/xterm', () => {
  class MockTerminal {
    constructor(options) {
      mocks.termOptions = options;
      this.open = vi.fn();
      this.dispose = vi.fn();
      this.write = vi.fn((data, callback) => callback?.());
      this.focus = vi.fn();
      this.resize = vi.fn();
      this.scrollToBottom = vi.fn();
      this.refresh = vi.fn();
      this.clear = vi.fn();
      this.loadAddon = vi.fn();
      this.onData = vi.fn();
      this.onScroll = vi.fn();
      this.attachCustomKeyEventHandler = vi.fn();
      this.attachCustomWheelEventHandler = vi.fn();
      this.buffer = { active: { type: 'normal', viewportY: 24, baseY: 24, length: 60 } };
      this.rows = 30;
      this.cols = 120;
      mocks.term = this;
    }
  }
  return { Terminal: MockTerminal };
});

vi.mock('@xterm/addon-fit', () => ({
  FitAddon: class MockFitAddon { fit() {} },
}));

vi.mock('@xterm/addon-web-links', () => ({
  WebLinksAddon: class MockWebLinksAddon {},
}));

vi.mock('@xterm/addon-webgl', () => ({
  WebglAddon: class MockWebglAddon {
    constructor() {
      this.onContextLoss = vi.fn();
      this.dispose = vi.fn();
      mocks.webglAddon = this;
    }
  },
}));

vi.mock('../../utils/terminalResume', () => ({
  shouldResumeFromSessionHandshake: () => false,
}));

vi.mock('../../utils/terminalWsUrl', () => ({
  buildTerminalWebSocketUrl: () => 'ws://localhost/ws/terminal',
}));

vi.mock('../../utils/terminalVisibility', () => ({
  shouldSyncVisibleTerminal: () => true,
  shouldWriteTerminalViewport: () => true,
}));

vi.mock('../../theme', () => ({
  XTERM_THEMES: { dark: {}, light: {} },
  THEME_CHANGE_EVENT: 'codedeck-theme-change',
  getResolvedTheme: () => 'dark',
}));

vi.mock('../ToastContext', () => ({
  useToast: () => ({ showToast: vi.fn() }),
}));

import Terminal from '../Terminal';

function mountTerminal() {
  const result = render(
    <Terminal
      sessionId="s-renderer"
      cwd="/srv/app"
      isVisible={true}
      runtimeType="pty"
    />
  );
  vi.advanceTimersByTime(16);
  return result;
}

describe('Terminal renderer', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    mocks.term = null;
    mocks.termOptions = null;
    mocks.webglAddon = null;

    class WsMock {
      constructor() {
        this.readyState = 0;
        this.send = vi.fn();
        this.close = vi.fn();
        this.onopen = null;
        this.onmessage = null;
        this.onerror = null;
        this.onclose = null;
      }
    }
    vi.stubGlobal('WebSocket', WsMock);
  });

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('creates an opaque terminal so the WebGL renderer can paint', () => {
    mountTerminal();

    expect(mocks.termOptions).toEqual(expect.objectContaining({
      allowTransparency: false,
      minimumContrastRatio: 14,
    }));
  });

  it('loads the WebGL renderer after the terminal opens', () => {
    mountTerminal();

    expect(mocks.term.open).toHaveBeenCalled();
    expect(mocks.webglAddon).toBeTruthy();
    expect(mocks.term.loadAddon).toHaveBeenCalledWith(mocks.webglAddon);
    const webglCall = mocks.term.loadAddon.mock.calls.findIndex((call) => call[0] === mocks.webglAddon);
    expect(webglCall).toBeGreaterThanOrEqual(0);
    expect(mocks.term.open.mock.invocationCallOrder[0])
      .toBeLessThan(mocks.term.loadAddon.mock.invocationCallOrder[webglCall]);
  });
});
