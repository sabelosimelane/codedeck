import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, act, cleanup } from '@testing-library/react';
import React from 'react';

/**
 * Multi-pane focus behavior on browser-level visibility/focus recovery.
 *
 * Bug: when two panes share the active tab and the user navigates away from the
 * window/tab and comes back, the global `visibilitychange`/`focus`/`pageshow`
 * listeners registered by every Terminal instance each schedule a 50ms
 * `term.focus()` call. They fire in mount order, so the last-mounted pane wins
 * — overriding the focus the user intended to put on an earlier pane.
 *
 * The active pane (whichever the user clicked) must keep focus. Inactive panes
 * in the same tab must NOT be refocused by global window/tab events.
 */

const mocks = vi.hoisted(() => ({
  terms: [],
  wsInstances: [],
}));

global.ResizeObserver = class { observe() {} disconnect() {} };

vi.mock('@xterm/xterm', () => {
  class MockTerminal {
    constructor() {
      this.open = vi.fn();
      this.dispose = vi.fn();
      this.write = vi.fn((data, callback) => callback?.());
      this.focus = vi.fn();
      this.resize = vi.fn();
      this.scrollToBottom = vi.fn();
      this.refresh = vi.fn();
      this.clear = vi.fn();
      this.reset = vi.fn();
      this.loadAddon = vi.fn();
      this.onData = vi.fn();
      this.onScroll = vi.fn();
      this.attachCustomKeyEventHandler = vi.fn();
      this.attachCustomWheelEventHandler = vi.fn();
      this.buffer = { active: { type: 'normal', viewportY: 0, baseY: 0, length: 30 } };
      this.rows = 30;
      this.cols = 120;
      mocks.terms.push(this);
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

vi.mock('../../utils/terminalAutoScroll', () => ({
  isTerminalViewportAtBottom: () => true,
  shouldBlockXtermWheelViewportFallback: () => false,
  shouldPauseAutoScrollOnWheel: () => false,
}));

vi.mock('../ToastContext', () => ({
  useToast: () => ({ showToast: vi.fn() }),
}));

import Terminal from '../Terminal';

const suggestionFocus = (active, inputGeneration = 0) => ({
  type: 'suggestion_focus', active, inputGeneration,
});
const geometry = { cols: 120, rows: 30 };

function receive(ws, frame) {
  act(() => ws.onmessage({ data: JSON.stringify(frame) }));
}

function attach(ws, { attachmentId = 'attach-a', controllerId = attachmentId, ...capabilities } = {}) {
  ws.readyState = WebSocket.OPEN;
  act(() => ws.onopen());
  receive(ws, { type: 'session', attachmentId, controllerId, controlRevision: 1, ...geometry, ...capabilities });
  receive(ws, { type: 'attachment_ready' });
}

function suggestionAndInputFrames(ws) {
  return ws.send.mock.calls.map(([raw]) => JSON.parse(raw))
    .filter(({ type }) => type === 'suggestion_focus' || type === 'input');
}

describe('Multi-pane focus after window/visibility recovery', () => {
  let documentVisibility;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.spyOn(document, 'hasFocus').mockReturnValue(true);
    mocks.terms = [];
    mocks.wsInstances = [];

    class WsMock {
      constructor() {
        this.readyState = 0;
        this.send = vi.fn();
        this.close = vi.fn();
        this.onopen = null;
        this.onmessage = null;
        this.onerror = null;
        this.onclose = null;
        mocks.wsInstances.push(this);
      }
    }
    WsMock.CONNECTING = 0;
    WsMock.OPEN = 1;
    WsMock.CLOSING = 2;
    WsMock.CLOSED = 3;
    global.WebSocket = WsMock;

    documentVisibility = 'visible';
    Object.defineProperty(document, 'visibilityState', {
      configurable: true,
      get: () => documentVisibility,
    });

    Object.defineProperty(document, 'fonts', {
      configurable: true,
      value: {
        ready: Promise.resolve(),
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
      },
    });
  });

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('reports only the active split pane and withdraws it when its tab is hidden', () => {
    const panes = (active, isVisible) => (
      <>
        <Terminal sessionId="split-a" cwd="/tmp" isVisible={isVisible} isActivePane={active === 'a'} />
        <Terminal sessionId="split-b" cwd="/tmp" isVisible={isVisible} isActivePane={active === 'b'} />
      </>
    );
    const { rerender } = render(panes('a', true));
    act(() => vi.advanceTimersByTime(60));
    const [left, right] = mocks.wsInstances;
    attach(left, { suggestions: true });
    attach(right, { attachmentId: 'attach-b', suggestions: true });
    expect(suggestionAndInputFrames(left)).toEqual([suggestionFocus(true)]);
    expect(suggestionAndInputFrames(right)).toEqual([]);

    rerender(panes('b', true));
    expect(suggestionAndInputFrames(left)).toEqual([suggestionFocus(true), suggestionFocus(false)]);
    expect(suggestionAndInputFrames(right)).toEqual([suggestionFocus(true)]);

    rerender(panes('b', false));
    expect(suggestionAndInputFrames(left)).toEqual([suggestionFocus(true), suggestionFocus(false)]);
    expect(suggestionAndInputFrames(right)).toEqual([suggestionFocus(true), suggestionFocus(false)]);
  });

  it('withdraws focus on window blur and document hide and reports it again on return', () => {
    render(<Terminal sessionId="single" cwd="/tmp" isVisible isActivePane />);
    act(() => vi.advanceTimersByTime(60));
    const [ws] = mocks.wsInstances;
    attach(ws, { suggestions: true });
    expect(suggestionAndInputFrames(ws)).toEqual([suggestionFocus(true)]);

    vi.mocked(document.hasFocus).mockReturnValue(false);
    act(() => window.dispatchEvent(new Event('blur')));
    expect(suggestionAndInputFrames(ws)).toEqual([suggestionFocus(true), suggestionFocus(false)]);
    vi.mocked(document.hasFocus).mockReturnValue(true);
    act(() => window.dispatchEvent(new Event('focus')));
    expect(suggestionAndInputFrames(ws)).toEqual([
      suggestionFocus(true), suggestionFocus(false), suggestionFocus(true),
    ]);

    documentVisibility = 'hidden';
    act(() => document.dispatchEvent(new Event('visibilitychange')));
    act(() => window.dispatchEvent(new Event('focus')));
    expect(suggestionAndInputFrames(ws)).toEqual([
      suggestionFocus(true), suggestionFocus(false), suggestionFocus(true), suggestionFocus(false),
    ]);
    documentVisibility = 'visible';
    act(() => document.dispatchEvent(new Event('visibilitychange')));
    expect(suggestionAndInputFrames(ws)).toEqual([
      suggestionFocus(true), suggestionFocus(false), suggestionFocus(true), suggestionFocus(false), suggestionFocus(true),
    ]);
  });

  it.each([
    ['read-only', { readOnly: true }, { suggestions: true }],
    ['mobile', { mobile: true }, { suggestions: true }],
    ['old backend', {}, {}],
  ])('does not report focus from a %s terminal', (_label, props, capabilities) => {
    render(<Terminal sessionId="single" cwd="/tmp" isVisible isActivePane {...props} />);
    act(() => vi.advanceTimersByTime(60));
    const [ws] = mocks.wsInstances;
    attach(ws, capabilities);
    act(() => window.dispatchEvent(new Event('focus')));
    expect(suggestionAndInputFrames(ws)).toEqual([]);
  });

  it('reports focus only after gaining control and waits for a fresh handshake on reconnect', () => {
    render(<Terminal sessionId="single" cwd="/tmp" isVisible isActivePane />);
    act(() => vi.advanceTimersByTime(60));
    const [ws] = mocks.wsInstances;
    attach(ws, { controllerId: 'other', suggestions: true });
    expect(suggestionAndInputFrames(ws)).toEqual([]);
    receive(ws, { type: 'control_state', controllerId: 'attach-a', controlRevision: 2, ...geometry });
    expect(suggestionAndInputFrames(ws)).toEqual([suggestionFocus(true)]);
    const [onData] = mocks.terms[0].onData.mock.calls[0];
    act(() => onData('a'));
    const sentByFirstSocket = [
      suggestionFocus(true),
      { type: 'input', data: 'a', controlRevision: 2 },
      suggestionFocus(true, 1),
      suggestionFocus(false, 1),
    ];
    receive(ws, { type: 'control_state', controllerId: 'other', controlRevision: 3, ...geometry });
    expect(suggestionAndInputFrames(ws)).toEqual(sentByFirstSocket);
    ws.readyState = WebSocket.CLOSED;
    act(() => ws.onclose({ code: 1006 }));
    act(() => vi.advanceTimersByTime(1100));
    expect(mocks.wsInstances).toHaveLength(2);
    const replacement = mocks.wsInstances[1];
    replacement.readyState = WebSocket.OPEN;
    act(() => replacement.onopen());
    expect(suggestionAndInputFrames(replacement)).toEqual([]);
    receive(replacement, {
      type: 'session', attachmentId: 'attach-b', controllerId: 'attach-b',
      controlRevision: 1, ...geometry, suggestions: true,
    });
    receive(replacement, { type: 'attachment_ready' });
    expect(suggestionAndInputFrames(replacement)).toEqual([suggestionFocus(true, 1)]);
    expect(suggestionAndInputFrames(ws)).toEqual(sentByFirstSocket);
  });

  it.each([
    { type: 'suggestion_state', state: 'pending' },
    { type: 'suggestion_state', state: 'visible', id: 'advice-1', text: 'Compare against the base branch.' },
  ])('filters protocol replies and preserves user input during $state', frame => {
    render(<Terminal sessionId="single" cwd="/tmp" isVisible isActivePane />);
    act(() => vi.advanceTimersByTime(60));
    const [ws] = mocks.wsInstances;
    attach(ws, { suggestions: true });
    receive(ws, frame);
    const [onData] = mocks.terms[0].onData.mock.calls[0];

    act(() => {
      onData('\x1b[?1;2c');
      onData('\x1b[12;34R');
      onData('\x1b[I');
    });
    expect(suggestionAndInputFrames(ws)).toEqual([suggestionFocus(true)]);

    act(() => {
      onData('a');
      onData('\x1b[D');
    });
    receive(ws, { type: 'suggestion_state', state: 'visible', id: 'late-advice', text: 'Arrived after typing.' });
    act(() => onData('b'));
    const firstBurst = [
      suggestionFocus(true),
      { type: 'input', data: 'a', controlRevision: 1 },
      suggestionFocus(true, 1),
      { type: 'input', data: '\x1b[D', controlRevision: 1 },
      { type: 'input', data: 'b', controlRevision: 1 },
    ];
    expect(suggestionAndInputFrames(ws)).toEqual(firstBurst);

    receive(ws, { type: 'suggestion_state', state: 'pending' });
    if (frame.state === 'visible') receive(ws, { ...frame, id: 'advice-2' });
    act(() => onData('c'));
    expect(suggestionAndInputFrames(ws)).toEqual([
      ...firstBurst,
      { type: 'input', data: 'c', controlRevision: 1 },
      suggestionFocus(true, 2),
    ]);
  });

  it('does not refocus an inactive pane on window focus when another pane is the user-clicked active pane', () => {
    // Two panes in the same active tab. activePaneId is held in TerminalArea
    // state; when the user clicks pane 1, the click handler in pane 1 focuses
    // pane 1's xterm. Pane 2 is the inactive sibling.
    render(
      <>
        <Terminal sessionId="proj-1" cwd="/tmp" isVisible={true} isActivePane={true} />
        <Terminal sessionId="proj-2" cwd="/tmp" isVisible={true} isActivePane={false} />
      </>
    );

    // Let mount-time setTimeouts (the deferred connect) drain and bring both
    // WebSockets into OPEN state, mirroring how the panes look once attached.
    vi.advanceTimersByTime(20);
    expect(mocks.terms).toHaveLength(2);
    expect(mocks.wsInstances).toHaveLength(2);

    for (const ws of mocks.wsInstances) {
      ws.readyState = 1; // OPEN
      ws.onopen?.();
    }

    // Drain any post-open work (heartbeat scheduling, etc.) and clear focus
    // history so we can attribute every subsequent focus call to the recovery
    // path under test, not to mount/connect.
    vi.advanceTimersByTime(20);
    mocks.terms[0].focus.mockClear();
    mocks.terms[1].focus.mockClear();

    // Simulate the user clicking pane 1 — Terminal.jsx:848 calls term.focus()
    // synchronously on the container's mousedown, so pane 1 is the focused
    // xterm at the moment the racing recovery timers fire.
    mocks.terms[0].focus();
    mocks.terms[0].focus.mockClear();

    // Now the window regains focus (returning from another tab/window).
    act(() => {
      window.dispatchEvent(new Event('focus'));
    });

    // scheduleViewportRecovery uses a 50ms setTimeout. Drain past it.
    vi.advanceTimersByTime(60);

    // The inactive sibling must NOT be refocused. If it is, focus is stolen
    // from pane 1 because the recovery handlers fire for every Terminal
    // instance and the last one wins.
    expect(mocks.terms[1].focus).not.toHaveBeenCalled();
  });

  it.each([
    { type: 'replay', chunks: [{ seq: 1, data: 'caught up' }] },
    { type: 'snapshot', data: 'caught up', lastSeq: 1 },
  ])('renders a $type without focusing the active pane while another window has focus', message => {
    render(<Terminal sessionId="proj-1" cwd="/tmp" isVisible isActivePane />);
    act(() => vi.advanceTimersByTime(60));
    const [term] = mocks.terms;
    const [ws] = mocks.wsInstances;
    ws.readyState = WebSocket.OPEN;
    ws.onopen();
    term.focus.mockClear();

    vi.mocked(document.hasFocus).mockReturnValue(false);
    act(() => ws.onmessage({ data: JSON.stringify(message) }));

    expect(term.write.mock.calls.some(([data]) => data.includes('caught up'))).toBe(true);
    expect(term.focus).not.toHaveBeenCalled();
  });

  it('rechecks window focus when a scheduled recovery runs', () => {
    render(<Terminal sessionId="proj-1" cwd="/tmp" isVisible isActivePane />);
    act(() => vi.advanceTimersByTime(60));
    const [term] = mocks.terms;
    term.focus.mockClear();

    act(() => window.dispatchEvent(new Event('focus')));
    vi.mocked(document.hasFocus).mockReturnValue(false);
    act(() => vi.advanceTimersByTime(60));

    expect(term.focus).not.toHaveBeenCalled();
  });

  it('does not refocus an inactive pane when its WebSocket receives a replay message', () => {
    // Resume-after-visibility-recovery causes every pane's WS to send a
    // 'resume' and receive a 'replay'. The replay handler used to call
    // term.focus() unconditionally — fine for a single pane, focus theft
    // for siblings.
    render(
      <>
        <Terminal sessionId="proj-1" cwd="/tmp" isVisible={true} isActivePane={true} />
        <Terminal sessionId="proj-2" cwd="/tmp" isVisible={true} isActivePane={false} />
      </>
    );

    vi.advanceTimersByTime(20);
    for (const ws of mocks.wsInstances) {
      ws.readyState = 1;
      ws.onopen?.();
    }
    vi.advanceTimersByTime(20);
    mocks.terms[0].focus.mockClear();
    mocks.terms[1].focus.mockClear();

    // Simulate the replay message that follows a resume request on the
    // inactive pane's WebSocket.
    act(() => {
      mocks.wsInstances[1].onmessage?.({
        data: JSON.stringify({ type: 'replay', chunks: [{ data: 'caught up\r\n', seq: 5 }] }),
      });
    });

    expect(mocks.terms[1].focus).not.toHaveBeenCalled();
  });

  it('leaves the focus alone when a suggestion comes and goes, in the active pane and its sibling', () => {
    const { queryAllByRole } = render(
      <>
        <Terminal sessionId="split-a" cwd="/tmp" isVisible isActivePane />
        <Terminal sessionId="split-b" cwd="/tmp" isVisible isActivePane={false} />
      </>
    );
    act(() => vi.advanceTimersByTime(200));
    const [left, right] = mocks.wsInstances;
    attach(left, { suggestions: true });
    attach(right, { attachmentId: 'attach-b', suggestions: true });
    for (const term of mocks.terms) term.focus.mockClear();
    const advice = { type: 'suggestion_state', state: 'visible', id: 'advice-1', text: 'Compare against the base branch.' };
    for (const ws of [left, right]) receive(ws, advice);
    expect(queryAllByRole('status', { name: 'Suggested next prompt' })).toHaveLength(1);
    for (const ws of [left, right]) receive(ws, { type: 'suggestion_state', state: 'finished' });
    expect(queryAllByRole('status', { name: 'Suggested next prompt' })).toHaveLength(0);
    for (const term of mocks.terms) expect(term.focus).not.toHaveBeenCalled();
  });
});
