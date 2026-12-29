import React from 'react';
import { act, cleanup, render, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ terms: [], sockets: [], toast: vi.fn() }));
vi.mock('@xterm/xterm', () => ({
  Terminal: class {
    constructor() {
      for (const name of ['open', 'dispose', 'focus', 'resize', 'scrollToBottom', 'refresh', 'clear', 'reset', 'loadAddon', 'onScroll', 'attachCustomKeyEventHandler', 'attachCustomWheelEventHandler']) this[name] = vi.fn();
      this.write = vi.fn((_data, done) => done?.());
      this.onData = listener => { this.type = listener; };
      this.buffer = { active: { type: 'normal', viewportY: 0, baseY: 0, length: 30 } };
      this.rows = 30;
      this.cols = 120;
      mocks.terms.push(this);
    }
  },
}));
vi.mock('@xterm/addon-fit', () => ({ FitAddon: class { fit() {} proposeDimensions() { return { cols: 120, rows: 30 }; } } }));
vi.mock('@xterm/addon-web-links', () => ({ WebLinksAddon: class {} }));
vi.mock('../components/ToastContext', () => ({ useToast: () => ({ showToast: mocks.toast }) }));

import Terminal from '../components/Terminal';
import { usePromptSuggestions } from './usePromptSuggestions';

const focus = (active, inputGeneration) => ({ type: 'suggestion_focus', active, inputGeneration });
const pending = { type: 'suggestion_state', state: 'pending' };
const visible = { type: 'suggestion_state', state: 'visible', id: 'advice-1', text: 'Compare the failure on the base branch.' };
const withheld = { type: 'suggestion_state', state: 'withheld', reason: 'missing_objective' };
const failed = { type: 'suggestion_state', state: 'failed', reason: 'timeout' };
const finished = { type: 'suggestion_state', state: 'finished' };
const declined = { type: 'suggestion_state', state: 'declined' };
const authorization = (id = visible.id, inputGeneration = 0) => ({ type: 'suggestion_insert', id, inputGeneration });
const action = name => ({ type: 'suggestion_action', id: visible.id, action: name });

let visibility;
let focused;
const change = (target, type) => act(() => { target.dispatchEvent(new Event(type)); });
const blur = () => { focused = false; change(window, 'blur'); };
const refocus = () => { focused = true; change(window, 'focus'); };
const setVisibility = value => { visibility = value; change(document, 'visibilitychange'); };

beforeEach(() => {
  visibility = 'visible';
  focused = true;
  vi.spyOn(document, 'visibilityState', 'get').mockImplementation(() => visibility);
  vi.spyOn(document, 'hasFocus').mockImplementation(() => focused);
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); });

describe('usePromptSuggestions', () => {
  function socket() {
    const ws = { readyState: 1, send: vi.fn() };
    ws.frames = () => ws.send.mock.calls.map(([data]) => JSON.parse(data));
    return ws;
  }
  function mount({ eligible = true, suggestions = true, controller = true, ...callbacks } = {}) {
    const view = renderHook(props => usePromptSuggestions(props), { initialProps: { eligible, ...callbacks } });
    const hook = () => view.result.current;
    const attach = () => {
      const ws = socket();
      act(() => { hook().bind(ws); hook().control(controller); hook().session(suggestions === 'unsaid' ? {} : { suggestions }); });
      return ws;
    };
    return { ...view, hook, attach, ws: attach(), state: () => hook().state };
  }
  const receive = (view, ...messages) => act(() => { for (const message of messages) view.hook().handleMessage(message); });
  const type = (view, data = 'a') => act(() => { view.hook().userInput(data); });

  function insertionView(callbacks = {}) {
    const onInsert = vi.fn(() => true);
    const onRefused = vi.fn();
    const view = mount({ onInsert, onRefused, ...callbacks });
    receive(view, pending, visible);
    return { ...view, onInsert, onRefused };
  }

  function actOnAdvice(view, name, expected = true) {
    act(() => { expect(view.hook()[name]()).toBe(expected); });
  }

  it('requests an insert once and consumes the exact text once before finished', () => {
    const view = insertionView();
    actOnAdvice(view, 'insert');
    expect(view.hook().inserting).toBe(true);
    expect(view.state()).toEqual(visible);
    actOnAdvice(view, 'insert', false);
    receive(view, authorization('old-id'));
    expect(view.onInsert).not.toHaveBeenCalled();
    receive(view, authorization(), visible, authorization(), finished);
    expect(view.ws.frames()).toEqual([focus(true, 0), action('insert')]);
    expect(view.onInsert).toHaveBeenCalledExactlyOnceWith(visible.text);
    expect(view.onRefused).not.toHaveBeenCalled();
    expect(view.hook().inserting).toBe(false);
  });

  it('dismisses locally, sends one dismiss frame, and ignores later advice for that request', () => {
    const view = insertionView();
    actOnAdvice(view, 'dismiss');
    expect(view.state()).toBeNull();
    actOnAdvice(view, 'dismiss', false);
    receive(view, visible, authorization());
    expect(view.state()).toBeNull();
    expect(view.ws.frames()).toEqual([focus(true, 0), action('dismiss')]);
    expect(view.onInsert).not.toHaveBeenCalled();
    expect(view.onRefused).not.toHaveBeenCalled();
  });

  it('ignores a valid authorization that was never requested', () => {
    const view = insertionView();
    receive(view, authorization());
    expect(view.state()).toEqual(visible);
    expect(view.onInsert).not.toHaveBeenCalled();
    expect(view.onRefused).not.toHaveBeenCalled();
  });

  it('cannot request the same advice again after its accepted insertion is refused', () => {
    const view = insertionView();
    actOnAdvice(view, 'insert');
    receive(view, finished, visible);
    actOnAdvice(view, 'insert', false);
    expect(view.ws.frames()).toEqual([focus(true, 0), action('insert')]);
    expect(view.onRefused).toHaveBeenCalledTimes(1);
  });

  it.each(['key', 'multiline\npaste'])('cancels an accepted insertion silently after input %j', data => {
    const view = insertionView();
    actOnAdvice(view, 'insert');
    type(view, data);
    expect(view.state()).toBeNull();
    receive(view, authorization(), finished);
    expect(view.ws.frames()).toEqual([focus(true, 0), action('insert'), focus(true, 1)]);
    expect(view.hook().inserting).toBe(false);
    expect(view.onInsert).not.toHaveBeenCalled();
    expect(view.onRefused).not.toHaveBeenCalled();
  });

  it.each([
    ['wrong generation', view => receive(view, authorization(visible.id, 1))],
    ['altered suggestion', view => receive(view, { ...visible, text: 'A different prompt.' })],
    ['a newer request', view => receive(view, pending)],
    ['finished without authorization', view => receive(view, finished)],
    ['loss of control', view => act(() => view.hook().control(false))],
    ['loss of pane eligibility', view => view.rerender({ eligible: false, onInsert: view.onInsert, onRefused: view.onRefused })],
    ['blur', () => blur()],
    ['document hidden', () => setVisibility('hidden')],
    ['focus changed before its event', () => { focused = false; }],
    ['visibility changed before its event', () => { visibility = 'hidden'; }],
    ['socket going away before its close event', view => { view.ws.readyState = 2; }],
    ['disconnect and reconnect', view => { act(() => view.hook().disconnected()); view.attach(); }],
  ])('refuses exactly once on %s between click and authorization', (_reason, invalidate) => {
    const view = insertionView();
    actOnAdvice(view, 'insert');
    invalidate(view);
    receive(view, authorization(), finished, authorization());
    expect(view.hook().inserting).toBe(false);
    expect(view.onInsert).not.toHaveBeenCalled();
    expect(view.onRefused).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['false', () => false],
    ['throwing', () => { throw new Error('paste not sent'); }],
  ])('refuses once when insertion ends by %s', (_outcome, paste) => {
    const view = insertionView();
    view.onInsert.mockImplementation(paste);
    actOnAdvice(view, 'insert');
    receive(view, authorization(), authorization(), finished);
    expect(view.onInsert).toHaveBeenCalledExactlyOnceWith(visible.text);
    expect(view.onRefused).toHaveBeenCalledTimes(1);
    expect(view.hook().inserting).toBe(false);
  });

  it('keeps action callbacks stable and uses the latest insertion and refusal handlers', () => {
    const view = insertionView();
    const { insert, dismiss, handleMessage } = view.hook();
    actOnAdvice(view, 'insert');
    const onInsert = vi.fn(() => false);
    const onRefused = vi.fn();
    view.rerender({ eligible: true, onInsert, onRefused });
    expect(view.hook()).toMatchObject({ insert, dismiss, handleMessage });
    receive(view, authorization());
    expect(onInsert).toHaveBeenCalledExactlyOnceWith(visible.text);
    expect(onRefused).toHaveBeenCalledTimes(1);
    expect(view.onInsert).not.toHaveBeenCalled();
    expect(view.onRefused).not.toHaveBeenCalled();
  });

  it.each([
    [{ id: 'private id' }, /id/],
    [{ inputGeneration: -1 }, /inputGeneration/],
    [{ text: 'private text' }, /Unexpected field/],
  ])('rejects malformed authorizations before consuming the accepted action %#', (fields, issue) => {
    const view = insertionView();
    actOnAdvice(view, 'insert');
    expect(() => receive(view, { ...authorization(), ...fields })).toThrow(issue);
    expect(view.hook().inserting).toBe(true);
    expect(view.onInsert).not.toHaveBeenCalled();
    receive(view, authorization());
    expect(view.onInsert).toHaveBeenCalledExactlyOnceWith(visible.text);
  });

  it('reports the focused pane once, whatever repeats', () => {
    const view = mount();
    act(() => view.hook().control(true));
    refocus();
    setVisibility('visible');
    view.rerender({ eligible: true });
    expect(view.ws.frames()).toEqual([focus(true, 0)]);
  });

  it.each([
    ['the pane is not eligible', { eligible: false }],
    ['another client controls the terminal', { controller: false }],
    ['the backend does not offer suggestions', { suggestions: false }],
    ['the backend is older and says nothing', { suggestions: 'unsaid' }],
  ])('sends nothing at all when %s', (_name, options) => {
    const view = mount(options);
    type(view);
    blur();
    refocus();
    expect(view.ws.send).not.toHaveBeenCalled();
  });

  it('sends nothing before the handshake', () => {
    const { result } = renderHook(() => usePromptSuggestions({ eligible: true }));
    const ws = socket();
    act(() => { result.current.bind(ws); result.current.control(true); });
    expect(ws.send).not.toHaveBeenCalled();
  });

  it.each([
    ['blur', () => blur(), () => refocus()],
    ['a hidden page', () => setVisibility('hidden'), () => setVisibility('visible')],
    ['a pane or tab switch', view => view.rerender({ eligible: false }), view => view.rerender({ eligible: true })],
  ])('reports %s but preserves the delivered suggestion until input', (_name, leave, back) => {
    const view = mount();
    receive(view, pending, visible);
    leave(view);
    expect(view.state()).toBe(visible);
    actOnAdvice(view, 'insert', false);
    receive(view, { ...visible, id: 'late' });
    expect(view.state()).toBe(visible);
    back(view);
    expect(view.ws.frames()).toEqual([focus(true, 0), focus(false, 0), focus(true, 0)]);
    expect(view.state()).toBe(visible);
    type(view);
    expect(view.state()).toBeNull();
  });

  it.each([withheld, failed, declined])('retains and locally dismisses $state without an insertion or a new request', reason => {
    const view = mount();
    receive(view, reason);
    blur();
    expect(view.state()).toBe(reason);
    refocus();
    expect(view.state()).toBe(reason);
    actOnAdvice(view, 'insert', false);
    actOnAdvice(view, 'dismiss');
    expect(view.state()).toBeNull();
    blur();
    refocus();
    receive(view, reason);
    expect(view.state()).toBeNull();
    expect(view.ws.frames().every(frame => frame.type === 'suggestion_focus')).toBe(true);
    type(view);
    receive(view, reason);
    expect(view.state()).toBe(reason);
  });

  it('dismisses a retained suggestion from its own inactive pane', () => {
    const view = insertionView();
    blur();
    actOnAdvice(view, 'dismiss');
    refocus();
    expect(view.state()).toBeNull();
    expect(view.ws.frames()).toEqual([focus(true, 0), focus(false, 0), action('dismiss'), focus(true, 0)]);
  });

  it.each([
    ['control lost', view => act(() => view.hook().control(false))],
    ['support lost', view => act(() => view.hook().session({ suggestions: false }))],
    ['socket closed', view => act(() => view.hook().disconnected())],
    ['server invalidation', view => receive(view, finished)],
    ['terminal no longer active', view => receive(view, { type: 'suggestion_state', state: 'inactive' })],
    ['new draft', view => type(view)],
  ])('forgets retained advice on %s even while blurred', (_name, expire) => {
    const view = insertionView();
    blur();
    expect(view.state()).toBe(visible);
    expire(view);
    expect(view.state()).toBeNull();
    refocus();
    actOnAdvice(view, 'insert', false);
  });

  it('still cancels pending messages on blur and ignores a late suggestion', () => {
    const view = mount();
    receive(view, pending);
    blur();
    expect(view.state()).toBeNull();
    refocus();
    receive(view, visible);
    expect(view.state()).toBeNull();
  });

  it('starts again on a new socket and never writes to the old one', () => {
    const view = mount();
    receive(view, pending);
    type(view);
    receive(view, pending);
    act(() => view.hook().disconnected());
    expect(view.state()).toBeNull();
    type(view);
    blur();
    refocus();
    const next = view.attach();
    expect(view.ws.frames()).toEqual([focus(true, 0), focus(true, 1)]);
    expect(next.frames()).toEqual([focus(true, 2)]);
  });

  it('counts one generation per burst; pending and visible each end it', () => {
    const view = mount();
    type(view, 'a');
    type(view, 'b');
    receive(view, withheld);
    type(view, 'c');
    receive(view, pending);
    type(view, 'd');
    type(view, 'e');
    receive(view, pending, visible);
    type(view, 'pasted text');
    expect(view.ws.frames()).toEqual([0, 1, 2, 3].map(generation => focus(true, generation)));
  });

  it.each([visible, withheld, failed, declined])('keeps $state on a click into the terminal after blur until typing', message => {
    const view = mount();
    receive(view, message);
    blur();
    refocus();
    type(view, '\x1b[<0;55;8M');
    type(view, '\x1b[<0;55;8m');
    expect(view.state()).toEqual(message);
    expect(view.ws.frames()).toEqual([focus(true, 0), focus(false, 0), focus(true, 0)]);
    type(view, '\x1b[<0;55;8mx');
    expect(view.state()).toBeNull();
    expect(view.ws.frames().at(-1)).toEqual(focus(true, 1));
  });

  it('keeps advice during pointer movement and terminal colour reports but clears it for real input', () => {
    const view = mount();
    receive(view, pending);
    type(view, '\x1b]10;rgb:1111/2222/3333\x1b\\');
    expect(view.state()).toEqual(pending);
    receive(view, visible);
    type(view, '\x1b[<35;55;8M');
    expect(view.state()).toEqual(visible);
    expect(view.ws.frames()).toEqual([focus(true, 0)]);
    type(view, '\x1b[<35;55;8Mx');
    expect(view.state()).toBeNull();
    expect(view.ws.frames()).toEqual([focus(true, 0), focus(true, 1)]);
  });

  it.each([
    '\x1b[<64;55;8M', '\x1b[<65;55;8M', '\x1b[<2;55;8M', '\x1b[<1;55;8M',
    '\x1b[I', '\x1b[12;34R', '\x1b[<64;55;8M\x1b[<65;55;8M',
  ])('keeps a visible suggestion through terminal report %j', data => {
    const view = insertionView();
    type(view, data);
    expect(view.state()).toEqual(visible);
    expect(view.ws.frames()).toEqual([focus(true, 0)]);
  });

  it('carries typing done without focus in the next report', () => {
    const view = mount({ controller: false });
    type(view);
    act(() => view.hook().control(true));
    expect(view.ws.frames()).toEqual([focus(true, 1)]);
  });

  it.each([[pending], [visible], [withheld], [failed], [declined]])('clears $state on the first input', message => {
    const view = mount();
    receive(view, message);
    expect(view.state()).toEqual(message);
    type(view);
    expect(view.state()).toBeNull();
  });

  it('ignores advice that was on its way when typing started, until a new request', () => {
    const view = mount();
    receive(view, pending);
    type(view);
    receive(view, visible);
    expect(view.state()).toBeNull();
    type(view);
    receive(view, pending, visible);
    expect(view.state()).toEqual(visible);
    expect(view.ws.frames()).toEqual([focus(true, 0), focus(true, 1)]);
  });

  it.each([
    [{ ...visible, text: 'private\nsentence' }],
    [{ ...visible, extra: 'private sentence' }],
    [{ type: 'suggestion_state', state: 'private sentence' }],
    [{ type: 'suggestion_state', state: 'failed', reason: 'missing_objective' }],
  ])('refuses malformed state %# without repeating it and keeps the last valid one', message => {
    const view = mount();
    receive(view, pending);
    let error;
    act(() => { try { view.hook().handleMessage(message); } catch (caught) { error = caught; } });
    expect(error).toBeInstanceOf(TypeError);
    expect(error.message).not.toContain('private');
    expect(view.state()).toEqual(pending);
  });

  it.each([['eligible', undefined], ['eligible', 'yes']])('requires %s to be a boolean', (_field, eligible) => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    expect(() => renderHook(() => usePromptSuggestions({ eligible }))).toThrow(/eligible/);
  });
  it('requires a socket, a boolean controller and a valid handshake field', () => {
    const { hook } = mount();
    expect(() => hook().bind(null)).toThrow(/socket/);
    expect(() => hook().control(undefined)).toThrow(/isController/);
    expect(() => hook().session({ suggestions: 'private' })).toThrow(/^(?!.*private).*suggestions/);
    expect(() => hook().userInput('')).toThrow(/data/);
  });

  it.each(['onInsert', 'onRefused'])('requires %s to be a function when supplied', field => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    expect(() => mount({ [field]: null })).toThrow(new RegExp(field));
  });

  it('survives a report that cannot be sent', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const view = mount();
    view.ws.send.mockImplementation(() => { throw new Error('closed'); });
    expect(() => type(view)).not.toThrow();
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it('keeps its callbacks and stops listening when it goes away', () => {
    const view = mount();
    const before = { ...view.hook() };
    receive(view, pending);
    for (const name of ['bind', 'session', 'control', 'disconnected', 'userInput', 'handleMessage']) expect(view.hook()[name]).toBe(before[name]);
    view.unmount();
    view.ws.send.mockClear();
    blur();
    expect(view.ws.send).not.toHaveBeenCalled();
  });
});

describe('usePromptSuggestions in the terminal', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    mocks.terms.length = 0;
    mocks.sockets.length = 0;
    mocks.toast.mockClear();
    vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
    vi.stubGlobal('WebSocket', class {
      static CONNECTING = 0; static OPEN = 1; static CLOSING = 2; static CLOSED = 3;
      constructor() { this.readyState = 1; this.send = vi.fn(); this.close = vi.fn(); mocks.sockets.push(this); }
    });
  });
  afterEach(() => { cleanup(); vi.useRealTimers(); vi.unstubAllGlobals(); });

  const say = (ws, message) => act(() => { ws.onmessage({ data: JSON.stringify(message) }); });
  const sent = (ws, ...types) => ws.send.mock.calls.map(([data]) => JSON.parse(data)).filter(message => types.includes(message.type));
  function open(props = {}) {
    const element = extra => <Terminal sessionId="demo-1" cwd="/srv/app" isVisible isActivePane {...props} {...extra} />;
    const view = render(element());
    act(() => vi.advanceTimersByTime(60));
    const [ws] = mocks.sockets;
    act(() => ws.onopen());
    say(ws, { type: 'session', attachmentId: 'mine', controllerId: 'mine', controlRevision: 1, cols: 120, rows: 30, suggestions: true, historyGuaranteed: true, existing: false });
    say(ws, { type: 'attachment_ready' });
    return { ws, term: mocks.terms[0], change: extra => view.rerender(element(extra)) };
  }

  it('sends the key first, then the new generation, and leaves protocol replies out', () => {
    const { ws, term } = open();
    say(ws, pending);
    act(() => { term.type('\x1b[?1;2c'); term.type('l'); term.type('s'); });
    expect(sent(ws, 'suggestion_focus', 'input')).toEqual([
      focus(true, 0),
      { type: 'input', data: 'l', controlRevision: 1 }, focus(true, 1),
      { type: 'input', data: 's', controlRevision: 1 },
    ]);
  });

  it.each([['isActivePane'], ['isVisible']])('stops when %s is lost', name => {
    const { ws, change: set } = open();
    set({ [name]: false });
    expect(sent(ws, 'suggestion_focus')).toEqual([focus(true, 0), focus(false, 0)]);
  });

  it.each([['readOnly'], ['mobile']])('never reports a %s terminal', name => {
    expect(sent(open({ [name]: true }).ws, 'suggestion_focus')).toEqual([]);
  });

  it('follows control and never claims it', () => {
    const { ws } = open();
    say(ws, { type: 'control_state', requestId: null, controllerId: 'other', controlRevision: 2, cols: 120, rows: 30 });
    expect(sent(ws, 'suggestion_focus', 'claim_control')).toEqual([focus(true, 0), focus(false, 0)]);
  });

  it('treats a malformed state as an invalid response', () => {
    const { ws } = open();
    say(ws, { type: 'suggestion_state', state: 'private sentence' });
    expect(ws.close).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(mocks.toast.mock.calls)).not.toContain('private');
  });
});
