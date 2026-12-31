import Database from 'better-sqlite3';
import express from 'express';
import request from 'supertest';
import { vi } from 'vitest';
import { createPrivateAccess } from '../../mobile-access.js';
import { createAgentStore } from '../../pipelines/agent-store.js';
import { createDriverHttp, createTerminalDriversRouter, isDriverPath } from '../../routes/terminal-drivers.js';
import { createDriverChat } from '../../terminal-driver/chat.js';
import { createChatStore } from '../../terminal-driver/chat-store.js';
import { createDriverStore } from '../../terminal-driver/driver-store.js';
import { createDriverMetrics } from '../../terminal-driver/metrics.js';
import { createDriverSettingsStore } from '../../terminal-driver/settings-store.js';
import { createStartRules } from '../../terminal-driver/start-rules.js';
import { createTerminalTargets, driverTarget } from '../../terminal-driver/targets.js';
import { loopbackTestServer } from './loopback-test-server.js';

export const HOST = 'localhost:43001';
export const uuid = number => `${String(number).padStart(8, '0')}-0000-4000-8000-000000000000`;

/**
 * The real access rules, parsers, router and stores, in the order the backend uses, over invented
 * terminals. The engine only stores stops, unless `createEngine({ store, agentStore, runStore,
 * isClosing, logger })` builds a real one; `port` then says what its terminals are. `decide` is the
 * agent a chat asks; without it no question is ever answered.
 */
export async function driverApp({ db = new Database(':memory:'), deadlineMs = 200, wrapStore = store => store, wrapSettings = store => store, port: givenPort = null, createEngine = null, decide = () => new Promise(() => {}) } = {}) {
  db.pragma('foreign_keys = ON');
  let clock = Date.parse('2026-12-24T10:00:00.000Z');
  const now = () => new Date(clock).toISOString();
  const reals = new Map();
  const runs = [];
  const closing = new Set();
  const deciding = new Set();
  // What a chat reads of a terminal, where a test cares: session ID → fields of its observation.
  const screens = new Map();
  // The two writers exist so that a test can prove nobody called them.
  const port = givenPort ?? {
    inspect: vi.fn(async id => reals.get(id) ?? null),
    identify: vi.fn(async ids => new Map(ids.map(id => {
      const real = reals.get(id);
      return [id, real === undefined || real.host !== 'local' ? null : { incarnationId: real.incarnationId, paneId: real.paneId }];
    }))),
    observe: vi.fn(async id => {
      const real = reals.get(id);
      return real === undefined ? null : { incarnationId: real.incarnationId, paneId: real.paneId, text: '• Ready\n', historyOmitted: false, executionStatus: 'idle', ...screens.get(id) };
    }),
    typeLiteral: vi.fn(),
    pressEnter: vi.fn(),
  };
  const agentStore = createAgentStore(db);
  const store = wrapStore(createDriverStore(db, { now }));
  const settingsStore = wrapSettings(createDriverSettingsStore(db, { agentStore }));
  const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  const http = createDriverHttp({ logger });
  const runStore = { list: () => runs };
  const isClosing = id => closing.has(id);
  const rules = createStartRules({ agentStore, settingsStore, runStore, isClosing, hasInputReader: () => true });
  const engine = createEngine?.({ store, agentStore, runStore, isClosing, logger }) ?? {
    isRunning: vi.fn(() => true), isDeciding: id => deciding.has(id), watch: vi.fn(), reconcile: vi.fn(),
    reply: vi.fn((id, seq, answer) => store.reply(id, seq, answer).applied),
    stopByOwner: vi.fn(async id => store.stop(id, { reason: 'owner', message: null })),
  };

  const metrics = createDriverMetrics();
  const chats = createChatStore(db, { now });
  const chat = createDriverChat({ store, chats, panes: { observe: port.observe ?? (async () => null) }, client: { decide }, agentStore, metrics, logger });

  const app = express();
  app.use(http.trace);
  app.use(createPrivateAccess({ owner: 'owner@example.test', serveOrigin: 'https://deck.tail.test', denialFor: http.denialFor }).middleware);
  const globalParser = vi.fn(express.json());
  app.use((req, res, next) => (isDriverPath(req.path) ? next() : globalParser(req, res, next)));
  app.use(createTerminalDriversRouter({
    store, settingsStore, rules, http, logger, targets: createTerminalTargets(port, { deadlineMs }),
    engine, chat, chats,
  }));
  app.post('/api/terminal-drivers-export', (req, res) => res.json({ body: req.body }));
  app.use((error, _req, res, _next) => res.status(error.status ?? 500).json({ error: 'other handler' }));
  const server = await loopbackTestServer(app);

  const terminal = (id, over = {}) => {
    const real = { sessionId: id, host: 'local', incarnationId: uuid(reals.size + 100), paneId: `%${reals.size + 1}`, dead: false, foregroundCommand: 'codex', agentCli: 'codex', ...over };
    reals.set(id, real);
    return real;
  };
  const agent = agentStore.list()[0] ?? agentStore.create({ name: 'Reviewer', launchCommand: 'command codex --model gpt-6-sol', resetCommand: '/clear' });
  const startBody = (id, over = {}) => ({ sessionId: id, objective: 'Find the cause', agentId: agent.id, effort: 'high', agentRevision: 1, promptCap: 15, target: driverTarget(reals.get(id)), ...over });
  const send = (method, url, body, headers = {}) => {
    const pending = request(server)[method](url).set({ Host: HOST, ...headers });
    return body === undefined ? pending : pending.send(body);
  };
  return {
    server, db, store, settingsStore, agentStore, agent, port, engine, chat, chats, metrics, screens, reals, runs, closing, deciding, logger, globalParser, terminal, startBody, send,
    tick: (ms = 1000) => { clock += ms; },
    /** Puts a driver in the store without HTTP, for tests about reading. */
    seed(sessionId, over = {}) {
      const real = reals.get(sessionId) ?? terminal(sessionId);
      return store.start(() => ({
        sessionId, incarnationId: real.incarnationId, paneId: real.paneId, agentCli: 'codex', objective: 'Find the cause',
        agentId: agent.id, agentName: agent.name, agentRevision: 1, effort: 'high', promptCap: 50, ...over,
      }));
    },
    prompts(id, count) {
      for (let index = 0; index < count; index += 1) {
        const { lastSeq } = store.get(id);
        clock += 1;
        store.reserve(id, { lastSeq, prompt: `Question ${lastSeq + 1}`, reason: 'Evidence is missing' });
        store.accept(id, lastSeq + 1);
      }
    },
    stop: id => store.stop(id, { reason: 'owner', message: null }).driver,
  };
}
