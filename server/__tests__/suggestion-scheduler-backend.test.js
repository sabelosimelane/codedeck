// Next prompt suggestions in the real backend, server/index.js, over a real socket. Invented: the
// terminals, their processes and the advisor's CLI.
import { appendFileSync, chmodSync, existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { WebSocket } from 'ws';
import { claimKey } from '../../shared/prompt-suggestions.mjs';
import { backendWorld } from './helpers/backend.js';

const world = vi.hoisted(() => ({ runtime: null, client: null, processes: null }));
vi.mock('../terminal-runtime.js', async importOriginal => {
  const real = await importOriginal();
  return { ...real, createTerminalRuntime: (...args) => world.runtime(real.createTerminalRuntime(...args)) };
});
vi.mock('../cli-naming-client.js', async importOriginal => ({ ...(await importOriginal()), createCliNamingClient: () => world.client }));
vi.mock('../prompt-suggestions/terminal-processes.js', async importOriginal => ({ ...(await importOriginal()), createTerminalProcesses: () => world.processes }));

const THREAD = '11111111-1111-4111-8111-111111111111';
const ADVICE = 'Compare the failure on the base branch.';
const HEADERS = { Host: 'localhost:43000', Origin: 'http://localhost:43000' };
const MARKER = claimKey({ hostId: 'local', sessionId: 'demo-1', paneId: '%1' });
const FOCUS = { type: 'suggestion_focus', active: true, inputGeneration: 0 };
// The bench stops the clock of the backend; the child process and the socket run in real time.
const realTimeout = setTimeout;
const pause = ms => new Promise(resolve => { realTimeout(resolve, ms); });

describe('prompt suggestions in the real backend', () => {
  let deck;
  let records;
  let sockets;
  let savedPath;

  beforeEach(() => {
    deck = backendWorld(world);
    sockets = [];
    savedPath = process.env.PATH;
    records = path.join(deck.home, 'records');
    const bin = path.join(deck.home, 'bin');
    for (const folder of [records, bin]) mkdirSync(folder);
    process.env.PATH = `${bin}:${savedPath}`;
    const cwd = realpathSync(path.join(deck.home, 'demo'));
    const rollout = path.join(deck.home, `.codex/sessions/2026/01/02/rollout-2026-01-02T03-04-05-${THREAD}.jsonl`);
    mkdirSync(path.dirname(rollout), { recursive: true });
    const event = (type, extra) => ({ type: 'event_msg', payload: { type, turn_id: 'turn-0', ...extra } });
    const rows = [
      { type: 'session_meta', payload: { id: THREAD, cwd, source: 'cli', history_mode: 'paginated' } },
      event('task_started'),
      event('item_completed', { thread_id: THREAD, item: { type: 'UserMessage', content: [{ type: 'text', text: 'Find the leak.' }] } }),
      event('item_completed', { thread_id: THREAD, item: { type: 'AgentMessage', phase: 'final_answer', content: [{ type: 'Text', text: 'It is the timer.' }] } }),
      event('task_complete'),
    ];
    appendFileSync(rollout, rows.map((row, ordinal) => `${JSON.stringify({ ordinal, ...row })}\n`).join(''));
    world.processes = {
      look: vi.fn(async () => ({ cwd, tmuxSocketPath: '/private/tmp/tmux-501/default', processes: [{ pid: 4242, argv: ['codex'], startedAt: Date.now() - 60_000 }] })),
      openFiles: async () => [rollout],
      sharesAiderHistory: async () => false,
      findRoot: async folder => folder,
    };
    const bench = world.runtime;
    world.runtime = real => ({
      ...bench(real),
      getPtySpawnStatus: () => ({ available: true, error: null }),
      getSessionIncarnation: id => deck.terminals.get(id).incarnationId,
      resizeSession: () => {},
      captureSessionSnapshot: () => ({ data: '', lineCount: 0, windowLines: 100, historyGuaranteed: true, historyWarningReason: null, historyWarningMessage: null }),
      spawn: () => ({ write: () => {}, resize: () => {}, kill: () => {}, onData: () => {}, onExit: () => {} }),
    });
    deck.terminals.add('demo-1');
  });
  afterEach(async () => {
    for (const socket of sockets) socket.terminate();
    process.env.PATH = savedPath;
    await deck.close();
  });

  function installAdvisor({ hangs = false } = {}) {
    const file = path.join(deck.home, 'bin/codex');
    const reply = JSON.stringify({ kind: 'suggestion', text: ADVICE });
    writeFileSync(file, `#!${process.execPath}
      const fs = require('node:fs');
      fs.appendFileSync(${JSON.stringify(path.join(records, 'calls'))}, process.pid + '\\n');
      fs.readFileSync(0);
      if (${hangs}) setInterval(() => {}, 1000);
      else for (const line of [{ type: 'thread.started', thread_id: 't' }, { type: 'turn.started' }, { type: 'item.completed', item: { type: 'agent_message', text: ${JSON.stringify(reply)} } }, { type: 'turn.completed' }]) console.log(JSON.stringify(line));
    `);
    chmodSync(file, 0o755);
  }
  const calls = () => (existsSync(path.join(records, 'calls')) ? readFileSync(path.join(records, 'calls'), 'utf8').trim().split('\n').map(Number) : []);
  const marker = () => deck.db.prepare('SELECT value FROM configs WHERE key = ?').get(MARKER)?.value ?? null;

  async function until(check, what) {
    for (let round = 0; round < 600; round += 1) {
      if (check()) return;
      await deck.advance(100);
      await pause(10);
    }
    throw new Error(`${what} did not come`);
  }
  async function choose(enabled = {}) {
    const url = '/api/prompt-suggestions/settings';
    const { body } = await deck.send('get', url, undefined, HEADERS);
    const saved = await deck.send('put', url, { ...body, agentId: deck.agent().id, enabled: { ...body.enabled, ...enabled } }, HEADERS);
    expect(saved.status).toBe(200);
  }
  /** A browser that opens the terminal and takes control of it. */
  async function open(query = '') {
    const frames = [];
    const socket = new WebSocket(`ws://127.0.0.1:${deck.port()}/ws/terminal?protocol=2&sessionId=demo-1&cwd=${encodeURIComponent(deck.home)}&cols=80&rows=24${query}`, { headers: HEADERS });
    sockets.push(socket);
    socket.on('message', data => frames.push(JSON.parse(data)));
    const say = message => socket.send(JSON.stringify(message));
    await until(() => frames.some(({ type }) => type === 'attachment_ready'), 'the attachment');
    say({ type: 'claim_control', requestId: 'claim', cols: 80, rows: 24 });
    await until(() => frames.some(({ type, requestId }) => type === 'control_state' && requestId === 'claim'), 'control');
    return { socket, say, frames, states: () => frames.filter(({ type }) => type === 'suggestion_state') };
  }
  const reaches = (view, state) => until(() => view.states().at(-1)?.state === state, `the state ${state}`);

  it('offers suggestions in the handshake and answers a focus with one suggestion, once across a restart', async () => {
    installAdvisor();
    await deck.boot();
    await choose();
    const view = await open();
    expect(view.frames.find(({ type }) => type === 'session').suggestions).toBe(true);
    expect(view.states()).toEqual([]);
    view.say(FOCUS);
    await reaches(view, 'visible');
    expect(view.states().at(-1).text).toBe(ADVICE);
    expect(calls()).toHaveLength(1);
    const claimed = marker();
    expect(JSON.parse(claimed).identity).toMatchObject({ sessionId: 'demo-1', conversationId: THREAD, turnId: 'turn-0' });

    // Losing the socket is not the end of the terminal.
    view.socket.terminate();
    await deck.advance(1000);
    expect(marker()).toBe(claimed);

    await deck.end();
    await deck.boot();
    const next = await open();
    next.say(FOCUS);
    await reaches(next, 'finished');
    expect(calls()).toHaveLength(1);
    expect(marker()).toBe(claimed);

    expect((await deck.send('delete', '/api/terminal/demo-1')).status).toBe(200);
    expect(marker()).toBeNull();
  }, 60_000);

  it.each([
    ['no advisor is chosen', async () => {}],
    ['the provider is switched off', () => choose({ codex: false })],
  ])('makes no call and looks at no process when %s', async (_name, configure) => {
    installAdvisor();
    await deck.boot();
    await configure();
    const view = await open();
    view.say(FOCUS);
    await reaches(view, 'inactive');
    await deck.advance(5000);
    expect(world.processes.look).not.toHaveBeenCalled();
    expect(calls()).toEqual([]);
    expect(marker()).toBeNull();
  }, 30_000);

  it('makes no call while a driver has the terminal, also when that driver waits for its owner', async () => {
    installAdvisor();
    const { incarnationId, paneId } = deck.terminals.get('demo-1');
    const agent = deck.agent();
    const drivers = deck.store();
    const driver = drivers.start(() => ({
      sessionId: 'demo-1', incarnationId, paneId, agentCli: 'codex', objective: 'Find the cause', agentId: agent.id,
      agentName: agent.name, agentRevision: agent.revision, effort: 'high', promptCap: 15,
    }));
    await deck.boot();
    await choose();
    const view = await open();
    view.say(FOCUS);
    await reaches(view, 'inactive');
    deck.store().ask(driver.id, { lastSeq: deck.store().get(driver.id).lastSeq, message: 'Approve the deploy?', reason: 'It needs the owner' });
    await deck.advance(5000);
    expect(calls()).toEqual([]);
  }, 30_000);

  it('ends a running request when the backend is told to stop', async () => {
    installAdvisor({ hangs: true });
    await deck.boot();
    await choose();
    const view = await open();
    view.say(FOCUS);
    await until(() => calls().length === 1, 'the call');
    deck.signal();
    await until(() => deck.exit.mock.calls.length > 0, 'the exit');
    expect(deck.exit).toHaveBeenCalledWith(0);
    expect(() => process.kill(calls()[0], 0)).toThrow(/ESRCH/);
  }, 60_000);
});
