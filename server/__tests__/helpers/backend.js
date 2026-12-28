// The real backend, server/index.js as it is started, in this process: over a home folder, a tmux
// folder and a clock that exist only for the test, with invented terminals and an invented CLI.
// The test file replaces createTerminalRuntime and createCliNamingClient by `world`'s (see there).
import Database from 'better-sqlite3';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import net from 'node:net';
import { once } from 'node:events';
import os from 'node:os';
import path from 'node:path';
import request from 'supertest';
import { expect, vi } from 'vitest';
import { createAgentStore } from '../../pipelines/agent-store.js';
import { createDriverStore } from '../../terminal-driver/driver-store.js';
import { benchTerminals, settle } from './driver-bench.js';

const HOST = 'localhost:43000';
const PRIVATE_ENV = ['HOME', 'TMUX', 'TMUX_TMPDIR', 'PORT', 'CODEDECK_SERVE_ORIGIN', 'CODEDECK_TAILSCALE_OWNER', 'CODEDECK_FIREBASE_CREDENTIALS', 'CODEDECK_TERMINAL_RUNTIME', 'CODEDECK_DRIVER_LIVE'];
const SIGNALS = ['SIGTERM', 'SIGINT', 'exit'];

/** `world.runtime(real)` and `world.client` are what index.js gets for its terminal runtime and its CLI client. */
export function backendWorld(world) {
  const saved = Object.fromEntries(PRIVATE_ENV.map(name => [name, process.env[name]]));
  const listeners = Object.fromEntries(SIGNALS.map(name => [name, process.listeners(name)]));
  const home = mkdtempSync(path.join(os.tmpdir(), 'cd-be-'));
  const project = path.join(home, 'demo');
  mkdirSync(project);
  for (const name of PRIVATE_ENV) delete process.env[name];
  Object.assign(process.env, { HOME: home, TMUX_TMPDIR: home });
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date', 'performance'], now: Date.parse('2026-12-24T10:00:00.000Z') });
  const exit = vi.spyOn(process, 'exit').mockImplementation(() => {});
  const output = [];
  for (const level of ['log', 'info', 'warn', 'error']) vi.spyOn(console, level).mockImplementation((...args) => { output.push(args); });

  const terminals = benchTerminals();
  const killing = { fail: new Set(), before: async () => {} };
  world.runtime = real => ({
    ...real, ...terminals.runtime,
    isAvailable: () => true,
    listSessionIds: () => terminals.ids(),
    listSessionIdsAsync: async () => terminals.ids(),
    isSessionRecoverable: id => terminals.get(id) !== undefined,
    getSessionSize: () => ({ cols: 80, rows: 24 }),
    getSessionCwdAsync: async () => project,
    getSessionActivityAsync: async () => Date.now(),
    getSessionIncarnationAsync: async id => terminals.get(id).incarnationId,
    async getSessionExecutionStateAsync(id) {
      const { execution, incarnationId } = await terminals.runtime.readDriverPane(id);
      return { ...execution, incarnationId };
    },
    async killAsync(_entry, id) {
      await killing.before(id);
      if (killing.fail.has(id)) throw new Error('permission denied');
      terminals.remove(id);
    },
  });
  // What the agent is asked and what it answers, in order; an answer may be a promise.
  const packets = [];
  const answers = [];
  world.client = {
    generate: async () => { throw new Error('no naming in this test'); },
    review: async () => { throw new Error('no review in this test'); },
    close: () => {},
    async decide(_settings, text, { signal }) {
      packets.push(JSON.parse(text.slice(text.lastIndexOf('\n') + 1)));
      const stopped = new Promise((_resolve, reject) => { signal.addEventListener('abort', () => reject(Object.assign(new Error('stopped'), { code: 'decision_cli', reason: 'stopped' }))); });
      const answer = await Promise.race([answers.shift() ?? new Promise(() => {}), stopped]);
      return typeof answer === 'string' ? answer : JSON.stringify(answer);
    },
  };

  const file = path.join(home, '.codedeck.db');
  const db = new Database(file);
  db.pragma('journal_mode = WAL');
  db.pragma('foreign_keys = ON');
  db.exec('CREATE TABLE IF NOT EXISTS configs (key TEXT PRIMARY KEY, value TEXT NOT NULL)');
  db.prepare("INSERT INTO configs (key, value) VALUES ('projects', ?)").run(JSON.stringify([{ name: 'demo', path: project }]));
  let running = null;

  const send = (method, url, body, headers = {}) => {
    const pending = request(running.server)[method](url).set({ Host: HOST, ...headers });
    return body === undefined ? pending : pending.send(body);
  };
  return {
    home, db, terminals, killing, packets, answers, output, exit, send,
    /** Starts the backend. Everything it does before it listens has happened when this resolves. */
    async boot() {
      expect(running).toBeNull();
      const before = Object.fromEntries(SIGNALS.map(name => [name, process.listeners(name)]));
      vi.resetModules();
      process.env.PORT = '0';
      const listen = vi.spyOn(net.Server.prototype, 'listen');
      await import('../../index.js');
      const server = listen.mock.contexts.find((_context, index) => listen.mock.calls[index][0] === '0');
      listen.mockRestore();
      if (!server.listening) await once(server, 'listening');
      const { default: own } = await import('../../db.js');
      expect(own.name).toBe(file);
      const added = Object.fromEntries(SIGNALS.map(name => [name, process.listeners(name).filter(listener => !before[name].includes(listener))]));
      running = { server, own, added };
    },
    /** The signal, as the process would get it. `exit` says when it would have ended. */
    signal(name = 'SIGTERM') { for (const listener of running.added[name]) listener(name); },
    /** The process is gone: nothing it started runs on. */
    async end() {
      const { server, own, added } = running;
      running = null;
      for (const name of SIGNALS) for (const listener of added[name]) process.removeListener(name, listener);
      vi.clearAllTimers();
      await new Promise(resolve => { server.close(resolve); server.closeAllConnections(); });
      await settle();
      own.close();
    },
    async advance(ms) {
      for (let passed = 0; passed < ms; passed += 100) { vi.advanceTimersByTime(100); await settle(); }
    },
    port: () => running.server.address().port,
    logged: name => output.filter(([event]) => event === name).map(([, fields]) => fields),
    /** The saved agent and store of the same database, as another process would read them. */
    agent() {
      const agents = createAgentStore(db);
      return agents.list()[0] ?? agents.create({ name: 'Reviewer', launchCommand: 'command codex --model gpt-6-sol', resetCommand: '/clear' });
    },
    store: () => createDriverStore(db),
    record(id) {
      const { driver, turns } = createDriverStore(db).history(id);
      return [driver.state, driver.stopReason, turns.map(turn => [turn.seq, turn.action, turn.status])];
    },
    async close() {
      if (running) await this.end();
      db.close();
      for (const name of SIGNALS) for (const listener of process.listeners(name)) if (!listeners[name].includes(listener)) process.removeListener(name, listener);
      vi.useRealTimers();
      vi.restoreAllMocks();
      for (const [name, value] of Object.entries(saved)) if (value === undefined) delete process.env[name]; else process.env[name] = value;
      rmSync(home, { recursive: true, force: true });
    },
  };
}
