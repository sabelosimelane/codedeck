// Suggestions from a browser socket to a real advisor process. Real: the loopback WebSockets, the socket
// handler, the suggestion service with all it wires, file SQLite, the transcripts on disk and the child
// processes. Harness inputs: the process table, agent transcript and advisor program. Tests can
// supply the real terminal runtime or use a fixture that models its screen and records writes.
import fs from 'node:fs';
import { createServer } from 'node:http';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { vi } from 'vitest';
import { WebSocket, WebSocketServer } from 'ws';
import { requireStateMessage } from '../../../shared/suggestion-protocol.mjs';
import { SUGGESTION_PROVIDERS } from '../../../shared/prompt-suggestions.mjs';
import { createPromptSuggestionService } from '../../prompt-suggestions/service.js';
import { handleWsConnection } from '../../ws-handler.js';
import { createAdvisorBench } from './advisor-bench.js';
import { benchTerminals } from './driver-bench.js';
import { PROVIDER_COMMANDS, PROVIDER_FIXTURES, turnTuple } from './suggestion-providers.js';

export const uuid = n => `${String(n).repeat(8)}-1111-4111-8111-111111111111`;
export const RULES = 'Reproduce a defect before fixing it.\n';
// The scheduler looks once per second; here a second of its clock takes 50 ms.
const SPEED = 20;
const PATIENCE = 12_000;
const wait = ms => new Promise(resolve => { setTimeout(resolve, ms); });

/** Synchronize pane changes with the Claude or Codex reader, without replacing the transcript. */
export function onTranscriptRead(transcript, afterRead) {
  const readFile = fs.readFileSync;
  vi.spyOn(fs, 'readFileSync').mockImplementation((file, ...args) => {
    const contents = readFile(file, ...args);
    if (file === transcript) afterRead();
    return contents;
  });
}

/** Waits until `look` gives something, and says what was waited for when it never does. */
export async function until(look, what) {
  const end = performance.now() + PATIENCE;
  for (;;) {
    const found = look();
    if (found) return found;
    if (performance.now() > end) throw new Error(`waited in vain for ${typeof what === 'function' ? what() : what}`);
    await wait(10);
  }
}

/** The advisor's program: it records that it started and with what, then does what `mode` says. */
const advisorSource = (port, explicit = false) => `
const fs = require('node:fs');
const http = require('node:http');
const input = fs.readFileSync(0, 'utf8');
const { context } = JSON.parse(input.slice(input.indexOf('{')));
const answer = value => console.log(${explicit ? 'value' : "JSON.stringify({ type: 'result', is_error: false, result: value })"});
const suggest = () => answer(JSON.stringify({ kind: 'suggestion', text: 'Go on after: ' + context.currentRequest }));
function request(path, body, handle) {
  const req = http.request({ hostname: '127.0.0.1', port: ${port}, path, method: body ? 'POST' : 'GET', agent: false }, res => {
    res.setEncoding('utf8');
    let value = '';
    res.on('data', chunk => { value += chunk; });
    res.on('end', () => handle(value));
  });
  req.end(body);
}
function waitForRelease(value) {
  if (value === 'released') suggest();
  else setTimeout(() => request('/release', null, waitForRelease), 10);
}
request('/start', JSON.stringify({ pid: process.pid, input, executable: process.argv[1], args: process.argv.slice(2) }), mode => {
  if (mode === 'none') answer(JSON.stringify({ kind: 'none' }));
  else if (mode === 'chatter') answer('Sure! You could run the tests.');
  else if (mode === 'crash') { console.error('fixture advisor stderr: ' + context.latestReply); process.exitCode = 3; }
  else if (mode === 'hold') request('/release', null, waitForRelease);
  else suggest();
});
`;

/** Opens one browser tab on a terminal, and answers what that tab can do and has received. */
async function openTab(port, sessionId, { companion = null, bracketed = false } = {}) {
  const query = new URLSearchParams({ protocol: '2', sessionId, cwd: '/tmp', cols: '80', rows: '24', ...(companion ? { companion: '1', incarnation: companion } : {}) });
  const ws = new WebSocket(`ws://127.0.0.1:${port}/ws/terminal?${query}`);
  const frames = [];
  const tab = { control: null, generation: 0 };
  let pending = null;
  let focused = false;
  ws.on('message', data => {
    const frame = JSON.parse(data.toString());
    if (frame.type === 'suggestion_state') requireStateMessage(frame);
    if (['session', 'control_state'].includes(frame.type)) tab.control = frame;
    frames.push(frame);
  });
  // A failure to connect shows as the missing handshake below.
  ws.on('error', error => frames.push({ type: 'socket_error', message: error.message }));
  const send = message => ws.send(JSON.stringify(message));
  const seen = type => frames.filter(frame => frame.type === type);
  const handshake = await until(() => seen('session')[0], () => `a handshake, got ${JSON.stringify(frames)}`);
  const states = () => seen('suggestion_state').map(({ type, ...state }) => state);
  return Object.assign(tab, {
    handshake, frames, send, states,
    names: () => states().map(({ state }) => state),
    last: () => states().at(-1) ?? null,
    controls: () => tab.control.controllerId === handshake.attachmentId,
    async claim() {
      send({ type: 'claim_control', requestId: `claim-${frames.length}`, cols: 80, rows: 24 });
      await until(() => tab.controls(), 'control of the terminal');
      return tab;
    },
    focus() {
      focused = true;
      send({ type: 'suggestion_focus', active: true, inputGeneration: tab.generation });
    },
    blur() {
      focused = false;
      pending = null;
      send({ type: 'suggestion_focus', active: false, inputGeneration: tab.generation });
    },
    insert(id) {
      const visible = tab.last();
      if (visible?.state === 'visible' && visible.id === id && pending === null) {
        pending = { id, text: visible.text, revision: tab.control.controlRevision };
      }
      send({ type: 'suggestion_action', action: 'insert', id });
    },
    dismiss(id) {
      pending = null;
      send({ type: 'suggestion_action', action: 'dismiss', id });
    },
    /** Model a tab receiving and immediately consuming one grant, with an optional test delay. */
    paste(grant) {
      if (!pending || grant.type !== 'suggestion_insert' || grant.id !== pending.id || !frames.includes(grant)) return false;
      const { text, revision } = pending;
      pending = null;
      if (ws.readyState !== WebSocket.OPEN || !focused || !tab.controls()
        || revision !== tab.control.controlRevision || grant.inputGeneration !== tab.generation) return false;
      send({ type: 'input', data: bracketed ? `\x1b[200~${text}\x1b[201~` : text, controlRevision: revision });
      tab.generation += 1;
      tab.focus();
      return true;
    },
    /** As the client does: the key first, then its new generation. */
    type(data) {
      pending = null;
      send({ type: 'input', data, controlRevision: tab.control.controlRevision });
      tab.generation += 1;
      tab.focus();
    },
    /** The state the tab shows once it is this one. */
    shows: (state, from = 0) => until(() => (states().length > from && tab.last().state === state ? tab.last() : null), () => `the state ${state} on ${sessionId}, got ${JSON.stringify(states())}`),
    async close() {
      if (ws.readyState === WebSocket.CLOSED) return;
      const closed = new Promise(resolve => { ws.once('close', resolve); });
      ws.close();
      await closed;
    },
  });
}

export async function createSuggestionBench({ liveRuntime, tmuxSocketPath = '/tmp/tmux-1/default', onPaneCapture } = {}) {
  const advisor = createAdvisorBench();
  const { db, home, project: cwd, logger } = advisor;
  fs.writeFileSync(path.join(cwd, 'AGENTS.md'), RULES);

  // The explicit advisor is sandboxed. Let both executables record starts over the same
  // loopback listener, keeping the records available across backend restarts.
  const started = [];
  let mode = 'suggest';
  let released = false;
  const recorder = createServer(async (req, res) => {
    if (req.method === 'POST' && req.url === '/start') {
      try {
        const chunks = [];
        for await (const chunk of req) chunks.push(chunk);
        started.push(JSON.parse(Buffer.concat(chunks).toString('utf8')));
        res.end(mode);
      } catch {
        res.writeHead(400).end();
      }
    } else if (req.method === 'GET' && req.url === '/release') {
      res.end(released ? 'released' : 'hold');
    } else {
      res.writeHead(404).end();
    }
  });
  await new Promise(resolve => { recorder.listen(0, '127.0.0.1', resolve); });
  const recorderPort = recorder.address().port;
  advisor.installCli('claude', advisorSource(recorderPort));
  const agent = advisor.saveAgent({ name: 'Advisor', launchCommand: 'command claude --model opus' });

  const terminals = benchTerminals();
  // Hold an already captured fixture pane before its observation reaches the service.
  if (onPaneCapture) terminals.hooks.after = (operation, sessionId) => {
    if (operation === 'read') return onPaneCapture(sessionId);
  };
  const agents = new Map();
  const automated = new Set();
  const writes = [];
  const tabs = [];
  const byPane = paneId => [...agents.values()].find(entry => entry.terminal.paneId === paneId);

  const processes = {
    look: async paneId => {
      const found = byPane(paneId);
      return found ? { cwd: found.folder, tmuxSocketPath, processes: [{ pid: found.pid, argv: found.argv, startedAt: found.startedAt }] } : null;
    },
    openFiles: async pid => [...agents.values()].find(entry => entry.pid === pid)?.files ?? [],
    sharesAiderHistory: async ({ pids }) => {
      const aiders = [...agents.values()].filter(entry => entry.provider === 'aider');
      const history = aiders.find(entry => pids.includes(entry.pid))?.file;
      return aiders.some(entry => !pids.includes(entry.pid) && entry.file === history);
    },
    findRoot: async folder => folder,
  };

  /** The terminal behind the socket handler: what is typed goes to the invented screen. */
  const runtime = liveRuntime ?? {
    ...terminals.runtime,
    type: 'tmux',
    isAvailable: () => true,
    isSessionRecoverable: sessionId => terminals.get(sessionId) !== undefined,
    getSessionIncarnation: sessionId => terminals.get(sessionId)?.incarnationId ?? null,
    resizeSession() {},
    getSessionSize: () => ({ cols: 80, rows: 24 }),
    captureSessionSnapshot: () => ({ data: 'history', lineCount: 1, windowLines: 10_000, historyGuaranteed: true }),
    spawn({ sessionId }) {
      const exits = [];
      return {
        write(data) {
          writes.push([sessionId, data]);
          const terminal = terminals.get(sessionId);
          terminal.draft = (terminal.draft ?? '') + data;
        },
        resize() {},
        onData() {},
        onExit(listener) { exits.push(listener); },
        kill() { setImmediate(() => { for (const exit of exits) exit({ exitCode: 0 }); }); },
      };
    },
  };

  let running = null;
  async function boot() {
    const service = createPromptSuggestionService({
      db, settingsStore: advisor.settings, agentStore: advisor.agents, runtime, hostOf: () => 'local',
      isAutomated: sessionId => automated.has(sessionId), processes, home, blockedPorts: [], logger,
      environment: { PATH: advisor.bin, HOME: home, LANG: 'en_US.UTF-8' },
      clock: {
        now: () => performance.now() * SPEED,
        setTimeout: (call, ms) => setTimeout(call, ms / SPEED),
        clearTimeout: timer => clearTimeout(timer),
      },
    });
    const sessions = new Map();
    const http = createServer();
    const sockets = new WebSocketServer({ server: http });
    sockets.on('connection', (ws, req) => handleWsConnection(ws, req, sessions, runtime, new Set(), new Set(), { suggestions: service.transport }));
    await new Promise(resolve => { http.listen(0, '127.0.0.1', resolve); });
    running = { service, sockets, http, port: http.address().port };
  }
  async function shutDown() {
    const { service, sockets, http } = running;
    running = null;
    await service.close();
    for (const socket of sockets.clients) socket.terminate();
    await new Promise(resolve => { sockets.close(resolve); });
    await new Promise(resolve => { http.close(resolve); });
  }
  await boot();

  const starts = () => [...started];

  return {
    db, cwd, home, agent, terminals, automated, writes, logger,
    agents: advisor.agents, settings: advisor.settings,
    get service() { return running.service; },

    /** Chooses the advisor, with every switch on but these. */
    configure({ off = [], agentId = agent.id } = {}) {
      return advisor.settings.saveSettings({
        ...advisor.settings.settings(), agentId,
        enabled: Object.fromEntries(SUGGESTION_PROVIDERS.map(provider => [provider, !off.includes(provider)])),
      });
    },
    installAdvisor(name) {
      const executable = advisor.installCli(`custom-advisor-${advisor.agents.list().length}`, advisorSource(recorderPort, true));
      const custom = advisor.saveAgent({ name, launchCommand: 'custom-chat' });
      advisor.saveExplicit(custom.id, executable, []);
      return custom;
    },
    advise(nextMode) { mode = nextMode; },
    release() { released = true; },

    /** A terminal with an agent and the turns of its conversation, each [request, reply]. */
    terminal(sessionId, provider, n, turns = [], { resumed = false, identity = {} } = {}) {
      const id = uuid(n);
      const terminal = terminals.add(sessionId, { command: PROVIDER_COMMANDS[provider], incarnationId: `${id.slice(0, -1)}9`, ...identity });
      const entry = { sessionId, provider, id, home, cwd, folder: cwd, pid: 1000 + n, turns: turns.map(turn => [...turnTuple(turn)]), resumed, terminal, startedAt: Date.now() - 1 };
      const fixture = PROVIDER_FIXTURES[provider];
      const evidence = () => ({ ...entry, paneId: terminal.paneId, socket: tmuxSocketPath, resume: entry.resumed });
      const save = () => Object.assign(entry, fixture.write(evidence()));
      agents.set(sessionId, entry);
      save();
      const report = executionStatus => running.service.activity(sessionId, { executionStatus });
      return Object.assign(entry, {
        save, report, missingReason: fixture.missing.expected.reason,
        damage() { fixture.missing.change({ ...evidence(), run: entry }); },
        /** The agent's process works in another folder from now on; its CLI's own records may not say so. */
        moveTo(folder, { recorded = true } = {}) {
          entry.folder = folder;
          if (!recorded) return;
          entry.cwd = folder;
          save();
        },
        /** One more completed turn in the records alone: the screen and the status show nothing of it. */
        record(request, reply) {
          entry.turns.push([request, reply]);
          save();
        },
        /** The owner's request was sent and the agent works on it. */
        begin(request) {
          entry.turns.push([request, null]);
          save();
          Object.assign(terminal, { draft: null, working: true });
          report('running');
        },
        end(reply) {
          entry.turns.at(-1)[1] = reply;
          save();
          terminals.answer(sessionId, reply);
          report('idle');
        },
        interrupt() {
          entry.turns.at(-1)[2] = 'aborted';
          save();
          terminal.working = false;
          report('idle');
        },
        turn(request, reply) { entry.begin(request); entry.end(reply); },
      });
    },

    async open(sessionId, options) {
      const tab = await openTab(running.port, sessionId, options);
      tabs.push(tab);
      return tab;
    },
    /** A tab that has the terminal's control and the owner's attention. */
    async look(sessionId, options) {
      const tab = await (await this.open(sessionId, options)).claim();
      tab.focus();
      return tab;
    },

    /** One record for each advisor process that ever started: `{ pid, input }`. */
    starts,
    requests: () => starts().map(({ input }) => JSON.parse(input.slice(input.indexOf('{'))).context.currentRequest),
    started: count => until(() => starts().length >= count, `advisor process ${count}`),
    gone: pid => until(() => {
      try { process.kill(pid, 0); return false; } catch (error) {
        if (error.code !== 'ESRCH') throw error;
        return true;
      }
    }, 'the end of the advisor process'),
    /** Lets the scheduler's own clock go on, past its slowest look. */
    pass: (seconds = 14) => wait(seconds * 1000 / SPEED),

    /** The next backend process over the same database and terminals. */
    async restart() { await shutDown(); await boot(); },
    stop: shutDown,
    async close() {
      try {
        if (running) await shutDown();
        await Promise.all(tabs.map(tab => tab.close()));
      } finally {
        await new Promise(resolve => { recorder.close(resolve); });
        await advisor.close();
      }
    },
  };
}
