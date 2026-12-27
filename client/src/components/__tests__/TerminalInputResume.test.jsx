import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, fireEvent, act } from '@testing-library/react';
import React from 'react';

/**
 * Tests for terminal input resume after visibility changes and reconnection.
 *
 * Validates:
 * - Input works when WS is open and no resume in flight
 * - Input is buffered when WS is not open, flushed on connect
 * - Terminal is focused on visibility change to visible
 */

// --- Hoisted mock state ---

const mocks = vi.hoisted(() => ({
  ws: null,
  term: null,
  toast: vi.fn(),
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
  class MockFitAddon { fit() {} proposeDimensions() { return {cols:80,rows:24}; } }
  return { FitAddon: MockFitAddon };
});

vi.mock('@xterm/addon-web-links', () => {
  class MockWebLinksAddon {}
  return { WebLinksAddon: MockWebLinksAddon };
});

vi.mock('../../utils/terminalResume', () => ({
  shouldResumeFromSessionHandshake: (msg, inFlight) =>
    !inFlight && msg?.type === 'session' && msg.existing === true,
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
 ws.onmessage?.({data: JSON.stringify({attachmentId:'a',controllerId:'a',controlRevision:1,cols:120,rows:30,...message})});
 ws.onmessage?.({data:JSON.stringify({type:'attachment_ready'})});
}


// --- Tests ---

describe('Terminal input resume after refocus', () => {
  let visibilityState;
  let visibilityHandler;
  let windowFocusHandler;
  let pageShowHandler;
  let wsInstances;

  beforeEach(() => {
    vi.useFakeTimers();
    mocks.toast.mockClear();
    mocks.ws = null;
    mocks.term = null;
    wsInstances = [];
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
        wsInstances.push(this);
      }
    }
    WsMock.CONNECTING = 0;
    WsMock.OPEN = 1;
    WsMock.CLOSING = 2;
    WsMock.CLOSED = 3;
    global.WebSocket = WsMock;

    visibilityState = 'visible';
    vi.spyOn(document, 'hasFocus').mockReturnValue(true);
    Object.defineProperty(document, 'visibilityState', {
      get: () => visibilityState,
      configurable: true,
    });

    visibilityHandler = null;
    windowFocusHandler = null;
    pageShowHandler = null;
    vi.spyOn(document, 'addEventListener').mockImplementation((event, cb) => {
      if (event === 'visibilitychange') visibilityHandler = cb;
    });
    vi.spyOn(document, 'removeEventListener').mockImplementation(() => {});
    vi.spyOn(window, 'addEventListener').mockImplementation((event, cb) => {
      if (event === 'focus') windowFocusHandler = cb;
      if (event === 'pageshow') pageShowHandler = cb;
    });
    vi.spyOn(window, 'removeEventListener').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('sends input directly when WS is open and no resume in flight', () => {
    render(<Terminal sessionId="s1" cwd="/tmp" isVisible={true} />);
    vi.advanceTimersByTime(16);

    mocks.ws.readyState = 1;
    mocks.ws.onopen?.();
    sessionMessage(mocks.ws, { type: 'session', sessionId: 's1', existing: false });
    mocks.ws.send.mockClear();

    const onDataCb = mocks.term.onData.mock.calls[0]?.[0];
    onDataCb?.('test input');

    expect(mocks.ws.send).toHaveBeenCalledWith(
      JSON.stringify({ type: 'input', data: 'test input', controlRevision: 1 })
    );
  });

  it('rejects removed workflow_error messages without changing locks or showing a toast', () => {
    render(<Terminal sessionId="removed-error" cwd="/tmp" isVisible />);
    vi.advanceTimersByTime(16);
    mocks.ws.onmessage?.({ data: JSON.stringify({ type: 'workflow_error', requestId: null, message: 'Old control error' }) });
    expect(mocks.toast).not.toHaveBeenCalled();
    expect(mocks.ws.close).not.toHaveBeenCalled();
  });

  it.each(['paste', 'drop'])('refuses file %s during a pipeline run with run-specific feedback', event => {
    const { container } = render(<Terminal sessionId="pipeline-files" cwd="/tmp" isVisible />);
    vi.advanceTimersByTime(16);
    mocks.ws.onmessage?.({ data: JSON.stringify({ type: 'workflow_state', requestId: null, state: { status: 'running', active: true, error: null, requestId: 'run-1' } }) });
    const files = [new File(['data'], 'demo.txt', { type: 'text/plain' })];
    const target = container.querySelector('[title^="Hold Option"]');
    if (event === 'paste') fireEvent.paste(target, { clipboardData: { files } });
    else fireEvent.drop(target, { dataTransfer: { files } });
    expect(mocks.toast).toHaveBeenCalledWith({ type: 'warning', message: 'A workflow run is using this terminal. Stop the run before pasting files.' });
  });

  it('blocks typing while a workflow resets the terminal and restores it after the run stops', () => {
    render(<Terminal sessionId="workflow-input" cwd="/tmp" isVisible={true} />);
    vi.advanceTimersByTime(16);
    mocks.ws.readyState = 1;
    mocks.ws.onopen?.();
    sessionMessage(mocks.ws, { type: 'session', sessionId: 'workflow-input', existing: false });
    mocks.ws.send.mockClear();
    const onData = mocks.term.onData.mock.calls[0][0];
    mocks.ws.onmessage?.({ data: JSON.stringify({ type: 'workflow_state', requestId: null, state: { status: 'resetting', active: true, error: null, requestId: 'run-1' } }) });
    onData('must not reach the agent');
    expect(mocks.ws.send).not.toHaveBeenCalled();
    mocks.ws.onmessage?.({ data: JSON.stringify({ type: 'workflow_state', requestId: null, state: { status: 'stopped', active: false, error: null, requestId: 'run-1' } }) });
    onData('manual input');
    expect(mocks.ws.send).toHaveBeenCalledWith(JSON.stringify({ type: 'input', data: 'manual input', controlRevision: 1 }));
  });

  it('discards pre-handshake typing when reconnect restores a running workflow', () => {
    render(<Terminal sessionId="workflow-reconnect" cwd="/tmp" isVisible={true} />);
    vi.advanceTimersByTime(16);
    const onData = mocks.term.onData.mock.calls[0][0];
    onData('stale typing');
    mocks.ws.readyState = 1;
    mocks.ws.onopen?.();
    mocks.ws.onmessage?.({ data: JSON.stringify({ type: 'workflow_state', requestId: null, state: { status: 'running', active: true, error: null, requestId: 'run-1' } }) });
    sessionMessage(mocks.ws, { type: 'session', sessionId: 'workflow-reconnect', existing: false });
    expect(mocks.ws.send.mock.calls.map(([raw]) => JSON.parse(raw)).filter(msg => msg.type === 'input')).toEqual([]);
  });

  it('does not leave input blocked when a mount-time resume is lost before remote attach completes', () => {
    // Remote attach awaits SSH before registering message handlers. The
    // mount-time isVisible recovery still fires at 50ms. A resume sent in that
    // window is dropped server-side, and if resumeInFlight stays true, typing
    // is silently gated until remount — the "can't type until navigate away"
    // bug on first open of a remote terminal.
    render(<Terminal sessionId="remote-1" cwd="/tmp" isVisible={true} />);
    vi.advanceTimersByTime(16);

    mocks.ws.readyState = 1;
    mocks.ws.onopen?.();
    mocks.ws.send.mockClear();

    // Mount-time visibility recovery fires before the remote handshake.
    // Resume must not be sent yet — there is no handler on the server.
    vi.advanceTimersByTime(50);
    const resumeSends = mocks.ws.send.mock.calls.filter(([arg]) =>
      typeof arg === 'string' && arg.includes('"type":"resume"')
    );
    expect(resumeSends).toHaveLength(0);
    mocks.ws.send.mockClear();

    // Attach finally completes: brand-new remote session, no snapshot, no replay.
    sessionMessage(mocks.ws, {
        type: 'session',
        sessionId: 'remote-1',
        existing: false,
        snapshotWindowLines: 10000,
      });

    const onDataCb = mocks.term.onData.mock.calls[0]?.[0];
    onDataCb?.('ls\r');

    expect(mocks.ws.send).toHaveBeenCalledWith(
      JSON.stringify({ type: 'input', data: 'ls\r', controlRevision: 1 })
    );
  });

  it('clears a stale resume gate when the session handshake arrives without a replay', () => {
    // Defense in depth: if resumeInFlight was set somehow before the handshake
    // (e.g. older client path), the session message must clear it so a fresh
    // remote attach without snapshot/replay does not leave typing blocked.
    render(<Terminal sessionId="remote-2" cwd="/tmp" isVisible={true} />);
    vi.advanceTimersByTime(16);

    mocks.ws.readyState = 1;
    mocks.ws.onopen?.();

    // Force the stuck-gate condition the remote race used to leave behind.
    const onDataCb = mocks.term.onData.mock.calls[0]?.[0];
    // Trigger requestResume via the public recovery path after faking readiness
    // by sending a session, then re-arming the gate as if a later resume was lost.
    sessionMessage(mocks.ws, { type: 'session', sessionId: 'remote-2', existing: true });
    // existing:true without snapshotWindowLines requests resume; drop the replay
    // so the gate stays true — then a second session (or the same late handshake
    // path) must clear it. Simulate lost-replay by never sending replay, then
    // deliver a fresh new-session handshake that should unblock input.
    mocks.ws.send.mockClear();
    onDataCb?.('blocked');
    // Still gated by the in-flight resume from the existing handshake.
    expect(
      mocks.ws.send.mock.calls.filter(([arg]) => typeof arg === 'string' && arg.includes('"type":"input"'))
    ).toHaveLength(0);

    sessionMessage(mocks.ws, {
        type: 'session',
        sessionId: 'remote-2',
        existing: false,
        snapshotWindowLines: 10000,
      });
    mocks.ws.send.mockClear();

    onDataCb?.('ls\r');
    expect(mocks.ws.send).toHaveBeenCalledWith(
      JSON.stringify({ type: 'input', data: 'ls\r', controlRevision: 1 })
    );
  });

  it.each(['y', '\r', '\x1b[<0;10;20M', '\x1b[<0;10;20m'])('forwards approval input %j during a running workflow, but not reset', data => {
    render(<Terminal sessionId="approval" cwd="/tmp" isVisible={true} />);
    vi.advanceTimersByTime(16);
    mocks.ws.readyState = 1;
    mocks.ws.onopen?.();
    sessionMessage(mocks.ws, { type: 'session', sessionId: 'approval', existing: false });
    const changeState = status => mocks.ws.onmessage({ data: JSON.stringify({
      type: 'workflow_state', requestId: null,
      state: { status, active: true, error: null, requestId: 'run-1' },
    }) });
    changeState('running');
    mocks.ws.send.mockClear();
    const onData = mocks.term.onData.mock.calls[0][0];
    onData(data);
    expect(mocks.ws.send).toHaveBeenCalledWith(JSON.stringify({ type: 'input', data, controlRevision: 1 }));
    changeState('resetting');
    mocks.ws.send.mockClear();
    onData(data);
    expect(mocks.ws.send).not.toHaveBeenCalled();
  });

  it('discards input before attachment instead of replaying commands after reconnect', () => {
    render(<Terminal sessionId="s2" cwd="/tmp" isVisible={true} />);
    vi.advanceTimersByTime(16);

    // WS still connecting (readyState = 0)
    const onDataCb = mocks.term.onData.mock.calls[0]?.[0];
    onDataCb?.('buffered 1');

    expect(mocks.ws.send).not.toHaveBeenCalled();

    // Socket open is NOT enough: a remote attach registers its server-side
    // message handlers only after SSH round-trips, so input flushed at onopen
    // would be silently dropped. It must stay buffered.
    mocks.ws.readyState = 1;
    mocks.ws.onopen?.();
    onDataCb?.('buffered 2');
    expect(
      mocks.ws.send.mock.calls.filter(([arg]) => arg.includes('"type":"input"'))
    ).toHaveLength(0);

    // The session handshake proves handlers are registered — flush now.
    sessionMessage(mocks.ws, { type: 'session', sessionId: 's2', existing: false });

    const inputSends = mocks.ws.send.mock.calls
      .map(([arg]) => arg)
      .filter(arg => arg.includes('"type":"input"'));
    expect(inputSends).toEqual([]);
  });

  it('focuses terminal on visibility change to visible', () => {
    render(<Terminal sessionId="s3" cwd="/tmp" isVisible={true} />);
    vi.advanceTimersByTime(16);

    mocks.ws.readyState = 1;
    mocks.ws.onopen?.();
    sessionMessage(mocks.ws, { type: 'session', sessionId: 's3', existing: false });

    mocks.term.focus.mockClear();

    // visibilityHandler must have been captured by the spy
    expect(visibilityHandler).not.toBeNull();

    // Hide then show
    visibilityState = 'hidden';
    visibilityHandler?.();
    visibilityState = 'visible';
    visibilityHandler?.();

    // Advance past the 50ms setTimeout in visibility handler
    vi.advanceTimersByTime(100);

    expect(mocks.term.focus).toHaveBeenCalled();
  });

  it('re-syncs terminal layout when the browser window regains focus without a visibility change', () => {
    render(<Terminal sessionId="s-focus" cwd="/tmp" isVisible={true} />);
    vi.advanceTimersByTime(16);

    mocks.ws.readyState = 1;
    mocks.ws.onopen?.();
    sessionMessage(mocks.ws, { type: 'session', sessionId: 's-focus', existing: false });
    mocks.ws.send.mockClear();
    mocks.term.focus.mockClear();

    expect(windowFocusHandler).not.toBeNull();

    windowFocusHandler?.();
    vi.advanceTimersByTime(100);

    expect(mocks.term.focus).toHaveBeenCalled();
    expect(mocks.ws.send).toHaveBeenCalledWith(JSON.stringify({ type: 'resize', cols: 120, rows: 30, controlRevision: 1 }));
    expect(mocks.ws.send).toHaveBeenCalledWith(JSON.stringify({ type: 'resume', lastSeenSeq: 0 }));
  });

  it('re-syncs terminal layout after pageshow restores the app shell', () => {
    render(<Terminal sessionId="s-pageshow" cwd="/tmp" isVisible={true} />);
    vi.advanceTimersByTime(16);

    mocks.ws.readyState = 1;
    mocks.ws.onopen?.();
    sessionMessage(mocks.ws, { type: 'session', sessionId: 's-pageshow', existing: false });
    mocks.ws.send.mockClear();
    mocks.term.focus.mockClear();

    expect(pageShowHandler).not.toBeNull();

    pageShowHandler?.({ persisted: true });
    vi.advanceTimersByTime(100);

    expect(mocks.term.focus).toHaveBeenCalled();
    expect(mocks.ws.send).toHaveBeenCalledWith(JSON.stringify({ type: 'resize', cols: 120, rows: 30, controlRevision: 1 }));
    expect(mocks.ws.send).toHaveBeenCalledWith(JSON.stringify({ type: 'resume', lastSeenSeq: 0 }));
  });

  it('drops focus tracking protocol replies instead of forwarding them to the PTY', () => {
    render(<Terminal sessionId="s4" cwd="/tmp" isVisible={true} />);
    vi.advanceTimersByTime(16);

    mocks.ws.readyState = 1;
    mocks.ws.onopen?.();
    sessionMessage(mocks.ws, { type: 'session', sessionId: 's4', existing: false });
    mocks.ws.send.mockClear();

    const onDataCb = mocks.term.onData.mock.calls[0]?.[0];
    onDataCb?.('\x1b[I');
    onDataCb?.('\x1b[O');

    const inputSends = mocks.ws.send.mock.calls.filter(([arg]) => arg.includes('"type":"input"'));
    expect(inputSends).toHaveLength(0);
  });

  it('does not reconnect when the server closes the socket for session takeover', () => {
    render(<Terminal sessionId="s5" cwd="/tmp" isVisible={true} />);
    vi.advanceTimersByTime(16);

    expect(wsInstances).toHaveLength(1);

    mocks.ws.readyState = 1;
    mocks.ws.onopen?.();
    mocks.ws.onclose?.({ code: 4001, reason: 'session_taken_over' });

    vi.advanceTimersByTime(2000);

    expect(wsInstances).toHaveLength(1);
  });

  it('does not reconnect when the server closes the socket for intentional session deletion', () => {
    render(<Terminal sessionId="s6" cwd="/tmp" isVisible={true} />);
    vi.advanceTimersByTime(16);

    expect(wsInstances).toHaveLength(1);

    mocks.ws.readyState = 1;
    mocks.ws.onopen?.();
    mocks.ws.onclose?.({ code: 4002, reason: 'session_deleted' });

    vi.advanceTimersByTime(2000);

    expect(wsInstances).toHaveLength(1);
  });

  it('does not recreate the socket when runtimeType metadata arrives after the terminal is already mounted', () => {
    const { rerender } = render(
      <Terminal sessionId="s7" cwd="/tmp" isVisible={true} runtimeType="pty" />
    );
    vi.advanceTimersByTime(16);

    expect(wsInstances).toHaveLength(1);

    mocks.ws.readyState = 1;
    mocks.ws.onopen?.();
    sessionMessage(mocks.ws, { type: 'session', sessionId: 's7', existing: false });

    rerender(<Terminal sessionId="s7" cwd="/tmp" isVisible={true} runtimeType="tmux" />);
    vi.advanceTimersByTime(16);

    expect(wsInstances).toHaveLength(1);
  });

  it('keeps redraw as a non-destructive local viewport sync', () => {
    const terminalRef = React.createRef();
    render(<Terminal ref={terminalRef} sessionId="s8" cwd="/tmp" isVisible={true} runtimeType="tmux" />);
    vi.advanceTimersByTime(16);

    mocks.ws.readyState = 1;
    mocks.ws.onopen?.();
    sessionMessage(mocks.ws, {type:'session',sessionId:'s8',existing:false});
    mocks.ws.send.mockClear();

    terminalRef.current?.redraw();

    expect(mocks.ws.send).toHaveBeenCalledWith(JSON.stringify({ type: 'resize', cols: 120, rows: 30, controlRevision: 1 }));
    expect(mocks.ws.send).toHaveBeenCalledWith(JSON.stringify({ type: 'recovery_action', action: 'redraw' }));
    expect(mocks.ws.send).not.toHaveBeenCalledWith(JSON.stringify({ type: 'rehydrate' }));
  });
  it('waits for xterm parsing before an explicit opening claims control',()=>{
    render(<Terminal sessionId="ready" cwd="/tmp" isVisible claimOnOpen/>);vi.advanceTimersByTime(16);
    mocks.ws.readyState=1;mocks.ws.onopen();
    mocks.ws.onmessage({data:JSON.stringify({type:'session',attachmentId:'a',controllerId:null,controlRevision:0,cols:120,rows:30,existing:false,incarnationId:'inc'})});
    let drained; mocks.term.write.mockImplementation((data,callback)=>{if(callback)drained=callback;});
    mocks.term.reset=vi.fn();
    mocks.ws.onmessage({data:JSON.stringify({type:'snapshot',data:'old grid',lastSeq:0})});
    mocks.ws.onmessage({data:JSON.stringify({type:'attachment_ready'})});
    expect(mocks.ws.send.mock.calls.map(([raw])=>JSON.parse(raw)).filter(x=>x.type==='claim_control')).toEqual([]);
    expect(drained).toBeTypeOf('function');drained();
    expect(mocks.ws.send.mock.calls.map(([raw])=>JSON.parse(raw)).filter(x=>x.type==='claim_control')).toHaveLength(1);
  });

  it.each([true,false])('submits composer using xterm paste semantics, bracketed=%s',bracketed=>{
    const ref=React.createRef();render(<Terminal ref={ref} sessionId="composer" cwd="/tmp" isVisible/>);vi.advanceTimersByTime(16);
    mocks.ws.readyState=1;mocks.ws.onopen();sessionMessage(mocks.ws,{type:'session',existing:false});mocks.ws.send.mockClear();
    mocks.term.paste=vi.fn(text=>mocks.term.onData.mock.calls[0][0]((bracketed?'\x1b[200~':'')+text.replace(/\n/g,'\r')+(bracketed?'\x1b[201~':'')));
    const sent=vi.fn();expect(ref.current.sendComposer('one\ntwo',sent)).toBe(true);
    expect(mocks.term.paste).toHaveBeenCalledWith('one\ntwo');
    expect(mocks.ws.send).toHaveBeenCalledExactlyOnceWith(JSON.stringify({type:'input',data:(bracketed?'\x1b[200~one\rtwo\x1b[201~':'one\rtwo')+'\r',controlRevision:1}));
    expect(sent).toHaveBeenCalledOnce();
  });

  it.each([true,false])('refuses a suggestion while a resume is unanswered, and pastes it otherwise, resuming=%s',resuming=>{
    const {getByRole}=render(<Terminal sessionId="advice" cwd="/tmp" isVisible/>);act(()=>vi.advanceTimersByTime(16));
    mocks.term.paste=vi.fn(text=>mocks.term.onData.mock.calls[0][0](text));
    const receive=message=>act(()=>mocks.ws.onmessage({data:JSON.stringify(message)}));
    mocks.ws.readyState=1;act(()=>{mocks.ws.onopen();sessionMessage(mocks.ws,{type:'session',existing:false,suggestions:true});});
    receive({type:'suggestion_state',state:'visible',id:'advice-1',text:'Run the tests.'});
    fireEvent.click(getByRole('button',{name:/^Insert/}));
    if(resuming)act(()=>sessionMessage(mocks.ws,{type:'session',existing:true,suggestions:true}));
    receive({type:'suggestion_insert',id:'advice-1',inputGeneration:0});
    if(resuming)receive({type:'replay',chunks:[]});
    expect(mocks.ws.send.mock.calls.map(([raw])=>JSON.parse(raw)).filter(x=>x.type==='input'))
      .toEqual(resuming?[]:[{type:'input',data:'Run the tests.',controlRevision:1}]);
  });

});
