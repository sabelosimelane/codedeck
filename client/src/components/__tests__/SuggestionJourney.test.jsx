import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, act, cleanup, fireEvent, screen, within } from '@testing-library/react';
import React from 'react';

/** Exercise the client through the real Terminal and inspect the socket and xterm boundaries. */

const mocks = vi.hoisted(() => ({
  terms: [], sockets: [], toast: vi.fn(),
}));

vi.mock('@xterm/xterm', () => ({
  Terminal: class {
    constructor(options) {
      this.options = options;
      this.textarea = document.createElement('textarea');
      this.element = document.createElement('div');
      this.element.append(this.textarea);
      this.open = vi.fn(parent => parent.append(this.element));
      this.focus = vi.fn(() => this.textarea.focus());
      this.write = vi.fn((data, callback) => callback?.());
      this.paste = vi.fn(text => {
        if (this.options.disableStdin) return;
        this.onData.mock.calls[0][0](text.replace(/\r?\n/g, '\r'));
      });
      for (const name of ['dispose', 'resize', 'scrollToBottom', 'refresh', 'clear', 'reset', 'loadAddon', 'onData',
        'onScroll', 'attachCustomKeyEventHandler', 'attachCustomWheelEventHandler', 'clearSelection']) this[name] = vi.fn();
      this.hasSelection = () => true;
      this.buffer = { active: { type: 'normal', viewportY: 0, baseY: 0, length: 30 } };
      this.rows = 30;
      this.cols = 120;
      mocks.terms.push(this);
    }
  },
}));
vi.mock('@xterm/addon-fit', () => ({
  FitAddon: class { fit() {} proposeDimensions() { return { cols: 120, rows: 30 }; } },
}));
vi.mock('@xterm/addon-web-links', () => ({ WebLinksAddon: class {} }));
vi.mock('../../utils/terminalResume', () => ({
  shouldResumeFromSessionHandshake: message => message.existing === true,
}));
vi.mock('../../utils/terminalWsUrl', () => ({ buildTerminalWebSocketUrl: () => 'ws://localhost/ws/terminal' }));
vi.mock('../../utils/terminalVisibility', () => ({
  shouldSyncVisibleTerminal: () => true,
  shouldWriteTerminalViewport: () => true,
}));
vi.mock('../ToastContext', () => ({ useToast: () => ({ showToast: mocks.toast }) }));

import Terminal from '../Terminal';

const TEXT = 'Compare this failure with the same test on the base branch.';
const geometry = { cols: 120, rows: 30 };
const visible = (id = 'advice-1', text = TEXT) => ({ type: 'suggestion_state', state: 'visible', id, text });
const state = name => ({ type: 'suggestion_state', state: name });
const authorize = (id = 'advice-1', inputGeneration = 0) => ({ type: 'suggestion_insert', id, inputGeneration });
const insertAction = { type: 'suggestion_action', id: 'advice-1', action: 'insert' };

const receive = (ws, frame) => act(() => ws.onmessage({ data: JSON.stringify(frame) }));
const frames = (ws, type) => ws.send.mock.calls.map(([raw]) => JSON.parse(raw)).filter(frame => frame.type === type);
const inputs = ws => frames(ws, 'input');
const actions = ws => frames(ws, 'suggestion_action');
const bar = () => screen.queryByRole('status', { name: 'Suggested next prompt' });
const button = name => screen.getByRole('button', { name });
const type = (term, data) => act(() => term.onData.mock.calls[0][0](data));

function attach(ws, capability) {
  ws.readyState = WebSocket.OPEN;
  act(() => ws.onopen());
  receive(ws, { type: 'session', attachmentId: 'attach-a', controllerId: 'attach-a', controlRevision: 1, ...geometry, ...capability });
  receive(ws, { type: 'attachment_ready' });
}

function open(capability = { suggestions: true }) {
  const view = render(<Terminal sessionId="demo-1" cwd="/srv/app" isVisible isActivePane />);
  act(() => vi.advanceTimersByTime(200));
  const [ws] = mocks.sockets;
  const [term] = mocks.terms;
  attach(ws, capability);
  act(() => term.focus());
  return { ...view, ws, term };
}

/** What xterm asks its key handler: `agent` is true when the key goes on to the agent. */
function press(term, kind, init) {
  const event = new KeyboardEvent(kind, { bubbles: true, cancelable: true, ...init });
  let agent;
  act(() => { agent = term.attachCustomKeyEventHandler.mock.calls[0][0](event); });
  return { agent, prevented: event.defaultPrevented };
}
const SHORTCUT = { code: 'Space', key: ' ', ctrlKey: true, shiftKey: true };
const taken = { agent: false, prevented: true };
const untouched = { agent: true, prevented: false };

const accept = {
  click: () => fireEvent.click(button(/^Insert/)),
  shortcut: term => expect(press(term, 'keydown', SHORTCUT)).toEqual(taken),
};

describe('suggestion client journey', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.spyOn(document, 'hasFocus').mockReturnValue(true);
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'visible' });
    mocks.terms = [];
    mocks.sockets = [];
    mocks.toast.mockClear();
    vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
    vi.stubGlobal('WebSocket', class {
      static CONNECTING = 0;
      static OPEN = 1;
      static CLOSING = 2;
      static CLOSED = 3;
      constructor() {
        this.readyState = 0;
        this.send = vi.fn();
        this.close = vi.fn();
        mocks.sockets.push(this);
      }
    });
  });

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it.each(['click', 'shortcut'])('completes a turn, inserts by %s, then submits one edited prompt by hand', how => {
    const { ws, term } = open();
    type(term, 'Investigate the failing check.');
    type(term, '\r');
    ws.send.mockClear();

    const reply = 'The check failed only on this branch.';
    receive(ws, { type: 'output', data: reply, seq: 1 });
    expect(term.write.mock.calls.map(([data]) => data)).toContain(reply);
    receive(ws, state('pending'));
    expect(bar()?.textContent).toContain('Preparing a suggestion');
    receive(ws, visible());
    expect(bar()?.textContent).toContain(TEXT);
    expect(document.activeElement).toBe(term.textarea);

    accept[how](term);
    expect(actions(ws)).toEqual([insertAction]);
    expect(inputs(ws)).toEqual([]);
    // The server grants the generation established by the preceding turn's input.
    receive(ws, authorize('advice-1', 1));
    receive(ws, authorize('advice-1', 1));
    receive(ws, state('finished'));
    expect(inputs(ws).map(frame => frame.data)).toEqual([TEXT]);
    expect(bar()).toBeNull();
    expect(document.activeElement).toBe(term.textarea);

    type(term, '\x7f');
    type(term, ' and report the cause.');
    expect(inputs(ws).map(frame => frame.data)).toEqual([TEXT, '\x7f', ' and report the cause.']);
    expect(press(term, 'keydown', { code: 'Enter', key: 'Enter' })).toEqual(untouched);
    type(term, '\r');
    expect(inputs(ws).map(frame => frame.data)).toEqual([TEXT, '\x7f', ' and report the cause.', '\r']);
    expect(mocks.toast).not.toHaveBeenCalled();
  });

  it('exposes ordered native keyboard controls, restores focus, and presents reasons in a labelled status', () => {
    const { ws, term } = open();
    receive(ws, state('pending'));
    receive(ws, visible());
    const status = bar();
    const insert = within(status).getByRole('button', { name: 'Insert Ctrl+Shift+Space' });
    const dismiss = within(status).getByRole('button', { name: 'Dismiss' });
    expect(insert.getAttribute('aria-keyshortcuts')).toBe('Control+Shift+Space');
    expect([...document.querySelectorAll('textarea, button')].filter(element => [term.textarea, insert, dismiss].includes(element)))
      .toEqual([term.textarea, insert, dismiss]);
    for (const control of [insert, dismiss]) {
      expect(control.tabIndex).toBe(0);
      expect(control.disabled).toBe(false);
    }
    act(() => dismiss.focus());
    fireEvent.keyDown(dismiss, { code: 'Enter', key: 'Enter' });
    fireEvent.click(dismiss); // DOM test environments do not synthesize the native keyboard click.
    expect(actions(ws)).toEqual([{ ...insertAction, action: 'dismiss' }]);
    expect(inputs(ws)).toEqual([]);
    expect(document.activeElement).toBe(term.textarea);

    receive(ws, { ...state('withheld'), reason: 'missing_objective' });
    expect(bar()?.textContent).toContain('Suggestion unavailable · Original request missing');
    const dismissReason = within(bar()).getByRole('button', { name: 'Dismiss' });
    expect(within(bar()).queryByRole('button', { name: /^Insert/ })).toBeNull();
    act(() => dismissReason.focus());
    fireEvent.keyDown(dismissReason, { code: 'Enter', key: 'Enter' });
    fireEvent.click(dismissReason);
    expect(bar()).toBeNull();
    expect(actions(ws)).toHaveLength(1);
    expect(inputs(ws)).toEqual([]);
    expect(document.activeElement).toBe(term.textarea);
  });

  it.each([
    ['older backend', {}, false],
    ['unsupported backend', { suggestions: false }, false],
    ['disabled provider', { suggestions: true }, true],
  ])('preserves native terminal keys with a %s', (_name, capability, supported) => {
    const { ws, term } = open(capability);
    if (supported) receive(ws, state('inactive'));
    else receive(ws, visible());
    expect(bar()).toBeNull();
    const keys = [
      [SHORTCUT, '\x00'],
      [{ code: 'Tab', key: 'Tab' }, '\t'],
      [{ code: 'Enter', key: 'Enter' }, '\r'],
      [{ code: 'Escape', key: 'Escape' }, '\x1b'],
      [{ code: 'KeyA', key: 'a' }, 'a'],
    ];
    for (const [key, data] of keys) {
      expect(press(term, 'keydown', key)).toEqual(untouched);
      expect(press(term, 'keyup', key)).toEqual(untouched);
      type(term, data);
    }
    expect(inputs(ws).map(frame => frame.data)).toEqual(keys.map(([, data]) => data));
    expect(actions(ws)).toEqual([]);
    if (!supported) expect(frames(ws, 'suggestion_focus')).toEqual([]);
  });

  it.each([
    { ...visible(), text: 'unsafe input\r' },
    { ...state('withheld'), reason: 'unknown-reason' },
    authorize('advice-1', -1),
  ])('visibly rejects malformed $type frames', frame => {
    const { ws } = open();
    receive(ws, frame);
    expect(screen.getByText('Invalid terminal response. Reload or update CodeDeck.')).toBeTruthy();
    expect(ws.close).toHaveBeenCalledTimes(1);
    expect(bar()).toBeNull();
    expect(actions(ws)).toEqual([]);
    expect(inputs(ws)).toEqual([]);
  });

  it('passes the shortcut to the terminal when advice is withdrawn during selection', () => {
    const { ws, term, container } = open();
    receive(ws, visible());
    fireEvent.mouseDown(container.querySelector('[title^="Hold Option"]'), { button: 0, altKey: true });
    screen.getByText(/Display paused for selection/);
    receive(ws, state('finished'));
    expect(bar()).toBeNull();
    expect(press(term, 'keydown', SHORTCUT)).toEqual(untouched);
    expect(actions(ws)).toEqual([]);
    expect(inputs(ws)).toEqual([]);
  });
});
