import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, act, cleanup, fireEvent, screen, within } from '@testing-library/react';
import React from 'react';

/** The suggestion bar in the real Terminal: only socket frames, keys and clicks go in, and only frames come out. */

const mocks = vi.hoisted(() => ({
  terms: [], sockets: [], resized: [], toast: vi.fn(), bracketed: false,
}));

global.ResizeObserver = class {
  constructor(callback) { mocks.resized.push(callback); }
  observe() {}
  disconnect() {}
};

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
      // As xterm does: line ends become CR, marks only when the program asked, nothing when stdin is off.
      this.paste = vi.fn(text => {
        if (this.options.disableStdin) return;
        const typed = text.replace(/\r?\n/g, '\r');
        this.onData.mock.calls[0][0](mocks.bracketed ? `\x1b[200~${typed}\x1b[201~` : typed);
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
const refused = {
  type: 'warning', message: 'The suggestion was not inserted because the terminal changed. Nothing was typed.',
};

const receive = (ws, frame) => act(() => ws.onmessage({ data: JSON.stringify(frame) }));
const frames = (ws, type) => ws.send.mock.calls.map(([raw]) => JSON.parse(raw)).filter(frame => frame.type === type);
const inputs = ws => frames(ws, 'input');
const actions = ws => frames(ws, 'suggestion_action');
const bar = () => screen.queryByRole('status', { name: 'Suggested next prompt' });
const button = name => screen.getByRole('button', { name });
const type = (term, data) => act(() => term.onData.mock.calls[0][0](data));

function attach(ws, { attachmentId = 'attach-a', controllerId = attachmentId, ...rest } = {}) {
  ws.readyState = WebSocket.OPEN;
  act(() => ws.onopen());
  receive(ws, { type: 'session', attachmentId, controllerId, controlRevision: 1, suggestions: true, ...geometry, ...rest });
  receive(ws, { type: 'attachment_ready' });
}

function open(props = {}) {
  const element = extra => <Terminal sessionId="demo-1" cwd="/srv/app" isVisible isActivePane {...props} {...extra} />;
  const view = render(element());
  act(() => vi.advanceTimersByTime(200));
  const [ws] = mocks.sockets;
  const [term] = mocks.terms;
  attach(ws);
  act(() => term.focus());
  return { ...view, ws, term, update: extra => view.rerender(element(extra)) };
}

function openVisible(props) {
  const opened = open(props);
  receive(opened.ws, state('pending'));
  receive(opened.ws, visible());
  return opened;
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

describe('suggestion bar in the terminal', () => {
  let visibility;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.spyOn(document, 'hasFocus').mockReturnValue(true);
    visibility = 'visible';
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => visibility });
    mocks.terms = [];
    mocks.sockets = [];
    mocks.resized = [];
    mocks.bracketed = false;
    mocks.toast.mockClear();
    global.WebSocket = class {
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
    };
  });

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  describe('where it is', () => {
    it('comes after the terminal, not over it, and leaves the focus in the terminal', () => {
      const { container, term } = openVisible();
      const terminal = container.querySelector('[title^="Hold Option"]');
      expect(bar()?.textContent).toContain(TEXT);
      expect(terminal.contains(bar())).toBe(false);
      expect(terminal.compareDocumentPosition(bar()) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
      expect(container.firstChild.lastElementChild.contains(bar())).toBe(true);
      expect(document.activeElement).toBe(term.textarea);
    });

    it('keeps a reserved footer while the bar is hidden so showing it does not resize the terminal', () => {
      const { container, ws } = open();
      const slot = container.querySelector('[data-suggestion-slot]');
      expect(slot).not.toBeNull();
      expect(bar()).toBeNull();
      const reserved = slot.getAttribute('data-reserved');
      expect(slot.style.height).toBe('56px');
      receive(ws, visible());
      expect(bar()?.textContent).toContain(TEXT);
      expect(slot.getAttribute('data-reserved')).toBe(reserved);
      expect(slot.style.height).toBe('56px');
      expect(slot.contains(bar())).toBe(true);
    });

    it('keeps the reserved footer height when a long suggestion wraps', () => {
      const { container, ws } = open();
      const slot = container.querySelector('[data-suggestion-slot]');
      const wrapped = `${'Compare this failure with the same test on the base branch. '.repeat(7)}Keep the footer still.`;
      expect(slot.style.height).toBe('56px');
      receive(ws, visible('advice-wrap', wrapped));
      expect(bar()?.textContent).toContain(wrapped);
      expect(slot.style.height).toBe('56px');
      expect(slot.style.overflow).toBe('hidden');
    });

    it.each(['inactive', 'waiting', 'finished'])('shows nothing in state %s', name => {
      const { ws } = open();
      receive(ws, state(name));
      expect(bar()).toBeNull();
    });

    it('says why there is no suggestion', () => {
      const { ws, term } = open();
      receive(ws, { type: 'suggestion_state', state: 'withheld', reason: 'missing_objective' });
      expect(bar()?.textContent).toContain('Suggestion unavailable · Original request missing');
      expect(screen.queryByRole('button', { name: /^Insert/ })).toBeNull();
      fireEvent.click(button('Dismiss'));
      expect(bar()).toBeNull();
      expect(actions(ws)).toEqual([]);
      expect(inputs(ws)).toEqual([]);
      expect(document.activeElement).toBe(term.textarea);
    });

    it('keeps delivered bars in their own panes when switching focus', () => {
      const panes = active => (
        <>
          <section aria-label="left"><Terminal sessionId="demo-1" cwd="/srv/app" isVisible isActivePane={active === 'left'} /></section>
          <section aria-label="right"><Terminal sessionId="demo-2" cwd="/srv/app" isVisible isActivePane={active === 'right'} /></section>
        </>
      );
      const { rerender } = render(panes('left'));
      act(() => vi.advanceTimersByTime(200));
      const [left, right] = mocks.sockets;
      attach(left);
      attach(right, { attachmentId: 'attach-b' });
      receive(left, visible());
      receive(right, visible('advice-2'));
      expect(screen.getAllByRole('status', { name: 'Suggested next prompt' })).toHaveLength(1);
      expect(screen.getByRole('region', { name: 'left' }).contains(bar())).toBe(true);

      rerender(panes('right'));
      expect(screen.getByRole('region', { name: 'left' }).contains(bar())).toBe(true);
      receive(right, visible('advice-2'));
      expect(screen.getAllByRole('status', { name: 'Suggested next prompt' })).toHaveLength(2);
      fireEvent.click(within(screen.getByRole('region', { name: 'left' })).getByRole('button', { name: 'Dismiss' }));
      expect(actions(left)).toEqual([{ ...insertAction, action: 'dismiss' }]);
      expect(actions(right)).toEqual([]);
      expect(screen.getByRole('region', { name: 'right' }).contains(bar())).toBe(true);
    });

    it.each([['read-only', { readOnly: true }], ['mobile', { mobile: true }]])('shows none in a %s terminal', (_name, props) => {
      const { ws, term } = openVisible(props);
      expect(bar()).toBeNull();
      expect(press(term, 'keydown', SHORTCUT)).toEqual(untouched);
      receive(ws, authorize());
      expect(actions(ws)).toEqual([]);
      expect(inputs(ws)).toEqual([]);
    });
  });

  describe('insert', () => {
    it.each(Object.keys(accept))('by %s asks first, then sends the text once without Enter', how => {
      const { ws, term } = openVisible();
      accept[how](term);
      expect(actions(ws)).toEqual([insertAction]);
      expect(inputs(ws)).toEqual([]);

      receive(ws, authorize());
      receive(ws, authorize());
      receive(ws, state('finished'));
      expect(inputs(ws)).toEqual([{ type: 'input', data: TEXT, controlRevision: 1 }]);
      expect(bar()).toBeNull();
      expect(document.activeElement).toBe(term.textarea);
      expect(mocks.toast).not.toHaveBeenCalled();
    });

    it.each([true, false])('sends the frame an ordinary paste of that text sends, bracketed=%s', bracketed => {
      mocks.bracketed = bracketed;
      const text = 'Run "npm test" in $(pwd) with `tee` \\ and say voilà!';
      const { ws, container } = open();
      receive(ws, visible('advice-1', text));
      fireEvent.click(button(/^Insert/));
      receive(ws, authorize());
      const [inserted] = inputs(ws);
      fireEvent.paste(container.querySelector('[title^="Hold Option"]'), {
        clipboardData: { files: [], getData: () => text },
      });
      expect(inputs(ws)).toEqual([inserted, inserted]);
      expect(inserted.data).toBe(bracketed ? `\x1b[200~${text}\x1b[201~` : text);
    });

    it('asks once for two clicks and a shortcut', () => {
      const { ws, term } = openVisible();
      const insert = button(/^Insert/);
      fireEvent.click(insert);
      fireEvent.click(insert);
      expect(press(term, 'keydown', SHORTCUT)).toEqual(taken);
      expect(actions(ws)).toEqual([insertAction]);
    });

    it('writes nothing for an insertion nobody asked for', () => {
      const { ws } = openVisible();
      receive(ws, authorize());
      expect(inputs(ws)).toEqual([]);
    });

    it('returns the focus to the terminal when the button had it', () => {
      const { term } = openVisible();
      act(() => button(/^Insert/).focus());
      fireEvent.click(button(/^Insert/));
      expect(document.activeElement).toBe(term.textarea);
    });
  });

  describe('a refused insertion writes nothing and says so once', () => {
    const cases = {
      'the backend ended it': ({ ws }) => receive(ws, state('finished')),
      'the socket is closing': ({ ws }) => { ws.readyState = 2; receive(ws, authorize()); },
      'the socket closed': ({ ws }) => { ws.readyState = 3; act(() => ws.onclose({ code: 1006 })); receive(ws, authorize()); },
      'another window took control': ({ ws }) => {
        receive(ws, { type: 'control_state', controllerId: 'other', controlRevision: 2, ...geometry });
        receive(ws, authorize());
      },
      'a workflow run took the terminal': ({ ws }) => {
        receive(ws, { type: 'workflow_state', requestId: null, state: { status: 'running', active: true, error: null, requestId: 'run-1' } });
        receive(ws, authorize());
      },
      'a replay is under way': ({ ws }) => {
        receive(ws, { type: 'session', attachmentId: 'attach-a', controllerId: 'attach-a', controlRevision: 1, suggestions: true, existing: true, ...geometry });
        receive(ws, authorize());
      },
      'a snapshot is still being drawn': ({ ws, term }) => {
        term.write.mockImplementation(() => {});
        receive(ws, { type: 'snapshot', data: 'old grid', lastSeq: 3 });
        receive(ws, authorize());
      },
      'the terminal became read-only': ({ ws, update }) => { update({ readOnly: true }); receive(ws, authorize()); },
      'xterm produced no input': ({ ws, term }) => { term.paste.mockImplementation(() => {}); receive(ws, authorize()); },
      'the window lost its focus': ({ ws }) => {
        vi.mocked(document.hasFocus).mockReturnValue(false);
        act(() => window.dispatchEvent(new Event('blur')));
        receive(ws, authorize());
      },
    };
    it.each(Object.keys(cases))('%s', name => {
      const opened = openVisible();
      fireEvent.click(button(/^Insert/));
      cases[name](opened);
      receive(opened.ws, state('finished'));
      expect(inputs(opened.ws)).toEqual([]);
      expect(mocks.toast.mock.calls.filter(([toast]) => toast.message === refused.message)).toEqual([[refused]]);
      expect(bar()).toBeNull();
    });

    it('does not send it after a reconnect', () => {
      const { ws } = openVisible();
      fireEvent.click(button(/^Insert/));
      ws.readyState = 3;
      act(() => ws.onclose({ code: 1006 }));
      act(() => vi.advanceTimersByTime(1100));
      const next = mocks.sockets[1];
      attach(next, { attachmentId: 'attach-b' });
      receive(next, authorize());
      act(() => vi.advanceTimersByTime(1000));
      expect(inputs(ws)).toEqual([]);
      expect(inputs(next)).toEqual([]);
      expect(actions(next)).toEqual([]);
    });
  });

  describe('the owner goes first', () => {
    it.each(['typing', 'paste'])('%s sends the owner\'s text and removes the bar', how => {
      const { ws, term, container } = openVisible();
      if (how === 'typing') type(term, 'n');
      else fireEvent.paste(container.querySelector('[title^="Hold Option"]'), { clipboardData: { files: [], getData: () => 'n' } });
      expect(inputs(ws)).toEqual([{ type: 'input', data: 'n', controlRevision: 1 }]);
      expect(bar()).toBeNull();
      expect(actions(ws)).toEqual([]);
    });

    it('typing between the click and the authorization wins, without a warning', () => {
      const { ws, term } = openVisible();
      fireEvent.click(button(/^Insert/));
      type(term, 'n');
      receive(ws, authorize());
      receive(ws, state('finished'));
      expect(inputs(ws)).toEqual([{ type: 'input', data: 'n', controlRevision: 1 }]);
      expect(mocks.toast).not.toHaveBeenCalled();
    });

    it('dismiss sends the dismissal and no input, and gives the focus back', () => {
      const { ws, term } = openVisible();
      act(() => button(/^Dismiss/).focus());
      fireEvent.click(button(/^Dismiss/));
      expect(actions(ws)).toEqual([{ type: 'suggestion_action', id: 'advice-1', action: 'dismiss' }]);
      expect(inputs(ws)).toEqual([]);
      expect(bar()).toBeNull();
      expect(document.activeElement).toBe(term.textarea);
    });

    it('gives the focus back when the bar goes while a button has it', () => {
      const { ws, term } = openVisible();
      act(() => button(/^Dismiss/).focus());
      receive(ws, state('finished'));
      expect(document.activeElement).toBe(term.textarea);
    });

    it('takes no focus from another field when the bar comes or goes', () => {
      const { ws } = open();
      const field = document.body.appendChild(document.createElement('input'));
      try {
        field.focus();
        receive(ws, state('pending'));
        receive(ws, visible());
        receive(ws, state('finished'));
        expect(document.activeElement).toBe(field);
      } finally { field.remove(); }
    });
  });

  describe('keys', () => {
    const agentKeys = [
      ['Ctrl+Space', { code: 'Space', key: ' ', ctrlKey: true }],
      ['Shift+Space', { code: 'Space', key: ' ', shiftKey: true }],
      ['Space', { code: 'Space', key: ' ' }],
      ['Tab', { code: 'Tab', key: 'Tab' }],
      ['Shift+Tab', { code: 'Tab', key: 'Tab', shiftKey: true }],
      ['ArrowRight', { code: 'ArrowRight', key: 'ArrowRight' }],
      ['Enter', { code: 'Enter', key: 'Enter' }],
      ['Escape', { code: 'Escape', key: 'Escape' }],
    ];
    it.each(agentKeys)('%s goes to the agent with and without a suggestion', (_name, init) => {
      const { ws, term } = open();
      expect(press(term, 'keydown', init)).toEqual(untouched);
      expect(press(term, 'keyup', init)).toEqual(untouched);
      receive(ws, visible());
      expect(press(term, 'keydown', init)).toEqual(untouched);
      expect(press(term, 'keyup', init)).toEqual(untouched);
      expect(actions(ws)).toEqual([]);
    });

    it.each(['waiting', 'pending', 'finished'])('leaves the shortcut to the agent in state %s', name => {
      const { ws, term } = open();
      receive(ws, state(name));
      expect(press(term, 'keydown', SHORTCUT)).toEqual(untouched);
    });

    it('keeps a held shortcut from the agent until the key is up, also after Ctrl and Shift are up', () => {
      const { ws, term } = openVisible();
      expect(press(term, 'keydown', SHORTCUT)).toEqual(taken);
      receive(ws, authorize());
      receive(ws, state('finished'));
      expect(press(term, 'keydown', { ...SHORTCUT, repeat: true })).toEqual(taken);
      expect(press(term, 'keydown', { code: 'Space', key: ' ', repeat: true })).toEqual(taken);
      expect(press(term, 'keyup', { code: 'Space', key: ' ' }).agent).toBe(false);
      expect(press(term, 'keydown', SHORTCUT)).toEqual(untouched);
      expect(actions(ws)).toEqual([insertAction]);
    });

    it('takes a new press for the agent although the last keyup was never seen', () => {
      const { ws, term } = openVisible();
      press(term, 'keydown', SHORTCUT);
      receive(ws, state('finished'));
      expect(press(term, 'keydown', { code: 'Space', key: ' ' })).toEqual(untouched);
    });

    it('never lets an Enter held on a button of the bar submit the prompt', () => {
      const { ws, term } = openVisible();
      const insert = button(/^Insert/);
      act(() => insert.focus());
      fireEvent.keyDown(insert, { code: 'Enter', key: 'Enter' });
      fireEvent.click(insert);
      receive(ws, authorize());
      expect(document.activeElement).toBe(term.textarea);
      expect(press(term, 'keydown', { code: 'Enter', key: 'Enter', repeat: true })).toEqual(taken);
      expect(press(term, 'keyup', { code: 'Enter', key: 'Enter' }).agent).toBe(false);
      expect(press(term, 'keydown', { code: 'Enter', key: 'Enter' })).toEqual(untouched);
    });
  });

  describe('while text is selected for copying', () => {
    const select = container => {
      act(() => { fireEvent.mouseDown(container.querySelector('[title^="Hold Option"]'), { button: 0, altKey: true }); });
      screen.getByText(/Display paused for selection/);
    };

    it('a new suggestion waits, because the bar would resize the terminal and end the selection', () => {
      const { ws, container } = open();
      select(container);
      receive(ws, visible());
      expect(bar()).toBeNull();
      fireEvent.keyDown(document.body, { key: 'Escape' });
      expect(bar()?.textContent).toContain(TEXT);
    });

    it('keeps the bar and the selection on blur', () => {
      const { container } = openVisible();
      select(container);
      const original = bar();
      act(() => window.dispatchEvent(new Event('blur')));
      expect(bar()).toBe(original);
      screen.getByText(/Display paused for selection/);
    });

    it.each(['inactive', 'waiting'])('hides expired advice on %s without ending the selection', event => {
      const { ws, container, term } = openVisible();
      select(container);
      const original = bar();
      receive(ws, state(event));
      expect(bar()).toBeNull();
      expect(original.isConnected).toBe(true); // keep the terminal's height until selection ends
      expect(getComputedStyle(original).visibility).toBe('hidden');
      expect(screen.queryByRole('button', { name: /^Insert/ })).toBeNull();
      screen.getByText(/Display paused for selection/);
      expect(press(term, 'keydown', SHORTCUT)).toEqual(untouched);
      expect(actions(ws)).toEqual([]);
      fireEvent.keyDown(document.body, { key: 'Escape' });
      expect(bar()).toBeNull();
      expect(original.isConnected).toBe(false);
    });

    it('never transfers a click on expired advice to its replacement', () => {
      const { ws, container } = openVisible();
      select(container);
      const originalInsert = button(/^Insert/);
      receive(ws, state('pending'));
      receive(ws, visible('advice-2', 'Another prompt.'));
      expect(bar()).toBeNull();
      fireEvent.click(originalInsert);
      expect(actions(ws)).toEqual([]);
      expect(bar()?.textContent).toContain('Another prompt.');
    });
  });
});
