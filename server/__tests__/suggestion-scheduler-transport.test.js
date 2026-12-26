import { EventEmitter } from 'node:events';
import { describe, expect, it, vi } from 'vitest';
import { attachBackgroundSession, handleWsConnection } from '../ws-handler.js';

const focusFrame = { type: 'suggestion_focus', active: true, inputGeneration: 0 };
const inactive = { type: 'suggestion_state', state: 'inactive' };
const visible = { type: 'suggestion_state', state: 'visible', id: 'advice-1', text: 'Check the logs.' };

function fixture() {
  const suggestions = { focus: vi.fn(), action: vi.fn(), released: vi.fn(), input: vi.fn() };
  const pty = { write: vi.fn(), resize: vi.fn(), onData: vi.fn(), onExit: vi.fn() };
  const runtime = {
    type: 'pty', spawn: vi.fn(() => pty), isSessionRecoverable: () => false,
  };
  const sessions = new Map();
  const deleted = new Set();
  const options = { suggestions, getSessionIncarnation: () => 'real-incarnation' };
  function connect(overrides = {}, query = '') {
    const ws = Object.assign(new EventEmitter(), {
      readyState: 1, bufferedAmount: 0, send: vi.fn(), close: vi.fn(),
    });
    ws.frames = () => ws.send.mock.calls.map(([raw]) => JSON.parse(raw));
    ws.states = () => ws.frames().filter(frame => frame.type === 'suggestion_state');
    ws.handshake = () => ws.frames().find(frame => frame.type === 'session');
    ws.message = value => ws.emit('message', Buffer.from(JSON.stringify(value)));
    ws.claim = () => ws.message({ type: 'claim_control', requestId: 'claim', cols: 80, rows: 24 });
    ws.input = data => ws.message({
      type: 'input', data, controlRevision: ws.frames().findLast(frame => frame.type === 'control_state').controlRevision,
    });
    ws.attached = handleWsConnection(ws, { url: '/ws/terminal?protocol=2&sessionId=real-session&cwd=/tmp' + query },
      sessions, runtime, deleted, new Set(), { ...options, ...overrides });
    return ws;
  }
  return { suggestions, pty, runtime, sessions, deleted, connect, options };
}

describe('terminal suggestion transport', () => {
  it('advertises support only where available and never sends suggestion state to an old client', () => {
    const { connect, suggestions } = fixture();
    const old = connect();
    const active = connect();
    const unsupported = connect({ suggestions: undefined });
    const companion = connect({}, '&companion=1&incarnation=real-incarnation');
    expect(active.handshake().suggestions).toBe(true);
    expect(unsupported.handshake()).not.toHaveProperty('suggestions');
    expect(companion.handshake()).not.toHaveProperty('suggestions');
    unsupported.message(focusFrame);
    expect(unsupported.frames().at(-1)).toMatchObject({ type: 'protocol_error', message: 'Unknown message type.' });
    active.claim();
    active.message(focusFrame);
    suggestions.focus.mock.calls[0][0].send(visible);
    expect(active.states()).toEqual([visible]);
    expect(old.states()).toEqual([]);
    expect(companion.states()).toEqual([]);
  });

  it.each([
    ['malformed JSON', '{', /valid JSON/], ['oversized JSON', ' '.repeat(131073), /maximum size/],
    ['missing active', JSON.stringify({ type: 'suggestion_focus', inputGeneration: 0 }), /active/],
    ['wrong active', JSON.stringify({ ...focusFrame, active: 'true' }), /active/],
    ['wrong generation', JSON.stringify({ ...focusFrame, inputGeneration: -1 }), /inputGeneration/],
    ...['sessionId', 'paneId', 'controllerId', 'text'].map(field => [
      field, JSON.stringify({ ...focusFrame, [field]: 'private-forged-value' }),
      field === 'text' ? /^text: Unexpected field$/ : /^\(unknown\): Unexpected field$/,
    ]),
  ])('rejects %s without invoking the port or echoing data', (_label, raw, issue) => {
    const { connect, suggestions } = fixture();
    const ws = connect();
    ws.claim();
    ws.emit('message', Buffer.from(raw));
    expect(ws.frames().at(-1).type).toBe('protocol_error');
    expect(ws.frames().at(-1).message).toMatch(issue);
    expect(ws.frames().at(-1).message).not.toContain('private-forged-value');
    expect(suggestions.focus).not.toHaveBeenCalled();
  });

  it('keeps observer and companion focus out of the port, even when a companion claims control', () => {
    const { connect, suggestions } = fixture();
    const observer = connect();
    const companion = connect({}, '&companion=1&incarnation=real-incarnation');
    companion.claim();
    for (const socket of [observer, companion]) {
      socket.message({ ...focusFrame, active: false });
      expect(socket.states()).toEqual([]);
      socket.message(focusFrame);
      expect(socket.states()).toEqual([inactive]);
      expect(socket.frames().some(frame => frame.type === 'protocol_error')).toBe(false);
    }
    expect(suggestions.focus).not.toHaveBeenCalled();
  });

  it('fences state across takeover and requires fresh focus when control returns', () => {
    const { connect, suggestions } = fixture();
    const a = connect();
    const b = connect();
    a.claim();
    a.message(focusFrame);
    const [connectionA, focus] = suggestions.focus.mock.calls[0];
    expect(focus).toEqual({ active: true, inputGeneration: 0 });
    expect(Object.isFrozen(connectionA)).toBe(true);
    expect(connectionA).toMatchObject({
      sessionId: 'real-session', incarnationId: 'real-incarnation', attachmentId: a.handshake().attachmentId,
    });
    expect(connectionA.controls()).toBe(true);
    expect(() => connectionA.send({ ...visible, sessionId: 'private-value' }))
      .toThrow(/^\(unknown\): Unexpected field$/);
    expect(a.states()).toEqual([]);

    b.claim();
    expect(connectionA.controls()).toBe(false);
    connectionA.send(visible);
    expect(suggestions.released.mock.calls).toEqual([[connectionA]]);
    expect(b.states()).toEqual([]);
    b.message({ ...focusFrame, inputGeneration: 1 });
    const connectionB = suggestions.focus.mock.calls[1][0];
    expect(connectionB.attachmentId).toBe(b.handshake().attachmentId);

    a.claim();
    expect(connectionA.controls()).toBe(true);
    expect(connectionB.controls()).toBe(false);
    connectionA.send(visible);
    connectionB.send(visible);
    expect(a.states()).toEqual([]);
    expect(b.states()).toEqual([]);
    expect(suggestions.released.mock.calls).toEqual([[connectionA], [connectionB]]);

    a.message({ ...focusFrame, active: false, inputGeneration: 2 });
    expect(suggestions.focus.mock.calls.at(-1)).toEqual([connectionA, { active: false, inputGeneration: 2 }]);
    a.message({ ...focusFrame, inputGeneration: 2 });
    connectionA.send(visible);
    expect(a.states()).toEqual([visible]);
  });

  it.each(['disconnect', 'end', 'delete', 'backpressure'])('releases focus exactly once on %s', action => {
    const { connect, suggestions, pty, deleted } = fixture();
    const ws = connect();
    ws.claim();
    ws.message(focusFrame);
    const [[connection]] = suggestions.focus.mock.calls;
    if (action === 'end') pty.onExit.mock.calls[0][0]({ exitCode: 0 });
    if (action === 'backpressure') {
      ws.bufferedAmount = 2 ** 21;
      connection.send(visible);
      expect(ws.close).toHaveBeenCalledWith(4008, 'slow_client_reconnect');
    }
    if (action === 'delete') {
      deleted.add('real-session');
      expect(connection.controls()).toBe(false);
    }
    if (action === 'end' || action === 'backpressure') {
      expect(suggestions.released.mock.calls).toEqual([[connection]]);
    }
    ws.readyState = 3;
    ws.emit('close');
    ws.emit('close');
    expect(suggestions.released.mock.calls).toEqual([[connection]]);
    expect(connection.controls()).toBe(false);
    connection.send(visible);
    expect(ws.states()).toEqual([]);
  });

  it('observes browser and background writes before PTY delivery without waiting for the port', async () => {
    const { connect, suggestions, pty, sessions, runtime, deleted } = fixture();
    const ws = connect();
    ws.claim();
    const sent = [];
    pty.write.mockImplementation(data => sent.push(data));
    const log = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      suggestions.input.mockImplementationOnce((_sessionId, data) => {
        expect(data).toBe('first key');
        expect(sent).toEqual([]);
        return new Promise(() => {});
      }).mockImplementationOnce(() => { throw new Error('private port failure'); })
        .mockRejectedValueOnce(new Error('private async failure'));
      ws.input('first key');
      ws.input('second key');
      attachBackgroundSession('real-session', sessions, runtime, deleted).write('workflow key');
      expect(sent).toEqual(['first key', 'second key', 'workflow key']);
      expect(suggestions.input.mock.calls).toEqual([
        ['real-session', 'first key'], ['real-session', 'second key'], ['real-session', 'workflow key'],
      ]);
      await Promise.resolve();
      expect(log).toHaveBeenCalledTimes(2);
      expect(JSON.stringify(log.mock.calls)).not.toMatch(/private|first key|second key|workflow key/);
      expect(ws.frames().some(frame => frame.type === 'protocol_error')).toBe(false);
    } finally {
      log.mockRestore();
    }
  });

  it.each([null, {}, { focus() {}, released() {}, input: true }])('rejects an invalid port before attaching', suggestions => {
    const { connect, runtime } = fixture();
    expect(() => connect({ suggestions })).toThrow(/suggestions/);
    expect(runtime.spawn).not.toHaveBeenCalled();
  });

  it('exposes the same authorized port for a remote attachment', async () => {
    const { connect, suggestions, pty } = fixture();
    const hostRuntime = {
      checkTmuxAsync: async () => ({ available: true }),
      isSessionRecoverableAsync: async () => false,
      spawnAsync: async () => pty,
      resizeSessionAsync: async () => {},
    };
    const ws = connect({ resolveHostRuntime: () => ({ host: 'remote-test', hostRuntime }) });
    await ws.attached;
    expect(ws.handshake().suggestions).toBe(true);
    ws.claim();
    await Promise.resolve();
    ws.message(focusFrame);
    const [[connection]] = suggestions.focus.mock.calls;
    expect(connection.sessionId).toBe('real-session');
    expect(connection.controls()).toBe(true);
    connection.send(visible);
    expect(ws.states()).toEqual([visible]);
  });
});

describe('suggestion insertion transport', () => {
  const action = { type: 'suggestion_action', id: visible.id, action: 'insert' };
  const insert = { type: 'suggestion_insert', id: visible.id, inputGeneration: 0 };

  it('requires an action handler on the port', () => {
    const { connect, suggestions } = fixture();
    const { focus, released, input } = suggestions;
    expect(() => connect({ suggestions: { focus, released, input } })).toThrow(/suggestions.action/);
  });

  it('passes an exact action from the controller and only sends a valid authorization to it', () => {
    const { connect, suggestions, pty } = fixture();
    const controller = connect();
    const observer = connect();
    controller.claim();
    controller.message(focusFrame);
    const [[connection]] = suggestions.focus.mock.calls;
    controller.message(action);
    expect(suggestions.action.mock.calls).toEqual([[connection, { id: action.id, action: 'insert' }]]);
    expect(() => connection.send({ ...insert, text: 'private text' })).toThrow(/text: Unexpected field/);
    connection.send(insert);
    expect(controller.frames().at(-1)).toEqual(insert);
    expect(observer.frames()).not.toContainEqual(insert);
    observer.claim();
    connection.send(insert);
    expect(controller.frames().filter(frame => frame.type === 'suggestion_insert')).toEqual([insert]);
    expect(pty.write).not.toHaveBeenCalled();
  });

  it.each([{ ...action, id: '' }, { ...action, action: 'private text' }, { ...action, privateText: 'private text' }])(
    'rejects malformed actions without exposing values to the socket or the port',
    malformed => {
      const { connect, suggestions } = fixture();
      const controller = connect();
      controller.claim();
      controller.message(malformed);
      expect(controller.frames().at(-1)).toMatchObject({
        type: 'protocol_error', message: /^(id|action|\(unknown\)):/,
      });
      expect(controller.frames().at(-1).message).not.toContain('private text');
      expect(suggestions.action).not.toHaveBeenCalled();
    },
  );

  it('answers observers and companion controllers with inactive', () => {
    const { connect, suggestions } = fixture();
    const observer = connect();
    const companion = connect({}, '&companion=1&incarnation=real-incarnation');
    companion.claim();
    for (const socket of [observer, companion]) {
      socket.message(action);
      expect(socket.frames().at(-1)).toEqual(inactive);
    }
    expect(suggestions.action).not.toHaveBeenCalled();
  });
});
