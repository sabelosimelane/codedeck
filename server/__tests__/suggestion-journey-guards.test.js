// What next prompt suggestions must never do, at the real boundaries: the whole backend over HTTP and
// a socket, SQLite rows, and real advisor processes. The happy paths and the races have suites of their own.
import { execFileSync } from 'node:child_process';
import fs, { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { WebSocket } from 'ws';
import {
  backgroundIssues, backgroundKey, claimKey, firstUseSettings, settingsKey, SUGGESTION_PROVIDERS,
} from '../../shared/prompt-suggestions.mjs';
import { createClaimStore } from '../prompt-suggestions/claim-store.js';
import { buildContextPacket } from '../prompt-suggestions/packet.js';
import { createMuseReader } from '../prompt-suggestions/readers/muse.js';
import { createOpencodeReader } from '../prompt-suggestions/readers/opencode.js';
import { correlateTurns } from '../prompt-suggestions/turns.js';
import { createAdvisorBench } from './helpers/advisor-bench.js';
import { backendWorld } from './helpers/backend.js';

const world = vi.hoisted(() => ({ runtime: null, client: null, processes: null }));
vi.mock('../terminal-runtime.js', async importOriginal => {
  const real = await importOriginal();
  return { ...real, createTerminalRuntime: (...args) => world.runtime(real.createTerminalRuntime(...args)) };
});
vi.mock('../cli-naming-client.js', async importOriginal => ({ ...(await importOriginal()), createCliNamingClient: () => world.client }));
vi.mock('../prompt-suggestions/terminal-processes.js', async importOriginal => ({ ...(await importOriginal()), createTerminalProcesses: () => world.processes }));

const THREAD = '11111111-1111-4111-8111-111111111111';
const PRIVATE = 'PRIVATE-VALUE-4711';
const HEADERS = { Host: 'localhost:43000', Origin: 'http://localhost:43000' };
const FOCUS = { type: 'suggestion_focus', active: true, inputGeneration: 0 };
// The backend's clock is stopped by its helper; child processes and sockets run in real time.
const realTimeout = setTimeout;
const pause = ms => new Promise(resolve => { realTimeout(resolve, ms); });

const runs = pid => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if (error.code !== 'ESRCH') throw error;
    return false;
  }
};

describe('the whole backend', () => {
  let deck;
  let sockets;
  let savedPath;
  let readPane;
  let readTranscript;
  let record;

  beforeEach(() => {
    deck = backendWorld(world);
    sockets = [];
    savedPath = process.env.PATH;
    record = path.join(deck.home, 'advisor-pids');
    const bin = path.join(deck.home, 'bin');
    mkdirSync(bin);
    process.env.PATH = `${bin}:${savedPath}`;
    // An advisor that never answers, with a process of its own.
    writeFileSync(path.join(bin, 'codex'), `#!${process.execPath}
      const child = require('node:child_process').spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
      require('node:fs').writeFileSync(${JSON.stringify(record)}, process.pid + ' ' + child.pid);
      setInterval(() => {}, 1000);
    `);
    chmodSync(path.join(bin, 'codex'), 0o755);

    const cwd = realpathSync(path.join(deck.home, 'demo'));
    const rollout = path.join(deck.home, `.codex/sessions/2026/01/02/rollout-2026-01-02T03-04-05-${THREAD}.jsonl`);
    mkdirSync(path.dirname(rollout), { recursive: true });
    const event = (type, extra) => ({ type: 'event_msg', payload: { type, turn_id: 'turn-0', ...extra } });
    writeFileSync(rollout, [
      { type: 'session_meta', payload: { id: THREAD, cwd, source: 'cli', history_mode: 'paginated' } },
      event('task_started'),
      event('item_completed', { thread_id: THREAD, item: { type: 'UserMessage', content: [{ type: 'text', text: 'Find the leak.' }] } }),
      event('item_completed', { thread_id: THREAD, item: { type: 'AgentMessage', phase: 'final_answer', content: [{ type: 'Text', text: 'It is the timer.' }] } }),
      event('task_complete'),
    ].map((row, ordinal) => `${JSON.stringify({ ordinal, ...row })}\n`).join(''));

    readTranscript = vi.fn(async () => [rollout]);
    world.processes = {
      look: vi.fn(async () => ({ cwd, tmuxSocketPath: '/private/tmp/tmux-501/default', processes: [{ pid: 4242, argv: ['codex'], startedAt: Date.now() - 60_000 }] })),
      openFiles: readTranscript,
      sharesAiderHistory: async () => false,
      findRoot: async folder => folder,
    };
    const bench = world.runtime;
    world.runtime = real => {
      const runtime = bench(real);
      readPane = vi.fn(runtime.readDriverPane);
      return {
        ...runtime,
        readDriverPane: readPane,
        getPtySpawnStatus: () => ({ available: true, error: null }),
        getSessionIncarnation: id => deck.terminals.get(id).incarnationId,
        resizeSession: () => {},
        captureSessionSnapshot: () => ({ data: '', lineCount: 0, windowLines: 100, historyGuaranteed: true, historyWarningReason: null, historyWarningMessage: null }),
        spawn: () => ({ write: () => {}, resize: () => {}, kill: () => {}, onData: () => {}, onExit: () => {} }),
      };
    };
    deck.terminals.add('demo-1');
  });
  afterEach(async () => {
    for (const socket of sockets) socket.terminate();
    process.env.PATH = savedPath;
    await deck.close();
  });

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
  async function open() {
    const frames = [];
    const socket = new WebSocket(`ws://127.0.0.1:${deck.port()}/ws/terminal?protocol=2&sessionId=demo-1&cwd=${encodeURIComponent(deck.home)}&cols=80&rows=24`, { headers: HEADERS });
    sockets.push(socket);
    socket.on('message', data => frames.push(JSON.parse(data)));
    const say = message => socket.send(JSON.stringify(message));
    await until(() => frames.some(({ type }) => type === 'attachment_ready'), 'the attachment');
    say({ type: 'claim_control', requestId: 'claim', cols: 80, rows: 24 });
    await until(() => frames.some(({ type, requestId }) => type === 'control_state' && requestId === 'claim'), 'control');
    const of = type => frames.filter(frame => frame.type === type);
    return { socket, say, frames, of, state: () => of('suggestion_state').at(-1)?.state };
  }
  async function advisorPids() {
    await until(() => existsSync(record) && readFileSync(record, 'utf8').includes(' '), 'the advisor');
    return readFileSync(record, 'utf8').split(' ').map(Number);
  }

  it.each([
    ['every switch is off', () => choose(Object.fromEntries(SUGGESTION_PROVIDERS.map(provider => [provider, false])))],
    ['no advisor is chosen', async () => {}],
  ])('looks at no terminal, process or transcript when %s', async (_name, configure) => {
    await deck.boot();
    await configure();
    const view = await open();
    view.say(FOCUS);
    await until(() => view.state() === 'inactive', 'the state inactive');
    await deck.advance(5000);
    expect(readPane).not.toHaveBeenCalled();
    expect(world.processes.look).not.toHaveBeenCalled();
    expect(readTranscript).not.toHaveBeenCalled();
    expect(existsSync(record)).toBe(false);
    expect(view.of('suggestion_state')).toHaveLength(1);
  }, 30_000);

  it('does nothing for a client that never reports focus, and sends it no suggestion frame', async () => {
    await deck.boot();
    await choose();
    const view = await open();
    view.say({ type: 'user_activity' });
    view.say({ type: 'input', data: 'x', controlRevision: view.of('control_state').at(-1).controlRevision });
    await deck.advance(5000);
    expect(view.frames.filter(({ type }) => type.startsWith('suggestion'))).toEqual([]);
    expect(view.of('protocol_error')).toEqual([]);
    expect(readPane).not.toHaveBeenCalled();
    expect(existsSync(record)).toBe(false);
  }, 30_000);

  it('leaves no advisor and no process of it when the backend ends without a signal', async () => {
    await deck.boot();
    await choose();
    const view = await open();
    view.say(FOCUS);
    const pids = await advisorPids();
    expect(pids.map(runs)).toEqual([true, true]);
    try {
      // What Node runs when an uncaught error, or process.exit after a shutdown that took too long, ends it.
      deck.signal('exit');
      await pause(300);
      expect(pids.map(runs)).toEqual([false, false]);
    } finally {
      for (const pid of pids) if (runs(pid)) process.kill(pid, 'SIGKILL');
    }
  }, 60_000);

  it('ends a running advisor with its processes when the last switch goes off', async () => {
    await deck.boot();
    await choose();
    const view = await open();
    view.say(FOCUS);
    const pids = await advisorPids();
    await choose(Object.fromEntries(SUGGESTION_PROVIDERS.map(provider => [provider, false])));
    await until(() => !pids.some(runs), 'the end of the advisor');
    await until(() => view.state() === 'inactive', 'the state inactive');
    readPane.mockClear();
    await deck.advance(3000);
    expect(readPane).not.toHaveBeenCalled();
  }, 60_000);

  it('answers each malformed frame with an error that repeats no value, and goes on', async () => {
    await deck.boot();
    await choose();
    const view = await open();
    const action = { type: 'suggestion_action', id: 'example-1', action: 'insert' };
    const without = (message, field) => Object.fromEntries(Object.entries(message).filter(([name]) => name !== field));
    const bad = [
      { ...FOCUS, active: PRIVATE }, without(FOCUS, 'active'),
      ...[PRIVATE, -1, 1.5, null].map(inputGeneration => ({ ...FOCUS, inputGeneration })), without(FOCUS, 'inputGeneration'),
      { ...FOCUS, [PRIVATE]: PRIVATE },
      { ...action, id: `${PRIVATE} !` }, { ...action, id: null }, without(action, 'id'),
      { ...action, action: PRIVATE }, without(action, 'action'), { ...action, text: PRIVATE },
      // Messages only the backend may send.
      { type: 'suggestion_insert', id: PRIVATE, inputGeneration: 0 }, { type: 'suggestion_state', state: 'visible', id: PRIVATE, text: PRIVATE },
    ];
    for (const [index, message] of bad.entries()) {
      view.say(message);
      await until(() => view.of('protocol_error').length === index + 1, `the refusal of frame ${index}`);
    }
    expect(JSON.stringify(view.frames)).not.toContain(PRIVATE);
    expect(JSON.stringify(deck.output)).not.toContain(PRIVATE);
    expect(view.of('suggestion_state')).toEqual([]);
    expect(existsSync(record)).toBe(false);
    expect(view.socket.readyState).toBe(WebSocket.OPEN);
  }, 60_000);

  it('shows reserved settings through no config, assistant, workflow or eval route', async () => {
    await deck.boot();
    const agentId = deck.agent().id;
    const rows = new Map([
      [settingsKey, JSON.stringify({ ...firstUseSettings(), revision: 1, agentId })],
      [backgroundKey(agentId), JSON.stringify({ agentId, agentRevision: 1, revision: 1, mode: 'explicit', executable: `/opt/${PRIVATE}`, args: [PRIVATE] })],
      [claimKey({ hostId: 'local', sessionId: 'demo-1', paneId: '%1' }), JSON.stringify(PRIVATE)],
    ]);
    const put = deck.db.prepare('INSERT INTO configs (key, value) VALUES (?, ?)');
    for (const [key, value] of rows) put.run(key, value);

    const routes = (await getRoutes(deck)).filter(route => /^\/api\/(?:config|assistant|pipelines|evals|projects)\b/.test(route));
    // The list would be empty, and prove nothing, if the way Express keeps its routes changed.
    for (const known of ['/api/config', '/api/pipelines/settings', '/api/evals/cases', '/api/assistant/settings']) expect(routes).toContain(known);
    for (const route of [...routes, '/api/assistant/situation?project=demo', ...[...rows.keys()].map(key => `/api/config/${encodeURIComponent(key)}`)]) {
      const { text = '' } = await deck.send('get', route, undefined, HEADERS);
      expect(text.includes(PRIVATE), route).toBe(false);
      expect(/prompt(?:Suggestions|Advisor|LastTurn)\.v1.*"value"/.test(text), route).toBe(false);
    }
    for (const key of rows.keys()) {
      const url = `/api/config/${encodeURIComponent(key)}`;
      expect((await deck.send('put', url, { value: 'changed' }, HEADERS)).status).toBe(403);
      expect((await deck.send('delete', url, undefined, HEADERS)).status).toBe(403);
    }
    const stored = deck.db.prepare("SELECT key, value FROM configs WHERE key LIKE 'prompt%'").all();
    expect(new Map(stored.map(({ key, value }) => [key, value]))).toEqual(rows);
  }, 60_000);
});

/** Every GET path without a parameter that the running backend answers. */
async function getRoutes(deck) {
  const emit = vi.spyOn(net.Server.prototype, 'emit');
  await deck.send('get', '/api/config', undefined, HEADERS);
  const server = emit.mock.contexts.find((_context, index) => emit.mock.calls[index][0] === 'request');
  emit.mockRestore();
  const [app] = server.listeners('request');
  const found = new Set();
  const walk = stack => {
    for (const layer of stack) {
      if (layer.route?.methods.get) for (const route of [layer.route.path].flat()) if (typeof route === 'string' && !route.includes(':')) found.add(route);
      if (layer.handle?.stack) walk(layer.handle.stack);
    }
  };
  walk(app._router.stack);
  return [...found];
}

describe('stored records', () => {
  let bench;
  beforeEach(() => { bench = createAdvisorBench(); });
  afterEach(() => bench.close());

  /** Every place in a record, as a path of names. */
  const places = (value, at = []) => (value !== null && typeof value === 'object' && !Array.isArray(value)
    ? Object.entries(value).flatMap(([name, inner]) => [[...at, name], ...places(inner, [...at, name])]) : []);
  function changed(value, [name, ...rest], change) {
    const copy = { ...value };
    if (rest.length > 0) copy[name] = changed(copy[name], rest, change);
    else change(copy, name);
    return copy;
  }

  it('are refused for each field that is missing or wrong, by its name and never its value', () => {
    const { id: agentId, revision: agentRevision } = bench.saveAgent({ name: 'Advisor', launchCommand: 'command claude' });
    const scope = { hostId: 'local', sessionId: 'demo-1', paneId: '%1' };
    const claims = createClaimStore(bench.db);
    const put = bench.db.prepare('INSERT INTO configs (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value');
    const records = [
      [settingsKey, { ...firstUseSettings(), revision: 1, agentId }, () => bench.settings.settings()],
      [backgroundKey(agentId), { agentId, agentRevision, revision: 1, mode: 'explicit', executable: '/opt/example/advisor', args: ['--text'] }, () => bench.settings.background(agentId)],
      [claimKey(scope), { identity: { ...scope, incarnationId: THREAD, provider: 'codex', conversationId: 'c', turnId: 't' }, ordinal: 1 }, () => claims.read(scope)],
    ];
    let checked = 0;
    for (const [key, good, read] of records) {
      put.run(key, JSON.stringify(good));
      expect(read()).toEqual(good);
      const changes = [(copy, name) => { delete copy[name]; }, (copy, name) => { copy[name] = null; }, (copy, name) => { copy[name] = { [PRIVATE]: PRIVATE }; }];
      for (const place of places(good)) {
        for (const change of changes) {
          const value = JSON.stringify(changed(good, place, change));
          // No advisor is a valid choice.
          if (key === settingsKey && value.includes('"agentId":null')) continue;
          put.run(key, value);
          let error;
          try { read(); } catch (thrown) { error = thrown; }
          expect(error?.name, `${key} ${place.join('.')}`).toBe('SuggestionRecordError');
          expect(error.fields.some(field => field.startsWith(place.join('.'))), `${place.join('.')} in ${error.fields}`).toBe(true);
          expect(error.message).not.toContain(PRIVATE);
          // Refused, and not repaired.
          expect(bench.db.prepare('SELECT value FROM configs WHERE key = ?').get(key).value).toBe(value);
          checked += 1;
        }
      }
    }
    expect(checked).toBe((11 * 3 - 1) + 6 * 3 + 9 * 3);
  });
});

describe('credentials in a conversation', () => {
  const packetFor = text => buildContextPacket({
    conversation: { conversationId: 'c', cwd: '/srv/app', fromStart: true, continuous: true, turns: [{ turnId: 't', ordinal: 1, user: 'Look at the output.', assistant: text, status: 'completed' }] },
    instructions: [],
  });

  // Invented values in the formats these services use, put together here so that no scanner takes them for real ones.
  it.each([
    ['AWS secret in the environment', `AWS_SECRET_ACCESS_KEY=${'aB3/'.repeat(10)}`],
    ['AWS secret in its credentials file', `aws_secret_access_key = ${'aB3/'.repeat(10)}`],
    ['named token', `export DEPLOY_TOKEN="${'a1b2'.repeat(6)}"`],
    ['private key value', `private_key: ${'a1b2'.repeat(8)}`],
    ['short passwd', 'passwd=hunter'],
    ['quoted passwd', '"db_passwd": "two words"'],
    ['passwd below a path', 'secret/db_passwd=hunter'],
    ['passwd named by a path', '/prod/app/passwd: hunter'],
    ['passwd in escaped JSON', String.raw`{\"passwd\":\"hunter\"}`],
    ['GitLab token', ['glpat', 'a1B2'.repeat(5)].join('-')],
    ['Stripe key', ['sk', 'live', 'a1B2'.repeat(6)].join('_')],
    ['Google key', `AIza${'a1B2c'.repeat(7)}`],
    ['npm token', ['npm', 'a1B2'.repeat(9)].join('_')],
  ])('withholds a reply with a %s', (_name, secret) => {
    expect(packetFor(`It printed ${secret} and stopped.`)).toEqual({ state: 'withheld', reason: 'unsafe_context' });
  });

  it.each([
    'The lexer sets next_token = lexer.advance_token() twice.', 'Set MAX_TOKENS=4096 first.', 'Read process.env.DEPLOY_TOKEN; it is unset.',
    'export DEPLOY_TOKEN=<your token>', 'The task is npm_config_cache.', 'private_key: string',
    'cat: /etc/passwd: Permission denied',
  ])('keeps ordinary text: %s', text => {
    expect(packetFor(text).state).toBe('ready');
  });
});

describe('a last request without text, such as an image alone', () => {
  const cwd = '/srv/app';
  const EARLIER = ['Find the leak.', 'It is the timer.'];
  let home;
  beforeEach(() => { home = mkdtempSync(path.join(realpathSync('/tmp'), 'cd-blank-')); });
  afterEach(() => { rmSync(home, { recursive: true, force: true }); });

  const outcome = conversation => {
    const result = buildContextPacket({ conversation: correlateTurns(conversation), instructions: [] });
    return result.state === 'ready' ? result.packet.currentRequest : result.reason;
  };

  /** Two completed OpenCode turns, the second asked with these parts. */
  function opencode(parts) {
    mkdirSync(path.join(home, '.local/share/opencode'), { recursive: true });
    const db = new Database(path.join(home, '.local/share/opencode/opencode.db'));
    try {
      db.exec(`CREATE TABLE session (id TEXT PRIMARY KEY, parent_id TEXT, directory TEXT, title TEXT);
        CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT, time_created INTEGER, data TEXT);
        CREATE TABLE part (id TEXT PRIMARY KEY, message_id TEXT, session_id TEXT, data TEXT);`);
      db.prepare('INSERT INTO session VALUES (?, NULL, ?, ?)').run('ses_a', cwd, 'Invented');
      const text = value => [{ type: 'text', text: value }];
      const answered = parentID => ({ role: 'assistant', parentID, finish: 'stop', time: { completed: 9 } });
      const messages = [['msg_1', { role: 'user' }, text(EARLIER[0])], ['msg_2', answered('msg_1'), text(EARLIER[1])],
        ['msg_3', { role: 'user' }, parts], ['msg_4', answered('msg_3'), text('It shows a graph.')]];
      messages.forEach(([id, data, own], order) => {
        db.prepare('INSERT INTO message VALUES (?, ?, ?, ?)').run(id, 'ses_a', order, JSON.stringify(data));
        own.forEach((part, index) => db.prepare('INSERT INTO part VALUES (?, ?, ?, ?)').run(`prt_${order}_${index}`, id, 'ses_a', JSON.stringify(part)));
      });
    } finally {
      db.close();
    }
    return outcome(createOpencodeReader({ home, fs, Database }).conversation({ conversationId: 'ses_a', cwd }));
  }

  it.each([
    ['no part', []],
    ['an image', [{ type: 'file', mime: 'image/png' }]],
    ['an image and what OpenCode adds to it', [{ type: 'text', text: 'Read the file', synthetic: true }, { type: 'file', mime: 'image/png' }]],
    ['blank text', [{ type: 'text', text: ' ' }]],
  ])('is no reason to advise on the turn before it: OpenCode with %s', (_name, parts) => {
    expect(opencode(parts)).toBe('incomplete_history');
  });

  it.each([
    ['its own text', [{ type: 'text', text: 'Continue', synthetic: true }]],
    ['a compaction', [{ type: 'compaction', auto: true }]],
  ])('is still told from what OpenCode sends by itself: %s', (_name, parts) => {
    expect(opencode(parts)).toBe(EARLIER[0]);
  });

  it('is no reason to advise on the turn before it: Muse', () => {
    const run = (n, kind, fields = {}) => ({ payload_type: 'runtime.session', payload: { kind: 'run', run_id: `run-${n}`, event: { kind, ...fields } } });
    const turn = (n, content, reply) => [
      { payload_type: 'runtime.user_intent.accepted', payload: { intent_id: `intent-${n}`, source_session_id: THREAD, surface: 'main', semantic_kind: { kind: 'chat' }, model_messages: [{ content }] } },
      { ...run(n, 'started'), id: `start-${n}` },
      { payload_type: 'runtime.user_intent.materialized', payload: { intent_id: `intent-${n}`, source_session_id: THREAD, outcome: { kind: 'top_level_turn_started', run_id: `run-${n}`, run_started_session_record_id: `start-${n}` } } },
      run(n, 'assistant_message_committed', { message_id: `reply-${n}`, text: reply }),
      run(n, 'terminal', { terminal: 'completed' }),
    ];
    const rows = [
      { payload_type: 'session.started', payload: { previous_session_stream: null } },
      { payload_type: 'runtime.session.route_facts', payload: { record: { cwd } } },
      ...turn(1, [{ kind: 'text', text: EARLIER[0] }], EARLIER[1]),
      ...turn(2, [{ kind: 'image' }], 'It shows a graph.'),
    ].map((row, index) => JSON.stringify({ id: `record-${index}`, ...row, sequence: index + 1, stream: { kind: 'session', id: THREAD } }));
    const folder = path.join(home, '.local/share/muse/sessions/2026/12/26', THREAD);
    mkdirSync(folder, { recursive: true });
    writeFileSync(path.join(folder, 'session.jsonl'), `${rows.join('\n')}\n`);
    expect(outcome(createMuseReader({ home, fs }).conversation({ conversationId: THREAD, cwd }))).toBe('incomplete_history');
  });
});

describe('credentials in a background command', () => {
  it.each([
    ['glpat', 'a1B2'.repeat(5)].join('-'), ['sk', 'live', 'a1B2'.repeat(6)].join('_'), `AIza${'a1B2c'.repeat(7)}`, ['npm', 'a1B2'.repeat(9)].join('_'),
  ])('are refused by their place, without the value (%#)', secret => {
    const issues = backgroundIssues({ agentId: THREAD, agentRevision: 1, revision: 0, mode: 'explicit', executable: '/opt/example/advisor', args: ['--text', secret] }, { agentId: THREAD });
    expect(issues.map(({ field }) => field)).toEqual(['args.1']);
    expect(JSON.stringify(issues)).not.toContain(secret);
  });
});

const tmux = (() => {
  try {
    return execFileSync('/usr/bin/which', ['tmux'], { encoding: 'utf8' }).trim();
  } catch {
    // Without tmux there is nothing the advisor could reach; the test says that it was skipped.
    return null;
  }
})();

describe.skipIf(process.platform !== 'darwin' || tmux === null)('an explicit advisor', () => {
  it('cannot type into a real tmux pane, write to the project or read CodeDeck\'s state', async () => {
    const bench = createAdvisorBench();
    // A socket path has to be short.
    const folder = mkdtempSync('/tmp/cd-guard-');
    const own = (...args) => execFileSync(tmux, ['-S', path.join(folder, 's'), '-f', '/dev/null', ...args], { encoding: 'utf8' });
    try {
      own('new-session', '-d', '-s', 'demo', '-x', '80', '-y', '24', '/bin/cat');
      writeFileSync(path.join(bench.home, '.codedeck.db'), PRIVATE);
      const executable = bench.installCli('advisor', `
        const { spawnSync } = require('node:child_process');
        const fs = require('node:fs');
        const attempt = action => { try { action(); return 'done'; } catch (error) { return error.code; } };
        fs.readFileSync(0);
        const typed = spawnSync(${JSON.stringify(tmux)}, ['-S', ${JSON.stringify(path.join(folder, 's'))}, 'send-keys', '-t', 'demo', 'intruder'], { encoding: 'utf8' });
        const text = [
          typed.error ? 'not run' : typed.status === 0 ? 'typed' : 'refused',
          attempt(() => fs.writeFileSync(${JSON.stringify(path.join(bench.project, 'intruder.txt'))}, 'x')),
          attempt(() => fs.readFileSync(${JSON.stringify(path.join(bench.home, '.codedeck.db'))})),
          process.env.TMUX === undefined ? 'no tmux' : 'tmux',
        ].join(', ');
        console.log(JSON.stringify({ kind: 'suggestion', text }));
      `);
      const agent = bench.saveAgent({ name: 'Own', launchCommand: '/opt/example/agent' });
      bench.saveExplicit(agent.id, executable, []);
      bench.selectAdvisor(agent.id);
      const service = bench.service({ environment: { TMUX: `${folder}/s,1,0` } });
      expect(await service.suggest(bench.context)).toMatchObject({ status: 'suggestion', text: 'refused, EPERM, EPERM, no tmux' });
      // The same command from outside the sandbox does type, so the refusal above was the sandbox's.
      expect(own('capture-pane', '-p', '-t', 'demo')).not.toContain('intruder');
      own('send-keys', '-t', 'demo', 'allowed');
      await vi.waitFor(() => expect(own('capture-pane', '-p', '-t', 'demo')).toContain('allowed'));
      expect(readdirSync(bench.project)).toEqual(['original.txt']);
    } finally {
      try { own('kill-server'); } finally {
        rmSync(folder, { recursive: true, force: true });
        await bench.close();
      }
    }
  }, 30_000);
});
