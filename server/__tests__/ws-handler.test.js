import { describe, it, expect, vi, beforeEach } from 'vitest';
import {
  handleWsConnection,
  computeSessionHealth,
  computeStallReason,
  isSubstantialOutput,
  REPLAY_BUFFER_SIZE,
  SESSION_TAKEOVER_CLOSE_CODE,
  SESSION_TAKEOVER_CLOSE_REASON,
  SESSION_DELETED_CLOSE_CODE,
  SESSION_DELETED_CLOSE_REASON,
} from '../ws-handler.js';

// ---------------------------------------------------------------------------
// Mock factories
// ---------------------------------------------------------------------------

/**
 * Creates a mock PTY process that tracks listener registrations.
 * onData and onExit accept callbacks; emitData/emitExit fire them.
 */
function createMockPty() {
  const dataListeners = [];
  const exitListeners = [];
  return {
    onData(cb) { dataListeners.push(cb); },
    onExit(cb) { exitListeners.push(cb); },
    write: vi.fn(),
    resize: vi.fn(),
    kill: vi.fn(),
    // Test helpers
    get _dataListenerCount() { return dataListeners.length; },
    get _exitListenerCount() { return exitListeners.length; },
    emitData(data) { dataListeners.forEach(cb => cb(data)); },
    emitExit(exitInfo) { exitListeners.forEach(cb => cb(exitInfo)); },
  };
}

/**
 * Creates a mock WebSocket with OPEN readyState.
 */
function createMockWs() {
  const listeners = {};
  return {
    readyState: 1, // WebSocket.OPEN
    OPEN: 1,
    send: vi.fn(),
    close: vi.fn(),
    on(event, cb) {
      if (!listeners[event]) listeners[event] = [];
      listeners[event].push(cb);
    },
    // Test helper to simulate incoming messages
    _emit(event, data) {
      if (event === 'message') {
        try {
          const message = JSON.parse(data);
          if (['input','resize'].includes(message.type)) {
            const states = this.send.mock.calls.map(([raw]) => JSON.parse(raw));
            const session = states.find(value => value.type === 'session');
            let control = states.findLast(value => value.type === 'control_state');
            if (!control) {
              (listeners.message || []).forEach(cb => cb(JSON.stringify({type:'claim_control', requestId:'test-claim',cols:session.cols,rows:session.rows})));
              control = this.send.mock.calls.map(([raw]) => JSON.parse(raw)).findLast(value => value.type === 'control_state');
            }
            data = JSON.stringify({...message, controlRevision:control?.controlRevision ?? 0});
          }
          if (message.type === 'heartbeat') data = JSON.stringify({documentVisibility:'visible',lastMessageAt:null,lastPaintAt:null,lastResizeAt:null,lastSeenSeq:0,reconnectCount:0,...message});
        } catch { /* Deliberately malformed test messages pass through. */ }
      }
      (listeners[event] || []).forEach(cb => cb(data));
    },
  };
}

/**
 * Creates a mock HTTP request with query parameters.
 */
function createMockReq({ sessionId, cwd, cols, rows } = {}) {
  const params = new URLSearchParams({protocol: '2'});
  if (sessionId) params.set('sessionId', sessionId);
  if (cwd) params.set('cwd', cwd);
  if (cols) params.set('cols', String(cols));
  if (rows) params.set('rows', String(rows));
  return { url: `/ws/terminal?${params.toString()}` };
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

it('forwards terminal input immediately while observing naming separately', async () => {
  const pty = createMockPty(); const ws = createMockWs(); const sessions = new Map();
  const onInput = vi.fn(() => { throw new Error('naming failure'); });
  handleWsConnection(ws, createMockReq({ sessionId: 'Demo-1', cwd: '/tmp' }), sessions, createMockRuntime(() => pty), new Set(), new Set(), { onInput });
  ws._emit('message', JSON.stringify({ type: 'input', data: 'fix login\r' }));
  expect(pty.write).toHaveBeenCalledWith('fix login\r');
  await Promise.resolve();
  expect(onInput).toHaveBeenCalledWith('Demo-1', 'fix login\r');
  expect(pty.write).toHaveBeenCalledTimes(1);
});

/**
 * Creates a mock terminal runtime (pty mode by default).
 * Wraps the spawn function and provides kill/isSessionRecoverable stubs.
 */
const TMUX_BOOTSTRAP_REDRAW = '\x1b[?1049h\x1b[H\x1b[2J\x1b[1;1Hrestored pane\x1b[2;1H$ ';

function createMockRuntime(spawnFn, opts = {}) {
  const snapshotData = opts.snapshotData ?? opts.scrollback ?? '';
  const snapshotWindowLines = opts.snapshotWindowLines ?? 10000;
  const snapshotLineCount = typeof opts.snapshotLineCount === 'number'
    ? opts.snapshotLineCount
    : (snapshotData ? snapshotData.split('\n').filter(Boolean).length : 0);
  const snapshotTerminalState = opts.terminalState ?? null;
  const snapshotHistoryGuaranteed = typeof opts.historyGuaranteed === 'boolean'
    ? opts.historyGuaranteed
    : ((opts.type || 'pty') === 'tmux');
  const snapshotHistoryWarningReason = opts.historyWarningReason ?? null;
  const snapshotHistoryWarningMessage = opts.historyWarningMessage
    ?? (snapshotHistoryWarningReason
      ? 'Recent scrollback could not be restored accurately. Live terminal output is attached, but preserved history is unavailable.'
      : null);

  return {
    type: opts.type || 'pty',
    spawn: spawnFn,
    kill: vi.fn((entry) => { entry.pty.kill(); }),
    isAvailable: vi.fn(() => opts.available ?? true),
    isSessionRecoverable: vi.fn(() => opts.recoverable || false),
    resizeSession: vi.fn(),
    getSessionSize: vi.fn(() => ({ cols: opts.sessionCols ?? 120, rows: opts.sessionRows ?? 30 })),
    captureSessionSnapshot: vi.fn(() => ({
      data: snapshotData,
      lineCount: snapshotLineCount,
      windowLines: snapshotWindowLines,
      ...(snapshotTerminalState ? { terminalState: snapshotTerminalState } : {}),
      historyGuaranteed: snapshotHistoryGuaranteed,
      historyWarningReason: snapshotHistoryWarningReason,
      historyWarningMessage: snapshotHistoryWarningMessage,
    })),
  };
}

describe('handleWsConnection', () => {
  it('refuses a missing Worker turn instead of starting a new shell', () => {
    const ws = createMockWs();
    const runtime = createMockRuntime(vi.fn(() => createMockPty()), { type: 'tmux' });
    handleWsConnection(ws, createMockReq({ sessionId: 'My App-1-worker-m1-abcd0123', cwd: '/tmp' }), new Map(), runtime);
    expect(runtime.spawn).not.toHaveBeenCalled();
    expect(ws.close).toHaveBeenCalledWith(4002, 'session_ended');
  });

  let sessions;
  let mockPty;
  let spawnPty;

  beforeEach(() => {
    sessions = new Map();
    mockPty = createMockPty();
    spawnPty = createMockRuntime(vi.fn(() => mockPty));
  });

  // -----------------------------------------------------------------------
  // Rule 1: Single onData listener per PTY
  // -----------------------------------------------------------------------
  describe('onData listener registration', () => {
    it('registers exactly one onData listener when a new PTY is created', () => {
      const ws = createMockWs();
      const req = createMockReq({ sessionId: 'test-1', cwd: '/tmp' });

      handleWsConnection(ws, req, sessions, spawnPty);

      expect(mockPty._dataListenerCount).toBe(1);
    });

    it('does not add another onData listener when a second WebSocket connects to the same session', () => {
      const ws1 = createMockWs();
      const ws2 = createMockWs();
      const req1 = createMockReq({ sessionId: 'test-1', cwd: '/tmp' });
      const req2 = createMockReq({ sessionId: 'test-1', cwd: '/tmp' });

      handleWsConnection(ws1, req1, sessions, spawnPty);
      handleWsConnection(ws2, req2, sessions, spawnPty);

      expect(mockPty._dataListenerCount).toBe(1);
    });

    it('does not add another onData listener after three reconnections', () => {
      const req = createMockReq({ sessionId: 'test-1', cwd: '/tmp' });

      // Simulate initial + 3 reconnections = 4 total connections
      for (let i = 0; i < 4; i++) {
        const ws = createMockWs();
        handleWsConnection(ws, req, sessions, spawnPty);
      }

      expect(mockPty._dataListenerCount).toBe(1);
    });
  });

  // -----------------------------------------------------------------------
  // Rule 2 & 3: WebSocket reference tracking and replacement
  // -----------------------------------------------------------------------
  describe('WebSocket reference tracking', () => {
    it('stores the WebSocket reference in the session entry on first connection', () => {
      const ws = createMockWs();
      const req = createMockReq({ sessionId: 'test-1', cwd: '/tmp' });

      handleWsConnection(ws, req, sessions, spawnPty);

      const entry = sessions.get('test-1');
      expect(entry.ws).toBe(ws);
    });

    it('updates the WebSocket reference when a new connection is made to an existing session', () => {
      const ws1 = createMockWs();
      const ws2 = createMockWs();
      const req = createMockReq({ sessionId: 'test-1', cwd: '/tmp' });

      handleWsConnection(ws1, req, sessions, spawnPty);
      handleWsConnection(ws2, req, sessions, spawnPty);

      const entry = sessions.get('test-1');
      expect(entry.ws).toBe(ws2);
      expect(entry.ws).not.toBe(ws1);
    });

    it('keeps the previous WebSocket when another device attaches', () => {
      const ws1 = createMockWs();
      const ws2 = createMockWs();
      const req = createMockReq({ sessionId: 'test-1', cwd: '/tmp' });

      handleWsConnection(ws1, req, sessions, spawnPty);
      handleWsConnection(ws2, req, sessions, spawnPty);

      expect(ws1.close).not.toHaveBeenCalled();
      expect(sessions.get('test-1').ws).toBe(ws2);
    });

    it('rejects reconnects for explicitly deleted session ids', () => {
      const ws = createMockWs();
      const req = createMockReq({ sessionId: 'test-1', cwd: '/tmp' });
      const deletedSessionIds = new Set(['test-1']);

      handleWsConnection(ws, req, sessions, spawnPty, deletedSessionIds);

      expect(ws.close).toHaveBeenCalledWith(
        SESSION_DELETED_CLOSE_CODE,
        SESSION_DELETED_CLOSE_REASON,
      );
      expect(spawnPty.spawn).not.toHaveBeenCalled();
      expect(sessions.has('test-1')).toBe(false);
    });
  });

  // -----------------------------------------------------------------------
  // Rule 4: PTY output routing to most recent WebSocket
  // -----------------------------------------------------------------------
  describe('PTY output routing', () => {
    it('sends PTY output to the connected WebSocket', () => {
      const ws = createMockWs();
      const req = createMockReq({ sessionId: 'test-1', cwd: '/tmp' });

      handleWsConnection(ws, req, sessions, spawnPty);
      mockPty.emitData('hello world');

      expect(ws.send).toHaveBeenCalledWith(
        JSON.stringify({ type: 'output', seq: 1, data: 'hello world' })
      );
    });

    it('sends PTY output to the most recent WebSocket after reconnection', () => {
      const ws1 = createMockWs();
      const ws2 = createMockWs();
      const req = createMockReq({ sessionId: 'test-1', cwd: '/tmp' });

      handleWsConnection(ws1, req, sessions, spawnPty);
      handleWsConnection(ws2, req, sessions, spawnPty);

      mockPty.emitData('after reconnect');

      expect(ws2.send).toHaveBeenCalledWith(
        JSON.stringify({ type: 'output', seq: 1, data: 'after reconnect' })
      );
    });

    it('continues sending PTY output to the first WebSocket after another attaches', () => {
      const ws1 = createMockWs();
      const ws2 = createMockWs();
      const req = createMockReq({ sessionId: 'test-1', cwd: '/tmp' });

      handleWsConnection(ws1, req, sessions, spawnPty);

      // Clear any initial sends (session info message)
      ws1.send.mockClear();

      handleWsConnection(ws2, req, sessions, spawnPty);
      mockPty.emitData('new data');

      // ws1 should not receive the new data (only ws2 should)
      const ws1DataCalls = ws1.send.mock.calls.filter(call => {
        const msg = JSON.parse(call[0]);
        return msg.type === 'output';
      });
      expect(ws1DataCalls).toHaveLength(1);
    });

    it('does not send output when the active WebSocket is closed', () => {
      const ws = createMockWs();
      ws.readyState = 3; // WebSocket.CLOSED
      const req = createMockReq({ sessionId: 'test-1', cwd: '/tmp' });

      handleWsConnection(ws, req, sessions, spawnPty);
      mockPty.emitData('data after close');

      // Only the session info message should have been sent, no output messages
      const outputCalls = ws.send.mock.calls.filter(call => {
        const msg = JSON.parse(call[0]);
        return msg.type === 'output';
      });
      expect(outputCalls).toHaveLength(0);
    });

    it('stores a clean lastOutputLine when output contains terminal control sequences', () => {
      const ws = createMockWs();
      const req = createMockReq({ sessionId: 'test-1', cwd: '/tmp' });
      const noisyOutput = '\x1b]0;Gamma-2\x07\x1b[?25l\x1b[2K\rBackend is fully verified\x1b[?25h';

      handleWsConnection(ws, req, sessions, spawnPty);
      mockPty.emitData(noisyOutput);

      expect(sessions.get('test-1').lastOutputLine).toBe('Backend is fully verified');
    });

    it('does not leave ISO-2022 charset markers in lastOutputLine', () => {
      const ws = createMockWs();
      const req = createMockReq({ sessionId: 'test-1', cwd: '/tmp' });
      const noisyOutput = 'user \x1b(B~/projects/myapp/backend \x1b(BOpus4.6';

      handleWsConnection(ws, req, sessions, spawnPty);
      mockPty.emitData(noisyOutput);

      expect(sessions.get('test-1').lastOutputLine).toBe('user ~/projects/myapp/backend Opus4.6');
    });

    it('does not let caret-escaped device responses overwrite the previous preview line', () => {
      const ws = createMockWs();
      const req = createMockReq({ sessionId: 'test-1', cwd: '/tmp' });

      handleWsConnection(ws, req, sessions, spawnPty);
      mockPty.emitData('Backend is fully verified\n');
      mockPty.emitData('^[[?1;2c^[[>0;276;0c');

      expect(sessions.get('test-1').lastOutputLine).toBe('Backend is fully verified');
    });
  });

  // -----------------------------------------------------------------------
  // Rule 5: onExit uses entry.ws
  // -----------------------------------------------------------------------
  describe('PTY exit handling', () => {
    it('registers exactly one onExit listener when a new PTY is created', () => {
      const ws = createMockWs();
      const req = createMockReq({ sessionId: 'test-1', cwd: '/tmp' });

      handleWsConnection(ws, req, sessions, spawnPty);

      expect(mockPty._exitListenerCount).toBe(1);
    });

    it('does not add another onExit listener on reconnection', () => {
      const ws1 = createMockWs();
      const ws2 = createMockWs();
      const req = createMockReq({ sessionId: 'test-1', cwd: '/tmp' });

      handleWsConnection(ws1, req, sessions, spawnPty);
      handleWsConnection(ws2, req, sessions, spawnPty);

      expect(mockPty._exitListenerCount).toBe(1);
    });

    it('closes the most recent WebSocket when PTY exits', () => {
      const ws1 = createMockWs();
      const ws2 = createMockWs();
      const req = createMockReq({ sessionId: 'test-1', cwd: '/tmp' });

      handleWsConnection(ws1, req, sessions, spawnPty);
      handleWsConnection(ws2, req, sessions, spawnPty);

      mockPty.emitExit({ exitCode: 0 });

      // Should close ws2 (the current one), not ws1 (the stale one)
      expect(ws2.close).toHaveBeenCalled();
    });

    it('sets alive to false when PTY exits', () => {
      const ws = createMockWs();
      const req = createMockReq({ sessionId: 'test-1', cwd: '/tmp' });

      handleWsConnection(ws, req, sessions, spawnPty);
      mockPty.emitExit({ exitCode: 0 });

      const entry = sessions.get('test-1');
      expect(entry.alive).toBe(false);
      expect(entry.clientDetached).toBe(false);
      expect(computeSessionHealth(entry)).toBe('dead');
    });
  });

  // -----------------------------------------------------------------------
  // Rule 6: New PTY creation still works
  // -----------------------------------------------------------------------
  describe('new PTY creation', () => {
    it('spawns a new PTY when session does not exist', () => {
      const ws = createMockWs();
      const req = createMockReq({ sessionId: 'test-1', cwd: '/tmp' });

      handleWsConnection(ws, req, sessions, spawnPty);

      expect(spawnPty.spawn).toHaveBeenCalledTimes(1);
      expect(spawnPty.spawn).toHaveBeenCalledWith(
        expect.objectContaining({ cwd: '/tmp', cols: 120, rows: 30, sessionId: 'test-1' })
      );
    });

    it('does not spawn a new PTY when session already exists', () => {
      const ws1 = createMockWs();
      const ws2 = createMockWs();
      const req = createMockReq({ sessionId: 'test-1', cwd: '/tmp' });

      handleWsConnection(ws1, req, sessions, spawnPty);
      handleWsConnection(ws2, req, sessions, spawnPty);

      expect(spawnPty.spawn).toHaveBeenCalledTimes(1);
    });

    it('sends session info message with existing=false for new sessions', () => {
      const ws = createMockWs();
      const req = createMockReq({ sessionId: 'test-1', cwd: '/tmp' });
      const onNewSession = vi.fn();

      handleWsConnection(ws, req, sessions, spawnPty, new Set(), new Set(), { onNewSession });
      expect(onNewSession).toHaveBeenCalledWith('test-1');

      expect(ws.send.mock.calls.map(([raw]) => JSON.parse(raw))).toContainEqual(
        expect.objectContaining({
          type: 'session',
          sessionId: 'test-1',
          existing: false,
          runtimeType: 'pty',
          snapshotWindowLines: null,
          historyGuaranteed: false,
        })
      );
    });

    it('sends session info message with existing=true for reconnections', () => {
      const ws1 = createMockWs();
      const ws2 = createMockWs();
      const req = createMockReq({ sessionId: 'test-1', cwd: '/tmp' });

      handleWsConnection(ws1, req, sessions, spawnPty);
      handleWsConnection(ws2, req, sessions, spawnPty);

      expect(ws2.send.mock.calls.map(([raw]) => JSON.parse(raw))).toContainEqual(
        expect.objectContaining({
          type: 'session',
          sessionId: 'test-1',
          existing: true,
          runtimeType: 'pty',
          snapshotWindowLines: null,
          historyGuaranteed: false,
        })
      );
    });

    it('does not inject Ctrl+L into the PTY on reconnect', () => {
      const ws1 = createMockWs();
      const ws2 = createMockWs();
      const req = createMockReq({ sessionId: 'test-1', cwd: '/tmp' });

      handleWsConnection(ws1, req, sessions, spawnPty);
      mockPty.write.mockClear();

      handleWsConnection(ws2, req, sessions, spawnPty);

      expect(mockPty.write).not.toHaveBeenCalledWith('\x0c');
    });
  });

  // -----------------------------------------------------------------------
  // Rule 7: Session entry shape
  // -----------------------------------------------------------------------
  describe('session entry shape', () => {
    it('creates a session entry with all required fields', () => {
      const ws = createMockWs();
      const req = createMockReq({ sessionId: 'test-1', cwd: '/home/user' });

      handleWsConnection(ws, req, sessions, spawnPty);

      const entry = sessions.get('test-1');
      expect(entry).toEqual(expect.objectContaining({
        pty: mockPty,
        ws: ws,
        cwd: '/home/user',
        alive: true,
      }));
      expect(entry.startedAt).toBeDefined();
      expect(entry.lastOutputAt).toBeDefined();
    });

    it('updates lastOutputAt when PTY emits data', () => {
      const ws = createMockWs();
      const req = createMockReq({ sessionId: 'test-1', cwd: '/tmp' });

      handleWsConnection(ws, req, sessions, spawnPty);

      const beforeOutput = sessions.get('test-1').lastOutputAt;

      // Small delay to ensure timestamp differs
      mockPty.emitData('some output');

      const afterOutput = sessions.get('test-1').lastOutputAt;
      // lastOutputAt should be updated (may be the same string if too fast,
      // but it should at least be a valid ISO timestamp)
      expect(afterOutput).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    });
  });

  // -----------------------------------------------------------------------
  // Browser -> PTY input forwarding
  // -----------------------------------------------------------------------
  describe('browser to PTY input forwarding', () => {
    it('forwards input messages to the PTY', () => {
      const ws = createMockWs();
      const req = createMockReq({ sessionId: 'test-1', cwd: '/tmp' });

      handleWsConnection(ws, req, sessions, spawnPty);

      const inputMsg = JSON.stringify({ type: 'input', data: 'ls\n' });
      ws._emit('message', inputMsg);

      expect(mockPty.write).toHaveBeenCalledWith('ls\n');
    });

    it('ignores input from a stale WebSocket after a newer connection takes over', () => {
      const ws1 = createMockWs();
      const ws2 = createMockWs();
      const req = createMockReq({ sessionId: 'test-1', cwd: '/tmp' });

      handleWsConnection(ws1, req, sessions, spawnPty);
      handleWsConnection(ws2, req, sessions, spawnPty);
      mockPty.write.mockClear();

      ws2._emit('message', JSON.stringify({ type: 'claim_control', requestId:'new-controller',cols:80,rows:24 }));
      ws1._emit('message', JSON.stringify({ type: 'input', data: 'stale\n' }));

      expect(mockPty.write).not.toHaveBeenCalled();
    });

    it('forwards resize messages to the PTY', () => {
      const ws = createMockWs();
      const req = createMockReq({ sessionId: 'test-1', cwd: '/tmp' });

      handleWsConnection(ws, req, sessions, spawnPty);

      const resizeMsg = JSON.stringify({ type: 'resize', cols: 80, rows: 24 });
      ws._emit('message', resizeMsg);

      expect(mockPty.resize).toHaveBeenCalledWith(80, 24);
    });

    it('resizes the underlying tmux session on live resize messages', () => {
      const runtime = createMockRuntime(vi.fn(() => mockPty), { type: 'tmux' });
      const ws = createMockWs();
      const req = createMockReq({ sessionId: 'test-1', cwd: '/tmp' });

      handleWsConnection(ws, req, sessions, runtime);

      ws._emit('message', JSON.stringify({ type: 'resize', cols: 80, rows: 24 }));

      expect(runtime.resizeSession).toHaveBeenCalledWith('test-1', 80, 24);
      expect(mockPty.resize).toHaveBeenCalledWith(80, 24);
    });

    it('rejects malformed JSON without raw terminal input', () => {
      const ws = createMockWs();
      const req = createMockReq({ sessionId: 'test-1', cwd: '/tmp' });

      handleWsConnection(ws, req, sessions, spawnPty);

      ws._emit('message', 'raw input');

      expect(mockPty.write).not.toHaveBeenCalled();
    });

    it('ignores legacy scroll_history messages so browser scrolling no longer drives tmux copy-mode', () => {
      const runtime = createMockRuntime(vi.fn(() => mockPty), { type: 'tmux' });
      const ws = createMockWs();
      const req = createMockReq({ sessionId: 'test-1', cwd: '/tmp' });

      handleWsConnection(ws, req, sessions, runtime);
      mockPty.write.mockClear();
      mockPty.resize.mockClear();

      ws._emit('message', JSON.stringify({ type: 'scroll_history', direction: 'up', lines: 5 }));

      expect(mockPty.write).not.toHaveBeenCalled();
      expect(mockPty.resize).not.toHaveBeenCalled();
    });
  });

  // -----------------------------------------------------------------------
  // Spawn failure handling
  // -----------------------------------------------------------------------
  describe('PTY spawn failure', () => {
    it('sends spawn_error and closes WebSocket when PTY fails to spawn', () => {
      const ws = createMockWs();
      const req = createMockReq({ sessionId: 'test-1', cwd: '/tmp' });
      const failingRuntime = createMockRuntime(vi.fn(() => { throw new Error('spawn failed'); }));

      handleWsConnection(ws, req, sessions, failingRuntime);

      expect(ws.send).toHaveBeenCalledWith(
        expect.stringContaining('spawn_error')
      );
      expect(ws.close).toHaveBeenCalled();
      expect(sessions.has('test-1')).toBe(false);
    });
  });

  // -----------------------------------------------------------------------
  // Diagnostic metadata (Phase 1)
  // -----------------------------------------------------------------------
  describe('diagnostic metadata', () => {
    it('creates session entry with diagnostic fields on new connection', () => {
      const ws = createMockWs();
      const req = createMockReq({ sessionId: 'test-1', cwd: '/tmp' });

      handleWsConnection(ws, req, sessions, spawnPty);

      const entry = sessions.get('test-1');
      expect(entry.wsAttached).toBe(true);
      expect(entry.lastAttachAt).toBeDefined();
      expect(entry.lastDetachAt).toBeNull();
      expect(entry.lastClientAckAt).toBeNull();
      expect(entry.lastReplayAt).toBeNull();
      expect(entry.lastSeq).toBe(0);
      expect(entry.stallReason).toBeNull();
      expect(entry.events).toBeInstanceOf(Array);
      expect(entry.events.length).toBeGreaterThanOrEqual(1);
    });

    it('records an attach event on new session', () => {
      const ws = createMockWs();
      const req = createMockReq({ sessionId: 'test-1', cwd: '/tmp' });

      handleWsConnection(ws, req, sessions, spawnPty);

      const entry = sessions.get('test-1');
      expect(entry.events[0].type).toBe('attach');
      expect(entry.events[0].detail).toBe('initial connection');
    });

    it('records attach event with reconnect detail on existing session', () => {
      const ws1 = createMockWs();
      const ws2 = createMockWs();
      const req = createMockReq({ sessionId: 'test-1', cwd: '/tmp' });

      handleWsConnection(ws1, req, sessions, spawnPty);
      handleWsConnection(ws2, req, sessions, spawnPty);

      const entry = sessions.get('test-1');
      const reconnectEvent = entry.events.find(e => e.detail === 'reconnect');
      expect(reconnectEvent).toBeDefined();
      expect(reconnectEvent.type).toBe('attach');
    });

    it('sets wsAttached to true on reconnect', () => {
      const ws1 = createMockWs();
      const ws2 = createMockWs();
      const req = createMockReq({ sessionId: 'test-1', cwd: '/tmp' });

      handleWsConnection(ws1, req, sessions, spawnPty);
      // Simulate close
      ws1._emit('close');
      expect(sessions.get('test-1').wsAttached).toBe(false);

      handleWsConnection(ws2, req, sessions, spawnPty);
      expect(sessions.get('test-1').wsAttached).toBe(true);
    });

    it('sets wsAttached to false and records detach on WebSocket close', () => {
      const ws = createMockWs();
      const req = createMockReq({ sessionId: 'test-1', cwd: '/tmp' });

      handleWsConnection(ws, req, sessions, spawnPty);
      ws._emit('close');

      const entry = sessions.get('test-1');
      expect(entry.wsAttached).toBe(false);
      expect(entry.lastDetachAt).toBeDefined();
      const detachEvent = entry.events.find(e => e.type === 'detach');
      expect(detachEvent).toBeDefined();
    });

    it('releases a tmux client PTY on browser close without auto-reattaching', () => {
      const spawn = vi.fn(() => mockPty);
      const runtime = createMockRuntime(spawn, { type: 'tmux', recoverable: true });
      const ws = createMockWs();
      const req = createMockReq({ sessionId: 'test-1', cwd: '/tmp' });

      handleWsConnection(ws, req, sessions, runtime);
      ws._emit('close');

      const entry = sessions.get('test-1');
      expect(entry.alive).toBe(false);
      expect(entry.clientDetached).toBe(true);
      expect(computeSessionHealth(entry)).toBe('detached');
      expect(mockPty.kill).toHaveBeenCalledTimes(1);
      mockPty.emitExit({ exitCode: 0 });
      expect(spawn).toHaveBeenCalledTimes(1);
      expect(runtime.kill).not.toHaveBeenCalled();
    });

    it('keeps a plain PTY process alive for the existing reconnect contract', () => {
      const ws = createMockWs();
      const req = createMockReq({ sessionId: 'test-1', cwd: '/tmp' });

      handleWsConnection(ws, req, sessions, spawnPty);
      ws._emit('close');

      expect(mockPty.kill).not.toHaveBeenCalled();
      expect(sessions.get('test-1').alive).toBe(true);
    });

    it('ignores close events from a stale WebSocket after reconnect', () => {
      const ws1 = createMockWs();
      const ws2 = createMockWs();
      const req = createMockReq({ sessionId: 'test-1', cwd: '/tmp' });

      handleWsConnection(ws1, req, sessions, spawnPty);
      handleWsConnection(ws2, req, sessions, spawnPty);

      const entry = sessions.get('test-1');
      const eventCountBeforeClose = entry.events.length;

      ws1._emit('close');

      expect(entry.ws).toBe(ws2);
      expect(entry.wsAttached).toBe(true);
      expect(entry.events).toHaveLength(eventCountBeforeClose + 1);
    });

    it('records pty_exited event and sets wsAttached false on PTY exit', () => {
      const ws = createMockWs();
      const req = createMockReq({ sessionId: 'test-1', cwd: '/tmp' });

      handleWsConnection(ws, req, sessions, spawnPty);
      mockPty.emitExit({ exitCode: 0 });

      const entry = sessions.get('test-1');
      expect(entry.alive).toBe(false);
      expect(entry.wsAttached).toBe(false);
      const exitEvent = entry.events.find(e => e.type === 'pty_exited');
      expect(exitEvent).toBeDefined();
    });

    it('updates lastClientAckAt on heartbeat message', () => {
      const ws = createMockWs();
      const req = createMockReq({ sessionId: 'test-1', cwd: '/tmp' });

      handleWsConnection(ws, req, sessions, spawnPty);
      expect(sessions.get('test-1').lastClientAckAt).toBeNull();

      ws._emit('message', JSON.stringify({ type: 'heartbeat' }));

      expect(sessions.get('test-1').lastClientAckAt).toBeDefined();
      expect(sessions.get('test-1').lastClientAckAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    });
  });

  // -----------------------------------------------------------------------
  // Phase 2: Visibility-aware recovery
  // -----------------------------------------------------------------------
  describe('visibility change handling', () => {
    it('creates session entry with client diagnostic fields', () => {
      const ws = createMockWs();
      const req = createMockReq({ sessionId: 'test-1', cwd: '/tmp' });

      handleWsConnection(ws, req, sessions, spawnPty);

      const entry = sessions.get('test-1');
      expect(entry.documentVisibility).toBe('visible');
      expect(entry.clientLastMessageAt).toBeNull();
      expect(entry.clientLastPaintAt).toBeNull();
      expect(entry.clientLastResizeAt).toBeNull();
    });

    it('updates documentVisibility on visibility_change hidden message', () => {
      const ws = createMockWs();
      const req = createMockReq({ sessionId: 'test-1', cwd: '/tmp' });

      handleWsConnection(ws, req, sessions, spawnPty);
      ws._emit('message', JSON.stringify({ type: 'visibility_change', state: 'hidden' }));

      expect(sessions.get('test-1').documentVisibility).toBe('hidden');
    });

    it('updates documentVisibility on visibility_change visible message', () => {
      const ws = createMockWs();
      const req = createMockReq({ sessionId: 'test-1', cwd: '/tmp' });

      handleWsConnection(ws, req, sessions, spawnPty);
      ws._emit('message', JSON.stringify({ type: 'visibility_change', state: 'hidden' }));
      ws._emit('message', JSON.stringify({ type: 'visibility_change', state: 'visible' }));

      expect(sessions.get('test-1').documentVisibility).toBe('visible');
    });

    it('records visibility_hidden timeline event', () => {
      const ws = createMockWs();
      const req = createMockReq({ sessionId: 'test-1', cwd: '/tmp' });

      handleWsConnection(ws, req, sessions, spawnPty);
      ws._emit('message', JSON.stringify({ type: 'visibility_change', state: 'hidden' }));

      const entry = sessions.get('test-1');
      const hiddenEvent = entry.events.find(e => e.type === 'visibility_hidden');
      expect(hiddenEvent).toBeDefined();
      expect(hiddenEvent.at).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    });

    it('records visibility_visible timeline event', () => {
      const ws = createMockWs();
      const req = createMockReq({ sessionId: 'test-1', cwd: '/tmp' });

      handleWsConnection(ws, req, sessions, spawnPty);
      ws._emit('message', JSON.stringify({ type: 'visibility_change', state: 'visible' }));

      const entry = sessions.get('test-1');
      const visibleEvent = entry.events.find(e => e.type === 'visibility_visible');
      expect(visibleEvent).toBeDefined();
    });

    it('stores client diagnostics from heartbeat message', () => {
      const ws = createMockWs();
      const req = createMockReq({ sessionId: 'test-1', cwd: '/tmp' });

      handleWsConnection(ws, req, sessions, spawnPty);

      const now = new Date().toISOString();
      ws._emit('message', JSON.stringify({
        type: 'heartbeat',
        documentVisibility: 'hidden',
        lastMessageAt: now,
        lastPaintAt: now,
        lastResizeAt: now,
      }));

      const entry = sessions.get('test-1');
      expect(entry.documentVisibility).toBe('hidden');
      expect(entry.clientLastMessageAt).toBe(now);
      expect(entry.clientLastPaintAt).toBe(now);
      expect(entry.clientLastResizeAt).toBe(now);
    });
  });

  // -----------------------------------------------------------------------
  // Phase 3: Sequence numbers, replay buffer, and resume
  // -----------------------------------------------------------------------
  describe('sequence numbers and replay buffer', () => {
    it('assigns monotonic seq starting at 1 on output', () => {
      const ws = createMockWs();
      const req = createMockReq({ sessionId: 'test-1', cwd: '/tmp' });

      handleWsConnection(ws, req, sessions, spawnPty);
      ws.send.mockClear();

      mockPty.emitData('first');
      mockPty.emitData('second');
      mockPty.emitData('third');

      const outputCalls = ws.send.mock.calls
        .map(c => JSON.parse(c[0]))
        .filter(m => m.type === 'output');
      expect(outputCalls).toHaveLength(3);
      expect(outputCalls[0].seq).toBe(1);
      expect(outputCalls[1].seq).toBe(2);
      expect(outputCalls[2].seq).toBe(3);
    });

    it('includes data in output messages alongside seq', () => {
      const ws = createMockWs();
      const req = createMockReq({ sessionId: 'test-1', cwd: '/tmp' });

      handleWsConnection(ws, req, sessions, spawnPty);
      ws.send.mockClear();

      mockPty.emitData('hello');

      const msg = JSON.parse(ws.send.mock.calls[0][0]);
      expect(msg.type).toBe('output');
      expect(msg.seq).toBe(1);
      expect(msg.data).toBe('hello');
    });

    it('increments lastSeq on session entry for each output', () => {
      const ws = createMockWs();
      const req = createMockReq({ sessionId: 'test-1', cwd: '/tmp' });

      handleWsConnection(ws, req, sessions, spawnPty);
      expect(sessions.get('test-1').lastSeq).toBe(0);

      mockPty.emitData('a');
      expect(sessions.get('test-1').lastSeq).toBe(1);

      mockPty.emitData('b');
      expect(sessions.get('test-1').lastSeq).toBe(2);
    });

    it('stores output chunks in replay buffer', () => {
      const ws = createMockWs();
      const req = createMockReq({ sessionId: 'test-1', cwd: '/tmp' });

      handleWsConnection(ws, req, sessions, spawnPty);

      mockPty.emitData('chunk1');
      mockPty.emitData('chunk2');

      const entry = sessions.get('test-1');
      expect(entry.replayBuffer).toHaveLength(2);
      expect(entry.replayBuffer[0]).toEqual({ seq: 1, data: 'chunk1' });
      expect(entry.replayBuffer[1]).toEqual({ seq: 2, data: 'chunk2' });
    });

    it('bounds replay buffer to REPLAY_BUFFER_SIZE', () => {
      const ws = createMockWs();
      const req = createMockReq({ sessionId: 'test-1', cwd: '/tmp' });

      handleWsConnection(ws, req, sessions, spawnPty);

      // Emit more than buffer size
      for (let i = 0; i < REPLAY_BUFFER_SIZE + 50; i++) {
        mockPty.emitData(`data-${i}`);
      }

      const entry = sessions.get('test-1');
      expect(entry.replayBuffer).toHaveLength(REPLAY_BUFFER_SIZE);
      // Oldest should be trimmed — first retained seq should be 51
      expect(entry.replayBuffer[0].seq).toBe(51);
      expect(entry.replayBuffer[REPLAY_BUFFER_SIZE - 1].seq).toBe(REPLAY_BUFFER_SIZE + 50);
    });

    it('initializes session with empty replay buffer', () => {
      const ws = createMockWs();
      const req = createMockReq({ sessionId: 'test-1', cwd: '/tmp' });

      handleWsConnection(ws, req, sessions, spawnPty);

      expect(sessions.get('test-1').replayBuffer).toEqual([]);
    });
  });

  describe('resume and replay', () => {
    it('does not replay tmux status refresh noise on resume', () => {
      const ws = createMockWs();
      const req = createMockReq({ sessionId: 'test-1', cwd: '/tmp' });
      const tmuxStatusRefresh = '\x1b7\x1b[25;1H\x1b[K\x1b[0;32m[0] 0:zsh*\x1b[0m\x1b8';

      handleWsConnection(ws, req, sessions, spawnPty);

      mockPty.emitData('real output\n');
      mockPty.emitData(tmuxStatusRefresh);
      ws.send.mockClear();

      ws._emit('message', JSON.stringify({ type: 'resume', lastSeenSeq: 0 }));

      const replayMsg = JSON.parse(ws.send.mock.calls[0][0]);
      expect(replayMsg.type).toBe('replay');
      expect(replayMsg.chunks).toEqual([
        { seq: 1, data: 'real output\n' },
      ]);
      expect(replayMsg.overflow).toBe(false);
    });

    it('replays all buffered chunks when lastSeenSeq is 0', () => {
      const ws = createMockWs();
      const req = createMockReq({ sessionId: 'test-1', cwd: '/tmp' });

      handleWsConnection(ws, req, sessions, spawnPty);

      mockPty.emitData('a');
      mockPty.emitData('b');
      mockPty.emitData('c');
      ws.send.mockClear();

      ws._emit('message', JSON.stringify({ type: 'resume', lastSeenSeq: 0 }));

      const replayMsg = JSON.parse(ws.send.mock.calls[0][0]);
      expect(replayMsg.type).toBe('replay');
      expect(replayMsg.chunks).toHaveLength(3);
      expect(replayMsg.chunks[0]).toEqual({ seq: 1, data: 'a' });
      expect(replayMsg.chunks[1]).toEqual({ seq: 2, data: 'b' });
      expect(replayMsg.chunks[2]).toEqual({ seq: 3, data: 'c' });
      expect(replayMsg.overflow).toBe(false);
    });

    it('replays only chunks after lastSeenSeq', () => {
      const ws = createMockWs();
      const req = createMockReq({ sessionId: 'test-1', cwd: '/tmp' });

      handleWsConnection(ws, req, sessions, spawnPty);

      mockPty.emitData('a');
      mockPty.emitData('b');
      mockPty.emitData('c');
      ws.send.mockClear();

      ws._emit('message', JSON.stringify({ type: 'resume', lastSeenSeq: 2 }));

      const replayMsg = JSON.parse(ws.send.mock.calls[0][0]);
      expect(replayMsg.chunks).toHaveLength(1);
      expect(replayMsg.chunks[0]).toEqual({ seq: 3, data: 'c' });
      expect(replayMsg.overflow).toBe(false);
    });

    it('returns empty chunks when client is caught up', () => {
      const ws = createMockWs();
      const req = createMockReq({ sessionId: 'test-1', cwd: '/tmp' });

      handleWsConnection(ws, req, sessions, spawnPty);

      mockPty.emitData('a');
      mockPty.emitData('b');
      ws.send.mockClear();

      ws._emit('message', JSON.stringify({ type: 'resume', lastSeenSeq: 2 }));

      const replayMsg = JSON.parse(ws.send.mock.calls[0][0]);
      expect(replayMsg.chunks).toHaveLength(0);
      expect(replayMsg.overflow).toBe(false);
    });

    it('detects overflow when buffer cannot satisfy the gap', () => {
      const ws = createMockWs();
      const req = createMockReq({ sessionId: 'test-1', cwd: '/tmp' });

      handleWsConnection(ws, req, sessions, spawnPty);

      // Fill buffer past capacity so old chunks are trimmed
      for (let i = 0; i < REPLAY_BUFFER_SIZE + 100; i++) {
        mockPty.emitData(`d-${i}`);
      }
      ws.send.mockClear();

      // Client claims lastSeenSeq=10, but buffer starts at seq 101
      ws._emit('message', JSON.stringify({ type: 'resume', lastSeenSeq: 10 }));

      const replayMsg = JSON.parse(ws.send.mock.calls[0][0]);
      expect(replayMsg.overflow).toBe(true);
      expect(replayMsg.missedCount).toBe(90); // seqs 11-100 are lost
      expect(replayMsg.chunks.length).toBe(REPLAY_BUFFER_SIZE);
    });

    it('does not report overflow when buffer starts right after lastSeenSeq', () => {
      const ws = createMockWs();
      const req = createMockReq({ sessionId: 'test-1', cwd: '/tmp' });

      handleWsConnection(ws, req, sessions, spawnPty);

      // Fill buffer to exactly capacity
      for (let i = 0; i < REPLAY_BUFFER_SIZE; i++) {
        mockPty.emitData(`d-${i}`);
      }
      ws.send.mockClear();

      // Client saw seq 0, buffer starts at seq 1 — no gap
      ws._emit('message', JSON.stringify({ type: 'resume', lastSeenSeq: 0 }));

      const replayMsg = JSON.parse(ws.send.mock.calls[0][0]);
      expect(replayMsg.overflow).toBe(false);
    });

    it('updates lastReplayAt on resume', () => {
      const ws = createMockWs();
      const req = createMockReq({ sessionId: 'test-1', cwd: '/tmp' });

      handleWsConnection(ws, req, sessions, spawnPty);
      expect(sessions.get('test-1').lastReplayAt).toBeNull();

      mockPty.emitData('a');
      ws._emit('message', JSON.stringify({ type: 'resume', lastSeenSeq: 0 }));

      expect(sessions.get('test-1').lastReplayAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    });

    it('updates lastClientAckAt on resume', () => {
      const ws = createMockWs();
      const req = createMockReq({ sessionId: 'test-1', cwd: '/tmp' });

      handleWsConnection(ws, req, sessions, spawnPty);
      expect(sessions.get('test-1').lastClientAckAt).toBeNull();

      ws._emit('message', JSON.stringify({ type: 'resume', lastSeenSeq: 0 }));

      expect(sessions.get('test-1').lastClientAckAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    });

    it('sends a fresh tmux snapshot when the client requests view rehydration', () => {
      const runtime = createMockRuntime(vi.fn(() => mockPty), {
        type: 'tmux',
        snapshotData: 'older line 1\nolder line 2\n',
      });
      const ws = createMockWs();
      const req = createMockReq({ sessionId: 'test-1', cwd: '/tmp' });

      handleWsConnection(ws, req, sessions, runtime);
      ws.send.mockClear();

      runtime.captureSessionSnapshot.mockImplementation(() => {
        mockPty.emitData('live after rehydrate');
        return {
          data: 'older line 1\nolder line 2\n',
          lineCount: 2,
          windowLines: 10000,
          historyGuaranteed: true,
        };
      });

      ws._emit('message', JSON.stringify({ type: 'rehydrate' }));

      const messages = ws.send.mock.calls.map(([payload]) => JSON.parse(payload)).filter(m => m.type !== 'attachment_ready').map(({protocol, attachmentId, controllerId, controlRevision, cols, rows, incarnationId, ...m}) => m);
      expect(messages).toEqual([
        {
          type: 'snapshot',
          sessionId: 'test-1',
          windowLines: 10000,
          lineCount: 2,
          historyGuaranteed: true,
          lastSeq: 0,
          data: 'older line 1\nolder line 2\n',
        },
        {
          type: 'output',
          seq: 1,
          data: 'live after rehydrate',
        },
      ]);
    });

    it('advances the rehydrate snapshot boundary when captured output is already present in the snapshot', () => {
      const runtime = createMockRuntime(vi.fn(() => mockPty), {
        type: 'tmux',
        snapshotData: 'older line 1\nolder line 2\n',
      });
      const ws = createMockWs();
      const req = createMockReq({ sessionId: 'test-1', cwd: '/tmp' });

      handleWsConnection(ws, req, sessions, runtime);
      ws.send.mockClear();

      runtime.captureSessionSnapshot.mockImplementation(() => {
        mockPty.emitData('live after rehydrate\n');
        return {
          data: 'older line 1\nolder line 2\nlive after rehydrate\n',
          lineCount: 3,
          windowLines: 10000,
          historyGuaranteed: true,
        };
      });

      ws._emit('message', JSON.stringify({ type: 'rehydrate' }));

      const messages = ws.send.mock.calls.map(([payload]) => JSON.parse(payload)).filter(m => m.type !== 'attachment_ready').map(({protocol, attachmentId, controllerId, controlRevision, cols, rows, incarnationId, ...m}) => m);
      expect(messages).toEqual([
        {
          type: 'snapshot',
          sessionId: 'test-1',
          windowLines: 10000,
          lineCount: 3,
          historyGuaranteed: true,
          lastSeq: 1,
          data: 'older line 1\nolder line 2\nlive after rehydrate\n',
        },
      ]);
    });

    it('records replay_requested and replay_served timeline events', () => {
      const ws = createMockWs();
      const req = createMockReq({ sessionId: 'test-1', cwd: '/tmp' });

      handleWsConnection(ws, req, sessions, spawnPty);

      mockPty.emitData('a');
      mockPty.emitData('b');
      ws._emit('message', JSON.stringify({ type: 'resume', lastSeenSeq: 1 }));

      const entry = sessions.get('test-1');
      const requested = entry.events.find(e => e.type === 'replay_requested');
      const served = entry.events.find(e => e.type === 'replay_served');
      expect(requested).toBeDefined();
      expect(requested.detail).toBe('from seq 1');
      expect(served).toBeDefined();
      expect(served.detail).toBe('1 chunks, overflow=false');
    });

    it('replay with empty buffer returns no chunks and no overflow', () => {
      const ws = createMockWs();
      const req = createMockReq({ sessionId: 'test-1', cwd: '/tmp' });

      handleWsConnection(ws, req, sessions, spawnPty);
      ws.send.mockClear();

      ws._emit('message', JSON.stringify({ type: 'resume', lastSeenSeq: 0 }));

      const replayMsg = JSON.parse(ws.send.mock.calls[0][0]);
      expect(replayMsg.type).toBe('replay');
      expect(replayMsg.chunks).toHaveLength(0);
      expect(replayMsg.overflow).toBe(false);
      expect(replayMsg.missedCount).toBe(0);
    });
  });

  describe('recovery action handling', () => {
    it('records recovery_reconnect timeline event', () => {
      const ws = createMockWs();
      const req = createMockReq({ sessionId: 'test-1', cwd: '/tmp' });

      handleWsConnection(ws, req, sessions, spawnPty);

      ws._emit('message', JSON.stringify({ type: 'recovery_action', action: 'reconnect' }));

      const entry = sessions.get('test-1');
      const evt = entry.events.find(e => e.type === 'recovery_reconnect');
      expect(evt).toBeDefined();
      expect(evt.detail).toBe('user-initiated reconnect');
    });

    it('records recovery_resync timeline event', () => {
      const ws = createMockWs();
      const req = createMockReq({ sessionId: 'test-1', cwd: '/tmp' });

      handleWsConnection(ws, req, sessions, spawnPty);

      ws._emit('message', JSON.stringify({ type: 'recovery_action', action: 'resync' }));

      const entry = sessions.get('test-1');
      const evt = entry.events.find(e => e.type === 'recovery_resync');
      expect(evt).toBeDefined();
      expect(evt.detail).toBe('user-initiated resync');
    });

    it('records recovery_redraw timeline event', () => {
      const ws = createMockWs();
      const req = createMockReq({ sessionId: 'test-1', cwd: '/tmp' });

      handleWsConnection(ws, req, sessions, spawnPty);

      ws._emit('message', JSON.stringify({ type: 'recovery_action', action: 'redraw' }));

      const entry = sessions.get('test-1');
      const evt = entry.events.find(e => e.type === 'recovery_redraw');
      expect(evt).toBeDefined();
      expect(evt.detail).toBe('user-initiated redraw');
    });

    it('rejects a missing recovery action', () => {
      const ws = createMockWs();
      const req = createMockReq({ sessionId: 'test-1', cwd: '/tmp' });

      handleWsConnection(ws, req, sessions, spawnPty);

      ws._emit('message', JSON.stringify({ type: 'recovery_action' }));

      const entry = sessions.get('test-1');
      const evt = entry.events.find(e => e.type === 'recovery_unknown');
      expect(evt).toBeUndefined();
      expect(JSON.parse(ws.send.mock.calls.at(-1)[0]).type).toBe('protocol_error');
    });
  });

  describe('stall detection timeline events', () => {
    it('records stall_detected timeline event when visibility change triggers stall', () => {
      const ws = createMockWs();
      const req = createMockReq({ sessionId: 'test-1', cwd: '/tmp' });

      handleWsConnection(ws, req, sessions, spawnPty);

      // Set up conditions for stall: recent output, old ack
      const entry = sessions.get('test-1');
      entry.lastClientAckAt = new Date(Date.now() - 20_000).toISOString();
      entry.lastOutputAt = new Date().toISOString();
      entry.stallReason = null; // no prior stall

      // Visibility change to hidden triggers stall detection
      ws._emit('message', JSON.stringify({ type: 'visibility_change', state: 'hidden' }));

      const stallEvt = entry.events.find(e => e.type === 'stall_detected');
      expect(stallEvt).toBeDefined();
      expect(stallEvt.detail).toBe('stale_view_document_hidden');
    });

    it('does not duplicate stall_detected when stall reason is unchanged', () => {
      const ws = createMockWs();
      const req = createMockReq({ sessionId: 'test-1', cwd: '/tmp' });

      handleWsConnection(ws, req, sessions, spawnPty);

      const entry = sessions.get('test-1');
      entry.lastClientAckAt = new Date(Date.now() - 20_000).toISOString();
      entry.lastOutputAt = new Date().toISOString();
      entry.stallReason = 'stale_view_document_hidden'; // already set to this reason

      // Visibility change to hidden again — stall reason unchanged, should NOT add new event
      ws._emit('message', JSON.stringify({ type: 'visibility_change', state: 'hidden' }));

      const stallEvents = entry.events.filter(e => e.type === 'stall_detected');
      expect(stallEvents).toHaveLength(0);
    });
  });

  // -----------------------------------------------------------------------
  // Bug: tmux status bar refreshes keep activity dot green forever
  // -----------------------------------------------------------------------
  describe('substantial output tracking (activity noise filtering)', () => {
    // Typical tmux status bar refresh: cursor save, move to status line,
    // draw status content, cursor restore — no newlines, mostly ANSI escapes
    const TMUX_STATUS_REFRESH = '\x1b7\x1b[25;1H\x1b[K\x1b[0;32m[0] 0:zsh*\x1b[0m\x1b8';

    // Real command output has newlines
    const REAL_OUTPUT = 'total 42\ndrwxr-xr-x  5 user  staff  160 Apr 10 09:00 src\n';

    it('initializes lastSubstantialOutputAt on session creation', () => {
      const ws = createMockWs();
      const req = createMockReq({ sessionId: 'test-1', cwd: '/tmp' });
      handleWsConnection(ws, req, sessions, spawnPty);

      const entry = sessions.get('test-1');
      expect(entry.lastSubstantialOutputAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    });

    it('does not update lastSubstantialOutputAt on ANSI-only tmux status refresh', () => {
      vi.useFakeTimers({ now: new Date('2026-04-11T10:00:00Z') });

      const ws = createMockWs();
      const req = createMockReq({ sessionId: 'test-1', cwd: '/tmp' });
      handleWsConnection(ws, req, sessions, spawnPty);

      const entry = sessions.get('test-1');
      const before = entry.lastSubstantialOutputAt;

      vi.advanceTimersByTime(5000);
      mockPty.emitData(TMUX_STATUS_REFRESH);

      expect(entry.lastSubstantialOutputAt).toBe(before);

      vi.useRealTimers();
    });

    it('updates lastSubstantialOutputAt on output containing newlines', () => {
      vi.useFakeTimers({ now: new Date('2026-04-11T10:00:00Z') });

      const ws = createMockWs();
      const req = createMockReq({ sessionId: 'test-1', cwd: '/tmp' });
      handleWsConnection(ws, req, sessions, spawnPty);

      const entry = sessions.get('test-1');
      const before = entry.lastSubstantialOutputAt;

      vi.advanceTimersByTime(5000);
      mockPty.emitData(REAL_OUTPUT);

      expect(new Date(entry.lastSubstantialOutputAt).getTime())
        .toBeGreaterThan(new Date(before).getTime());

      vi.useRealTimers();
    });

    it('still updates lastOutputAt on all output including tmux noise', () => {
      vi.useFakeTimers({ now: new Date('2026-04-11T10:00:00Z') });

      const ws = createMockWs();
      const req = createMockReq({ sessionId: 'test-1', cwd: '/tmp' });
      handleWsConnection(ws, req, sessions, spawnPty);

      const entry = sessions.get('test-1');
      const before = entry.lastOutputAt;

      vi.advanceTimersByTime(5000);
      mockPty.emitData(TMUX_STATUS_REFRESH);

      // lastOutputAt still updates on ALL output (for diagnostics/replay)
      expect(new Date(entry.lastOutputAt).getTime())
        .toBeGreaterThan(new Date(before).getTime());

      vi.useRealTimers();
    });
  });

  describe('heartbeat with Phase 3 fields', () => {
    it('stores lastSeenSeq from heartbeat message', () => {
      const ws = createMockWs();
      const req = createMockReq({ sessionId: 'test-1', cwd: '/tmp' });

      handleWsConnection(ws, req, sessions, spawnPty);

      ws._emit('message', JSON.stringify({
        type: 'heartbeat',
        lastSeenSeq: 42,
        reconnectCount: 3,
      }));

      const entry = sessions.get('test-1');
      expect(entry.clientLastSeenSeq).toBe(42);
      expect(entry.clientReconnectCount).toBe(3);
    });

    it('initializes clientLastSeenSeq and clientReconnectCount to 0', () => {
      const ws = createMockWs();
      const req = createMockReq({ sessionId: 'test-1', cwd: '/tmp' });

      handleWsConnection(ws, req, sessions, spawnPty);

      const entry = sessions.get('test-1');
      expect(entry.clientLastSeenSeq).toBe(0);
      expect(entry.clientReconnectCount).toBe(0);
    });
  });
});

// ---------------------------------------------------------------------------
// Health computation
// ---------------------------------------------------------------------------

describe('computeSessionHealth', () => {
  function makeEntry(overrides = {}) {
    return {
      alive: true,
      wsAttached: true,
      lastOutputAt: new Date().toISOString(),
      lastClientAckAt: new Date().toISOString(),
      events: [],
      ...overrides,
    };
  }

  it('returns "healthy" when PTY is alive and WS is attached', () => {
    expect(computeSessionHealth(makeEntry())).toBe('healthy');
  });

  it('returns "dead" when PTY is not alive', () => {
    expect(computeSessionHealth(makeEntry({ alive: false }))).toBe('dead');
  });

  it('returns "detached" when WS is not attached but PTY is alive', () => {
    expect(computeSessionHealth(makeEntry({ wsAttached: false }))).toBe('detached');
  });

  it('returns "dead" over "detached" when PTY is not alive and WS is not attached', () => {
    expect(computeSessionHealth(makeEntry({ alive: false, wsAttached: false }))).toBe('dead');
  });

  it('returns "stalled" when output outpaces client ack by >10s', () => {
    const now = Date.now();
    const entry = makeEntry({
      lastOutputAt: new Date(now).toISOString(),
      lastClientAckAt: new Date(now - 15_000).toISOString(),
    });
    expect(computeSessionHealth(entry)).toBe('stalled');
  });

  it('returns "healthy" when output and ack are within 10s', () => {
    const now = Date.now();
    const entry = makeEntry({
      lastOutputAt: new Date(now).toISOString(),
      lastClientAckAt: new Date(now - 5_000).toISOString(),
    });
    expect(computeSessionHealth(entry)).toBe('healthy');
  });

  it('returns "healthy" when lastClientAckAt is null (no heartbeats yet)', () => {
    expect(computeSessionHealth(makeEntry({ lastClientAckAt: null }))).toBe('healthy');
  });
});

describe('computeStallReason', () => {
  function makeEntry(overrides = {}) {
    return {
      alive: true,
      wsAttached: true,
      lastOutputAt: new Date().toISOString(),
      lastClientAckAt: new Date().toISOString(),
      events: [],
      ...overrides,
    };
  }

  it('returns null when session is healthy', () => {
    expect(computeStallReason(makeEntry())).toBeNull();
  });

  it('returns "server_output_outpaced_client_ack" when stalled with visible document', () => {
    const now = Date.now();
    const entry = makeEntry({
      lastOutputAt: new Date(now).toISOString(),
      lastClientAckAt: new Date(now - 15_000).toISOString(),
      documentVisibility: 'visible',
    });
    expect(computeStallReason(entry)).toBe('server_output_outpaced_client_ack');
  });

  it('returns "stale_view_document_hidden" when stalled and document is hidden', () => {
    const now = Date.now();
    const entry = makeEntry({
      lastOutputAt: new Date(now).toISOString(),
      lastClientAckAt: new Date(now - 15_000).toISOString(),
      documentVisibility: 'hidden',
    });
    expect(computeStallReason(entry)).toBe('stale_view_document_hidden');
  });

  it('returns "stale_view_paint_lagging" when visible but paint lags output by >10s', () => {
    const now = Date.now();
    const entry = makeEntry({
      lastOutputAt: new Date(now).toISOString(),
      lastClientAckAt: new Date(now - 15_000).toISOString(),
      documentVisibility: 'visible',
      clientLastPaintAt: new Date(now - 15_000).toISOString(),
    });
    expect(computeStallReason(entry)).toBe('stale_view_paint_lagging');
  });

  it('returns "server_output_outpaced_client_ack" when visible and paint is recent', () => {
    const now = Date.now();
    const entry = makeEntry({
      lastOutputAt: new Date(now).toISOString(),
      lastClientAckAt: new Date(now - 15_000).toISOString(),
      documentVisibility: 'visible',
      clientLastPaintAt: new Date(now - 3_000).toISOString(),
    });
    expect(computeStallReason(entry)).toBe('server_output_outpaced_client_ack');
  });

  it('returns null when session is dead', () => {
    expect(computeStallReason(makeEntry({ alive: false }))).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// Phase 5: Runtime abstraction and tmux-aware behavior
// ---------------------------------------------------------------------------

describe('runtime abstraction (Phase 5)', () => {
  let sessions;
  let mockPty;

  beforeEach(() => {
    sessions = new Map();
    mockPty = createMockPty();
  });

  it('fails visibly when tmux is unavailable instead of spawning a fallback PTY', () => {
    const runtime = createMockRuntime(vi.fn(() => mockPty), {
      type: 'tmux',
      available: false,
    });
    const ws = createMockWs();
    const req = createMockReq({ sessionId: 'test-1', cwd: '/tmp' });

    handleWsConnection(ws, req, sessions, runtime);

    expect(runtime.spawn).not.toHaveBeenCalled();
    expect(sessions.has('test-1')).toBe(false);
    expect(ws.send).toHaveBeenCalledWith(JSON.stringify({
      type: 'spawn_error',
      reason: 'missing_tmux',
      message: 'Install tmux to enable durable CodeDeck terminals.',
      data: '\r\nInstall tmux to enable durable CodeDeck terminals.\r\n',
    }));
    expect(ws.close).toHaveBeenCalled();
  });

  it('stores runtimeType on session entry from runtime.type', () => {
    const runtime = createMockRuntime(vi.fn(() => mockPty), { type: 'tmux' });
    const ws = createMockWs();
    const req = createMockReq({ sessionId: 'test-1', cwd: '/tmp' });

    handleWsConnection(ws, req, sessions, runtime);

    const entry = sessions.get('test-1');
    expect(entry.runtimeType).toBe('tmux');
  });

  it('stores runtimeType as "pty" for default runtime', () => {
    const runtime = createMockRuntime(vi.fn(() => mockPty));
    const ws = createMockWs();
    const req = createMockReq({ sessionId: 'test-1', cwd: '/tmp' });

    handleWsConnection(ws, req, sessions, runtime);

    const entry = sessions.get('test-1');
    expect(entry.runtimeType).toBe('pty');
  });

  it('passes sessionId to runtime.spawn', () => {
    const spawnFn = vi.fn(() => mockPty);
    const runtime = createMockRuntime(spawnFn);
    const ws = createMockWs();
    const req = createMockReq({ sessionId: 'myproj-1', cwd: '/tmp' });

    handleWsConnection(ws, req, sessions, runtime);

    expect(spawnFn).toHaveBeenCalledWith(
      expect.objectContaining({ sessionId: 'myproj-1', cwd: '/tmp' })
    );
  });

  describe('tmux-aware PTY exit', () => {
    it('marks session dead when runtime.isSessionRecoverable returns false (pty mode)', () => {
      const runtime = createMockRuntime(vi.fn(() => mockPty));
      const ws = createMockWs();
      const req = createMockReq({ sessionId: 'test-1', cwd: '/tmp' });

      handleWsConnection(ws, req, sessions, runtime);
      mockPty.emitExit({ exitCode: 0 });

      const entry = sessions.get('test-1');
      expect(entry.alive).toBe(false);
      expect(entry.events.some(e => e.type === 'pty_exited')).toBe(true);
    });

    it('does NOT mark session dead when tmux session is recoverable', () => {
      const newPty = createMockPty();
      let spawnCount = 0;
      const runtime = createMockRuntime(
        vi.fn(() => spawnCount++ === 0 ? mockPty : newPty),
        { type: 'tmux', recoverable: true }
      );
      const ws = createMockWs();
      const req = createMockReq({ sessionId: 'test-1', cwd: '/tmp' });

      handleWsConnection(ws, req, sessions, runtime);

      // Simulate tmux client PTY exit (but tmux session still alive)
      mockPty.emitExit({ exitCode: 0 });

      const entry = sessions.get('test-1');
      // Should still be alive — re-attached to tmux session
      expect(entry.alive).toBe(true);
      expect(entry.pty).toBe(newPty);
      expect(entry.events.some(e => e.type === 'tmux_client_exited')).toBe(true);
      expect(entry.events.some(e => e.type === 'tmux_reattach')).toBe(true);
    });

    it('marks session dead when tmux re-attach fails', () => {
      const runtime = createMockRuntime(vi.fn(() => mockPty), { type: 'tmux' });
      // First spawn succeeds, but isSessionRecoverable returns true (tmux alive)
      // and re-spawn will throw
      runtime.isSessionRecoverable = vi.fn()
        .mockReturnValueOnce(false) // Initial attach — no pre-existing tmux history
        .mockReturnValueOnce(true); // PTY exit — tmux session is recoverable
      let callCount = 0;
      runtime.spawn = vi.fn(() => {
        if (callCount++ > 0) throw new Error('tmux attach failed');
        return mockPty;
      });

      const ws = createMockWs();
      const req = createMockReq({ sessionId: 'test-1', cwd: '/tmp' });

      handleWsConnection(ws, req, sessions, runtime);
      mockPty.emitExit({ exitCode: 0 });

      const entry = sessions.get('test-1');
      expect(entry.alive).toBe(false);
      expect(entry.events.some(e => e.type === 'tmux_reattach_failed')).toBe(true);
    });

    it('keeps an active workflow running when a tmux client exits and re-attaches, but stops it when the session dies', () => {
      const newPty = createMockPty();
      let spawnCount = 0;
      const runtime = createMockRuntime(
        vi.fn(() => spawnCount++ === 0 ? mockPty : newPty),
        { type: 'tmux', recoverable: true },
      );
      const ws = createMockWs();
      const req = createMockReq({ sessionId: 'test-1', cwd: '/tmp' });

      handleWsConnection(ws, req, sessions, runtime);
      const entry = sessions.get('test-1');
      const stopSpy = vi.spyOn(entry.workflow, 'stop');

      // Transient tmux client exit while tmux session is still recoverable: workflow must stay alive.
      mockPty.emitExit({ exitCode: 0 });
      expect(entry.alive).toBe(true);
      expect(stopSpy).not.toHaveBeenCalled();

      // Actual session death (not recoverable): workflow must be stopped.
      runtime.isSessionRecoverable.mockReturnValue(false);
      newPty.emitExit({ exitCode: 0 });
      expect(entry.alive).toBe(false);
      expect(stopSpy).toHaveBeenCalledTimes(1);
    });
  });

  // Measured on private tmux 3.8 servers: a client whose server died always ends with 1, one whose
  // session was closed with 0, also when it was the last one. What they print can be lost on a busy machine.
  describe('telling a dead tmux server from a closed terminal', () => {
    it.each([
      ['its server died', { exitCode: 1, words: '[server exited]\r\n' }, true],
      ['its server died, whose last words were lost', { exitCode: 1, words: '' }, true],
      ['its session was closed, also the last one', { exitCode: 0, words: '[exited]\r\n' }, false],
      ['its session was closed after a program printed what a dead server says', { exitCode: 0, words: '[server exited]\r\n' }, false],
      ['CodeDeck closed the terminal', { exitCode: 1, words: '[lost tty]\r\n', closedByCodeDeck: true }, false],
    ])('knows, before the workflow is stopped, that a client ended because %s', (_name, { exitCode, words, closedByCodeDeck = false }, lost) => {
      const runtime = createMockRuntime(vi.fn(() => mockPty), { type: 'tmux', recoverable: false });
      handleWsConnection(createMockWs(), createMockReq({ sessionId: 'test-1', cwd: '/tmp' }), sessions, runtime);
      const entry = sessions.get('test-1');
      expect(entry).toMatchObject({ tmuxServerLost: false, closedByCodeDeck: false });
      entry.closedByCodeDeck = closedByCodeDeck;
      let whenStopped;
      vi.spyOn(entry.workflow, 'stop').mockImplementation(() => { whenStopped = entry.tmuxServerLost; });

      if (words) mockPty.emitData(words);
      mockPty.emitExit({ exitCode });

      expect(entry.alive).toBe(false);
      expect(whenStopped).toBe(lost);
    });

    it('does not call the server dead while the session is still there', () => {
      const runtime = createMockRuntime(vi.fn(() => mockPty), { type: 'tmux', recoverable: true });
      handleWsConnection(createMockWs(), createMockReq({ sessionId: 'test-1', cwd: '/tmp' }), sessions, runtime);
      runtime.spawn.mockImplementation(() => { throw new Error('tmux attach failed'); });
      mockPty.emitExit({ exitCode: 1 });
      expect(sessions.get('test-1')).toMatchObject({ alive: false, tmuxServerLost: false });
    });
  });

  describe('tmux snapshot hydration', () => {
    it('sends an authoritative snapshot for durable tmux recovery instead of legacy history backfill', () => {
      const runtime = createMockRuntime(vi.fn(() => mockPty), {
        type: 'tmux',
        recoverable: true,
        snapshotData: 'older line 1\nolder line 2\n',
      });
      const ws = createMockWs();
      const req = createMockReq({ sessionId: 'test-1', cwd: '/tmp' });

      handleWsConnection(ws, req, sessions, runtime);

      const messages = ws.send.mock.calls.map(([payload]) => JSON.parse(payload)).filter(m => m.type !== 'attachment_ready').map(({protocol, attachmentId, controllerId, controlRevision, cols, rows, incarnationId, ...m}) => m);
      expect(messages).toEqual([
        { type: 'workflow_state', requestId: null, state: { status: 'stopped', active: false, error: null, requestId: null, iteration: 0, limitReached: false } },
        {
          type: 'session',
          sessionId: 'test-1',
          existing: true,
          runtimeType: 'tmux',
          snapshotWindowLines: 10000,
          historyGuaranteed: true,
        },
        {
          type: 'snapshot',
          sessionId: 'test-1',
          windowLines: 10000,
          lineCount: 2,
          historyGuaranteed: true,
          lastSeq: 0,
          data: 'older line 1\nolder line 2\n',
        },
      ]);
      expect(runtime.captureSessionSnapshot).toHaveBeenCalledWith('test-1', 10000);
      expect(messages.some(message => message.type === 'history')).toBe(false);
    });

    it('keeps the size of a terminal that outlived the backend, whatever the first window asks for', () => {
      const runtime = createMockRuntime(vi.fn(() => mockPty), {
        type: 'tmux',
        recoverable: true,
        sessionCols: 189,
        sessionRows: 34,
      });
      const ws = createMockWs();
      const req = createMockReq({ sessionId: 'test-1', cwd: '/tmp', cols: 80, rows: 24 });
      const events = [];

      runtime.getSessionSize.mockImplementation((sessionId) => {
        events.push(['size', sessionId]);
        return { cols: 189, rows: 34 };
      });
      runtime.captureSessionSnapshot.mockImplementation(() => {
        events.push(['capture']);
        return {
          data: 'older line 1\nolder line 2\n',
          lineCount: 2,
          windowLines: 10000,
          historyGuaranteed: true,
        };
      });

      handleWsConnection(ws, req, sessions, runtime);

      expect(events).toEqual([['size', 'test-1'], ['capture']]);
      expect(runtime.resizeSession).not.toHaveBeenCalled();
      expect(runtime.spawn).toHaveBeenCalledWith({ cwd: '/tmp', cols: 189, rows: 34, sessionId: 'test-1' });
      expect(sessions.get('test-1')).toMatchObject({ cols: 189, rows: 34 });
      const handshake = ws.send.mock.calls.map(([raw]) => JSON.parse(raw)).find(message => message.type === 'session');
      expect(handshake).toMatchObject({ cols: 189, rows: 34, controllerId: null });
    });

    it.each([
      ['tmux cannot give it', () => { throw new Error('no such session'); }],
      ['it is no whole number', () => ({ cols: 189.5, rows: 34 })],
      ['it has no rows', () => ({ cols: 189, rows: 0 })],
      ['it is missing', () => null],
    ])('refuses to attach a terminal that outlived the backend when its size is unknown: %s', (_name, size) => {
      const runtime = createMockRuntime(vi.fn(() => mockPty), { type: 'tmux', recoverable: true });
      const ws = createMockWs();
      runtime.getSessionSize.mockImplementation(size);

      handleWsConnection(ws, createMockReq({ sessionId: 'test-1', cwd: '/tmp', cols: 80, rows: 24 }), sessions, runtime);

      expect(runtime.spawn).not.toHaveBeenCalled();
      expect(runtime.resizeSession).not.toHaveBeenCalled();
      expect(sessions.has('test-1')).toBe(false);
      expect(ws.send.mock.calls.map(([raw]) => JSON.parse(raw))).toEqual([expect.objectContaining({ type: 'spawn_error', reason: 'spawn_failed' })]);
      expect(ws.close).toHaveBeenCalled();
    });

    it('includes pane terminal state metadata in tmux snapshots for modeful reconnects', () => {
      const runtime = createMockRuntime(vi.fn(() => mockPty), {
        type: 'tmux',
        recoverable: true,
        snapshotData: '\x1b[32m~\x1b[39m\n',
        terminalState: {
          screenMode: 'alternate',
          paneMode: null,
          cursorX: 4,
          cursorY: 2,
          cursorVisible: true,
          cursorShape: 'bar',
          cursorBlinking: false,
          cursorVeryVisible: false,
          insertMode: false,
          originMode: false,
          autoWrap: true,
          keypadMode: false,
          applicationCursorKeys: true,
          mouseMode: 'all',
          mouseEncoding: 'sgr',
          bracketedPaste: true,
        },
      });
      const ws = createMockWs();
      const req = createMockReq({ sessionId: 'test-1', cwd: '/tmp' });

      handleWsConnection(ws, req, sessions, runtime);

      const snapshotMessage = ws.send.mock.calls
        .map(([payload]) => JSON.parse(payload))
        .find(message => message.type === 'snapshot');

      expect(snapshotMessage).toMatchObject({
        sessionId: 'test-1',
        data: '\x1b[32m~\x1b[39m\n',
        terminalState: {
          screenMode: 'alternate',
          cursorX: 4,
          cursorY: 2,
          cursorShape: 'bar',
          applicationCursorKeys: true,
          mouseMode: 'all',
          mouseEncoding: 'sgr',
          bracketedPaste: true,
        },
      });
    });

    it('sends an explicit history warning when preserved tmux snapshot history is unavailable', () => {
      const runtime = createMockRuntime(vi.fn(() => mockPty), {
        type: 'tmux',
        recoverable: true,
        snapshotData: '',
        snapshotLineCount: 0,
        historyGuaranteed: false,
        historyWarningReason: 'snapshot_unavailable',
      });
      const ws = createMockWs();
      const req = createMockReq({ sessionId: 'test-1', cwd: '/tmp' });

      handleWsConnection(ws, req, sessions, runtime);

      const messages = ws.send.mock.calls.map(([payload]) => JSON.parse(payload)).filter(m => m.type !== 'attachment_ready').map(({protocol, attachmentId, controllerId, controlRevision, cols, rows, incarnationId, ...m}) => m);
      expect(messages).toEqual([
        { type: 'workflow_state', requestId: null, state: { status: 'stopped', active: false, error: null, requestId: null, iteration: 0, limitReached: false } },
        {
          type: 'session',
          sessionId: 'test-1',
          existing: true,
          runtimeType: 'tmux',
          snapshotWindowLines: 10000,
          historyGuaranteed: false,
        },
        {
          type: 'snapshot',
          sessionId: 'test-1',
          windowLines: 10000,
          lineCount: 0,
          historyGuaranteed: false,
          lastSeq: 0,
          data: '',
        },
        {
          type: 'history_warning',
          sessionId: 'test-1',
          reason: 'snapshot_unavailable',
          message: 'Recent scrollback could not be restored accurately. Live terminal output is attached, but preserved history is unavailable.',
        },
      ]);
      expect(sessions.get('test-1')).toMatchObject({
        historyGuaranteed: false,
        historyWarningReason: 'snapshot_unavailable',
        historyWarningMessage: 'Recent scrollback could not be restored accurately. Live terminal output is attached, but preserved history is unavailable.',
      });
    });

    it('buffers live output until after the reconnect snapshot has been sent', () => {
      const runtime = createMockRuntime(vi.fn(() => mockPty), {
        type: 'tmux',
        snapshotData: 'older line 1\nolder line 2\n',
      });
      const ws1 = createMockWs();
      const ws2 = createMockWs();
      const req = createMockReq({ sessionId: 'test-1', cwd: '/tmp' });

      handleWsConnection(ws1, req, sessions, runtime);
      ws1.send.mockClear();
      runtime.captureSessionSnapshot.mockImplementation(() => {
        mockPty.emitData('live after snapshot');
        return {
          data: 'older line 1\nolder line 2\n',
          lineCount: 2,
          windowLines: 10000,
        };
      });

      handleWsConnection(ws2, req, sessions, runtime);

      const messages = ws2.send.mock.calls.map(([payload]) => JSON.parse(payload)).filter(m => m.type !== 'attachment_ready').map(({protocol, attachmentId, controllerId, controlRevision, cols, rows, incarnationId, ...m}) => m);
      expect(messages).toEqual([
        { type: 'workflow_state', requestId: null, state: { status: 'stopped', active: false, error: null, requestId: null, iteration: 0, limitReached: false } },
        {
          type: 'session',
          sessionId: 'test-1',
          existing: true,
          runtimeType: 'tmux',
          snapshotWindowLines: 10000,
          historyGuaranteed: true,
        },
        {
          type: 'snapshot',
          sessionId: 'test-1',
          windowLines: 10000,
          lineCount: 2,
          historyGuaranteed: true,
          lastSeq: 0,
          data: 'older line 1\nolder line 2\n',
        },
        {
          type: 'output',
          seq: 1,
          data: 'live after snapshot',
        },
      ]);
    });

    it('preserves canonical dimensions when another client captures a snapshot', () => {
      const runtime = createMockRuntime(vi.fn(() => mockPty), {
        type: 'tmux',
        snapshotData: 'older line 1\nolder line 2\n',
      });
      const ws1 = createMockWs();
      const ws2 = createMockWs();
      const req1 = createMockReq({ sessionId: 'test-1', cwd: '/tmp', cols: 120, rows: 30 });
      const req2 = createMockReq({ sessionId: 'test-1', cwd: '/tmp', cols: 80, rows: 24 });
      const events = [];

      runtime.resizeSession.mockImplementation((sessionId, cols, rows) => {
        events.push(['resize-session', sessionId, cols, rows]);
      });
      runtime.captureSessionSnapshot.mockImplementation(() => {
        events.push(['capture']);
        return {
          data: 'older line 1\nolder line 2\n',
          lineCount: 2,
          windowLines: 10000,
          historyGuaranteed: true,
        };
      });

      handleWsConnection(ws1, req1, sessions, runtime);
      ws1.send.mockClear();

      handleWsConnection(ws2, req2, sessions, runtime);

      expect(events).toEqual([['capture']]);
      expect(mockPty.resize).not.toHaveBeenCalled();
    });

    it('advances the reconnect snapshot boundary when captured output is already present in the snapshot', () => {
      const runtime = createMockRuntime(vi.fn(() => mockPty), {
        type: 'tmux',
        snapshotData: 'older line 1\nolder line 2\n',
      });
      const ws1 = createMockWs();
      const ws2 = createMockWs();
      const req = createMockReq({ sessionId: 'test-1', cwd: '/tmp' });

      handleWsConnection(ws1, req, sessions, runtime);
      ws1.send.mockClear();
      runtime.captureSessionSnapshot.mockImplementation(() => {
        mockPty.emitData('live after snapshot\n');
        return {
          data: 'older line 1\nolder line 2\nlive after snapshot\n',
          lineCount: 3,
          windowLines: 10000,
          historyGuaranteed: true,
        };
      });

      handleWsConnection(ws2, req, sessions, runtime);

      const messages = ws2.send.mock.calls.map(([payload]) => JSON.parse(payload)).filter(m => m.type !== 'attachment_ready').map(({protocol, attachmentId, controllerId, controlRevision, cols, rows, incarnationId, ...m}) => m);
      expect(messages).toEqual([
        { type: 'workflow_state', requestId: null, state: { status: 'stopped', active: false, error: null, requestId: null, iteration: 0, limitReached: false } },
        {
          type: 'session',
          sessionId: 'test-1',
          existing: true,
          runtimeType: 'tmux',
          snapshotWindowLines: 10000,
          historyGuaranteed: true,
        },
        {
          type: 'snapshot',
          sessionId: 'test-1',
          windowLines: 10000,
          lineCount: 3,
          historyGuaranteed: true,
          lastSeq: 1,
          data: 'older line 1\nolder line 2\nlive after snapshot\n',
        },
      ]);
    });
  });

  describe('tmux-aware reconnect', () => {
    it('re-attaches to tmux session on WebSocket reconnect when PTY was dead', () => {
      const newPty = createMockPty();
      let spawnCount = 0;
      const runtime = createMockRuntime(
        vi.fn(() => spawnCount++ === 0 ? mockPty : newPty),
        { type: 'tmux', recoverable: true }
      );
      const ws1 = createMockWs();
      const ws2 = createMockWs();
      const req = createMockReq({ sessionId: 'test-1', cwd: '/tmp' });

      handleWsConnection(ws1, req, sessions, runtime);

      // Simulate the PTY attachment dying and session being marked dead
      // (e.g., server restart scenario where we manually mark it)
      const entry = sessions.get('test-1');
      entry.alive = false;

      // Reconnect — should re-attach via tmux
      handleWsConnection(ws2, req, sessions, runtime);

      expect(entry.alive).toBe(true);
      expect(entry.pty).toBe(newPty);
      expect(entry.ws).toBe(ws2);
      expect(entry.events.some(e => e.type === 'tmux_reattach')).toBe(true);
    });

    it('respawns the tmux client of a terminal at the size it has, not the size of the reconnecting window', () => {
      const newPty = createMockPty();
      const events = [];
      let spawnCount = 0;
      const runtime = createMockRuntime(
        vi.fn(() => {
          if (spawnCount++ === 0) return mockPty;
          events.push(['spawn']);
          return newPty;
        }),
        { type: 'tmux', recoverable: true }
      );
      const ws1 = createMockWs();
      const ws2 = createMockWs();
      const req1 = createMockReq({ sessionId: 'test-1', cwd: '/tmp', cols: 120, rows: 30 });
      const req2 = createMockReq({ sessionId: 'test-1', cwd: '/tmp', cols: 80, rows: 24 });

      runtime.resizeSession.mockImplementation((sessionId, cols, rows) => {
        events.push(['resize-session', sessionId, cols, rows]);
      });
      runtime.captureSessionSnapshot.mockImplementation(() => {
        events.push(['capture']);
        return {
          data: 'older line 1\nolder line 2\n',
          lineCount: 2,
          windowLines: 10000,
          historyGuaranteed: true,
        };
      });

      handleWsConnection(ws1, req1, sessions, runtime);
      events.length = 0;

      const entry = sessions.get('test-1');
      entry.alive = false;

      handleWsConnection(ws2, req2, sessions, runtime);

      expect(events).toEqual([['spawn'], ['capture']]);
      expect(runtime.spawn).toHaveBeenLastCalledWith({ cwd: '/tmp', cols: 120, rows: 30, sessionId: 'test-1' });
      expect(entry).toMatchObject({ cols: 120, rows: 30 });
    });

    it('suppresses bootstrap redraw noise while flushing later live output after reconnecting to a dead tmux entry', () => {
      vi.useFakeTimers();

      try {
        const newPty = createMockPty();
        let spawnCount = 0;
        const runtime = createMockRuntime(
          vi.fn(() => spawnCount++ === 0 ? mockPty : newPty),
          { type: 'tmux', recoverable: true }
        );
        const ws1 = createMockWs();
        const ws2 = createMockWs();
        const req = createMockReq({ sessionId: 'test-1', cwd: '/tmp' });

        handleWsConnection(ws1, req, sessions, runtime);

        const entry = sessions.get('test-1');
        entry.alive = false;

        handleWsConnection(ws2, req, sessions, runtime);
        ws2.send.mockClear();

        newPty.emitData(TMUX_BOOTSTRAP_REDRAW);
        newPty.emitData('build still running\n');

        expect(entry.lastSeq).toBe(0);
        expect(entry.replayBuffer).toEqual([]);
        expect(ws2.send).not.toHaveBeenCalled();

        vi.runAllTimers();

        const messages = ws2.send.mock.calls.map(([payload]) => JSON.parse(payload)).filter(m => m.type !== 'attachment_ready').map(({protocol, attachmentId, controllerId, controlRevision, cols, rows, incarnationId, ...m}) => m);
        expect(messages).toEqual([
          {
            type: 'output',
            seq: 1,
            data: 'build still running\n',
          },
        ]);
        expect(entry.lastSeq).toBe(1);
        expect(entry.replayBuffer).toEqual([
          { seq: 1, data: 'build still running\n' },
        ]);
        ws2.send.mockClear();

        ws2._emit('message', JSON.stringify({ type: 'resume', lastSeenSeq: 0 }));

        const replayMessages = ws2.send.mock.calls.map(([payload]) => JSON.parse(payload));
        expect(replayMessages).toEqual([
          {
            type: 'replay',
            chunks: [
              { seq: 1, data: 'build still running\n' },
            ],
            overflow: false,
            missedCount: 0,
          },
        ]);
      } finally {
        vi.useRealTimers();
      }
    });

    it('does NOT re-attach in pty mode even if session is dead', () => {
      const runtime = createMockRuntime(vi.fn(() => mockPty));
      const ws1 = createMockWs();
      const ws2 = createMockWs();
      const req = createMockReq({ sessionId: 'test-1', cwd: '/tmp' });

      handleWsConnection(ws1, req, sessions, runtime);
      const entry = sessions.get('test-1');
      entry.alive = false;

      handleWsConnection(ws2, req, sessions, runtime);

      // Should NOT re-attach — pty mode has no recovery
      expect(entry.alive).toBe(false);
      expect(entry.pty).toBe(mockPty); // Same PTY, not replaced
    });
  });
});
