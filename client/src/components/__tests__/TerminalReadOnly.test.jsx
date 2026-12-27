import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, act } from '@testing-library/react';
import React from 'react';

/**
 * A read-only terminal observes an eval run's session: no keystroke, paste or
 * drop reaches the PTY, while output still renders.
 */

const mocks = vi.hoisted(() => ({
  ws: null,
  term: null,
  termOptions: null,
  toast: vi.fn(),
}));

global.ResizeObserver = class { observe() {} disconnect() {} };

vi.mock('@xterm/xterm', () => {
  class MockTerminal {
    constructor(options) {
      this.options = options ?? {};
      mocks.termOptions = this.options;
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
      this.buffer = { active: { cursorY: 0, baseY: 0, length: 30 } };
      this.rows = 30;
      this.cols = 120;
      mocks.term = this;
    }
  }
  return { Terminal: MockTerminal };
});

vi.mock('@xterm/addon-fit', () => {
  class MockFitAddon { fit() {} proposeDimensions() { return { cols: 80, rows: 24 }; } }
  return { FitAddon: MockFitAddon };
});

vi.mock('@xterm/addon-web-links', () => {
  class MockWebLinksAddon {}
  return { WebLinksAddon: MockWebLinksAddon };
});

vi.mock('../../utils/terminalResume', () => ({
  shouldResumeFromSessionHandshake: () => false,
  shouldSyncVisibleTerminal: () => true,
}));

vi.mock('../../utils/terminalWsUrl', () => ({
  buildTerminalWebSocketUrl: () => 'ws://localhost/ws/terminal',
}));

vi.mock('../../utils/terminalVisibility', () => ({
  shouldSyncVisibleTerminal: () => true,
  shouldWriteTerminalViewport: () => true,
}));

vi.mock('../../utils/terminalAutoScroll', () => ({
  getTmuxHistoryScrollLines: () => 5,
  isTerminalViewportAtBottom: () => true,
  shouldBlockXtermWheelViewportFallback: () => false,
  shouldPauseAutoScrollOnWheel: () => false,
  shouldRouteWheelToTmuxHistory: () => false,
}));

vi.mock('../ToastContext', () => ({
  useToast: () => ({ showToast: mocks.toast }),
}));

import Terminal from '../Terminal';

function sessionMessage(ws, message) {
  ws.onmessage?.({ data: JSON.stringify({ attachmentId: 'a', controllerId: 'a', controlRevision: 1, cols: 120, rows: 30, ...message }) });
  ws.onmessage?.({ data: JSON.stringify({ type: 'attachment_ready' }) });
}

describe('Terminal readOnly', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    mocks.toast.mockClear();
    mocks.ws = null;
    mocks.term = null;
    mocks.termOptions = null;
    class WsMock {
      constructor() {
        this.readyState = 0;
        this.send = vi.fn();
        this.close = vi.fn();
        this.onopen = null;
        this.onmessage = null;
        this.onerror = null;
        this.onclose = null;
        mocks.ws = this;
      }
    }
    WsMock.CONNECTING = 0;
    WsMock.OPEN = 1;
    WsMock.CLOSING = 2;
    WsMock.CLOSED = 3;
    global.WebSocket = WsMock;
    Object.defineProperty(document, 'visibilityState', { get: () => 'visible', configurable: true });
    vi.spyOn(document, 'addEventListener').mockImplementation(() => {});
    vi.spyOn(document, 'removeEventListener').mockImplementation(() => {});
    vi.spyOn(window, 'addEventListener').mockImplementation(() => {});
    vi.spyOn(window, 'removeEventListener').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('builds xterm with stdin disabled and never sends input', () => {
    render(<Terminal sessionId="eval-1" cwd="/tmp" isVisible readOnly />);
    vi.advanceTimersByTime(16);

    expect(mocks.termOptions.disableStdin).toBe(true);

    mocks.ws.readyState = 1;
    mocks.ws.onopen?.();
    sessionMessage(mocks.ws, { type: 'session', sessionId: 'eval-1', existing: true });
    mocks.ws.send.mockClear();

    const onDataCb = mocks.term.onData.mock.calls[0]?.[0];
    onDataCb?.('typed by the owner');

    const inputSends = mocks.ws.send.mock.calls.filter(([payload]) => {
      try {
        return JSON.parse(payload).type === 'input';
      } catch {
        return false;
      }
    });
    expect(inputSends).toHaveLength(0);
  });

  it('still renders output while read-only', () => {
    render(<Terminal sessionId="eval-1" cwd="/tmp" isVisible readOnly />);
    vi.advanceTimersByTime(16);
    mocks.ws.readyState = 1;
    mocks.ws.onopen?.();
    sessionMessage(mocks.ws, { type: 'session', sessionId: 'eval-1', existing: true });
    mocks.ws.onmessage?.({ data: JSON.stringify({ type: 'output', data: 'agent did the thing', seq: 1 }) });
    expect(mocks.term.write).toHaveBeenCalled();
  });

  it('shows no suggestion bar and pastes nothing, whatever the backend sends', () => {
    vi.spyOn(document, 'hasFocus').mockReturnValue(true);
    const { queryByRole } = render(<Terminal sessionId="eval-1" cwd="/tmp" isVisible readOnly />);
    act(() => vi.advanceTimersByTime(16));
    mocks.term.paste = vi.fn();
    mocks.ws.readyState = 1;
    act(() => {
      mocks.ws.onopen?.();
      sessionMessage(mocks.ws, { type: 'session', sessionId: 'eval-1', existing: false, suggestions: true });
      mocks.ws.onmessage({ data: JSON.stringify({ type: 'suggestion_state', state: 'visible', id: 'advice-1', text: 'Run the tests.' }) });
      mocks.ws.onmessage({ data: JSON.stringify({ type: 'suggestion_insert', id: 'advice-1', inputGeneration: 0 }) });
    });
    expect(queryByRole('status', { name: 'Suggested next prompt' })).toBeNull();
    expect(mocks.term.paste).not.toHaveBeenCalled();
    expect(mocks.ws.close).not.toHaveBeenCalled();
  });
});
