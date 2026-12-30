// The real engine, model, stores and pane checks over a clock and terminals that exist only here.
import Database from 'better-sqlite3';
import { vi } from 'vitest';
import { requireValid, textError } from '../../../shared/terminal-driver.mjs';
import { createAgentStore } from '../../pipelines/agent-store.js';
import { classifyTerminalExecution } from '../../terminal-execution-classifier.js';
import { createClosingFence } from '../../terminal-driver/closing.js';
import { createDriverStore } from '../../terminal-driver/driver-store.js';
import { createDriverEngine } from '../../terminal-driver/engine.js';
import { createDriverMetrics } from '../../terminal-driver/metrics.js';
import { createDriverModel } from '../../terminal-driver/model.js';
import { createDriverPanes } from '../../terminal-driver/pane.js';
import { agentScreen, INCARNATION } from './driver-screens.js';

/** Lets everything that is ready run, without moving the bench's clock. */
export async function settle() {
  for (let round = 0; round < 12; round += 1) await new Promise(resolve => { setImmediate(resolve); });
}

export function benchClock() {
  let time = 0;
  let last = 0;
  const timers = new Map();
  return {
    now: () => time,
    setTimeout(call, ms) { last += 1; timers.set(last, { at: time + ms, call }); return last; },
    clearTimeout(id) { timers.delete(id); },
    /** Forgets every timer, as the end of a process does. */
    clear: () => timers.clear(),
    /** How many timers wait. */
    pending: () => timers.size,
    /** Moves on by `ms`, running each timer at its own time and everything that follows from it. */
    async advance(ms) {
      await settle();
      const end = time + ms;
      for (;;) {
        const due = [...timers].filter(([, timer]) => timer.at <= end).sort(([a, x], [b, y]) => x.at - y.at || a - b)[0];
        if (due === undefined) break;
        timers.delete(due[0]);
        time = due[1].at;
        due[1].call();
        await settle();
      }
      time = end;
    },
  };
}

/** A promise with its ends outside. */
export function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

/** Invented terminals behind the interface of the local tmux runtime. Typing and Enter do what a coding agent's input does. */
export function benchTerminals() {
  const terminals = new Map();
  const inputs = [];
  // Called around every operation with ('read' | 'literal' | 'enter', session ID): return a promise to hold it, throw to fail it.
  const hooks = { before: async () => {}, after: async () => {} };
  const byPane = paneId => [...terminals.values()].find(terminal => terminal.paneId === paneId);

  function reading(terminal) {
    const { transcript, draft, working, width, inputRows } = terminal;
    const screen = terminal.screen ?? agentScreen(terminal.command, { transcript, draft, working, width, inputRows });
    return {
      incarnationId: terminal.incarnationId, paneId: terminal.paneId, dead: terminal.dead, foregroundCommand: terminal.dead ? null : terminal.command,
      inMode: terminal.inMode, inputDisabled: false, cursorRow: screen.cursorRow, cursorColumn: screen.cursorColumn, historyOmitted: false,
      capture: `${screen.rows.join('\n')}\n`, screenRows: screen.rows.length, screenColumns: screen.width ?? 80, styledScreen: screen.styled ?? screen.rows.join('\n'),
      execution: classifyTerminalExecution({ paneCurrentCommand: terminal.command, paneDead: terminal.dead ? '1' : '0', snapshotText: screen.rows.join('\n'), subagentPanes: [], quietSeconds: terminal.quietSeconds }),
    };
  }
  async function operation(name, sessionId, act) {
    await hooks.before(name, sessionId);
    const result = act();
    await hooks.after(name, sessionId);
    return result;
  }

  return {
    hooks,
    /** Everything typed, in order: `['literal', session ID, text]` and `['enter', session ID]`. */
    inputs,
    add(sessionId, over = {}) {
      const terminal = { sessionId, incarnationId: INCARNATION, paneId: `%${terminals.size + 1}`, command: 'codex', dead: false, inMode: false, transcript: ['• The parser test fails on line 12.'], draft: null, width: 80, inputRows: Infinity, working: false, quietSeconds: 0, screen: null, onEnter: 'work', ...over };
      terminals.set(sessionId, terminal);
      return terminal;
    },
    get: sessionId => terminals.get(sessionId),
    ids: () => [...terminals.keys()],
    remove: sessionId => terminals.delete(sessionId),
    /** The agent ends its turn with this answer. */
    answer(sessionId, text) {
      const terminal = terminals.get(sessionId);
      terminal.transcript.push(`• ${text}`);
      terminal.working = false;
    },
    runtime: {
      readDriverPane: sessionId => operation('read', sessionId, () => (terminals.has(sessionId) ? reading(terminals.get(sessionId)) : null)),
      identifyDriverPanes: async ids => new Map(ids.map(id => [id, terminals.has(id) ? { incarnationId: terminals.get(id).incarnationId, paneId: terminals.get(id).paneId } : null])),
      typeDriverLiteral: (paneId, line) => operation('literal', byPane(paneId)?.sessionId, () => {
        requireValid('terminal driver input', 'prompt', textError('prompt', line));
        const terminal = byPane(paneId);
        inputs.push(['literal', terminal.sessionId, line]);
        terminal.draft = (terminal.draft ?? '') + line;
      }),
      pressDriverEnter: paneId => operation('enter', byPane(paneId)?.sessionId, () => {
        const terminal = byPane(paneId);
        inputs.push(['enter', terminal.sessionId]);
        if (terminal.onEnter === 'ignore') return;
        terminal.transcript.push(`• Asked: ${terminal.draft}`);
        terminal.draft = null;
        if (terminal.onEnter === 'work') terminal.working = true;
        else terminal.onEnter(terminal);
      }),
    },
  };
}

export const prompt = (text, reason = 'Evidence is missing') => ({ action: 'prompt', prompt: text, reason });
export const askOwner = (message = 'Approve the deploy?', reason = 'It needs the owner', recommendation = 'Wait for the checks to pass.') => ({ action: 'ask_owner', message, reason, recommendation });
export const DEPLOY_QUESTION = 'Approve the deploy?\n\nWhy it matters\nIt needs the owner\n\nRecommendation\nWait for the checks to pass.';
export const done = (message = 'The cause is a stale index.', reason = 'The failing test passes') => ({ action: 'done', message, reason });

/**
 * One CodeDeck process: `boot()` on the same `db` and `terminals` is the next one. `decide` is
 * called with (packet, number of the call) and returns the agent's answer, which
 * may be a promise; without it every call waits in `calls` for its `answer`.
 */
export function driverBench({ db = new Database(':memory:'), terminals = benchTerminals(), clock = benchClock(), decide = null, onReleased = () => {} } = {}) {
  db.pragma('foreign_keys = ON');
  const start = Date.parse('2026-12-24T10:00:00.000Z');
  const now = () => new Date(start + clock.now()).toISOString();
  const agentStore = createAgentStore(db);
  const agent = agentStore.list()[0] ?? agentStore.create({ name: 'Reviewer', launchCommand: 'command codex --model gpt-6-sol', resetCommand: '/clear' });
  const store = createDriverStore(db, { now });
  // Tests replace a method to fail it or to stop the world around it.
  const faulty = { ...store };
  const through = Object.fromEntries(Object.keys(store).map(name => [name, (...args) => faulty[name](...args)]));
  const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  const calls = [];
  const client = {
    decide: vi.fn(async (settings, text, { signal }) => {
      const packet = JSON.parse(text.slice(text.lastIndexOf('\n') + 1));
      const call = { settings, packet, signal, ...deferred() };
      calls.push(call);
      call.answer = decision => call.resolve(JSON.stringify(decision));
      signal.addEventListener('abort', () => call.reject(Object.assign(new Error('stopped'), { code: 'decision_cli', reason: 'stopped' })));
      if (decide !== null) call.answer(await decide(packet, calls.length));
      return call.promise;
    }),
  };
  const metrics = createDriverMetrics();
  const runs = [];
  const closing = new Set();
  const fence = createClosingFence();
  const model = createDriverModel({ client, agentStore, metrics, logger });
  const panes = createDriverPanes({ runtime: terminals.runtime, hostOf: () => 'local', monotonic: clock.now });
  const dependencies = { store: through, panes, model, agentStore, runStore: { list: () => runs }, isClosing: id => closing.has(id) || fence.isClosing(id), onReleased, clock, logger };
  const engine = createDriverEngine(dependencies);
  return {
    db, terminals, clock, agentStore, agent, store, faulty, logger, calls, client, metrics, runs, closing, deletion: fence.hooks(engine), model, panes, dependencies, engine, inputs: terminals.inputs,
    advance: clock.advance,
    /** Stores a driver for a terminal, as Start does, without watching it. */
    seed(sessionId, over = {}) {
      const { incarnationId, paneId } = terminals.get(sessionId) ?? terminals.add(sessionId);
      return store.start(() => ({
        sessionId, incarnationId, paneId, agentCli: 'codex', objective: 'Find the cause', agentId: agent.id, agentName: agent.name,
        agentRevision: agent.revision, effort: 'high', promptCap: 15, ...over,
      }));
    },
    drive(sessionId, over) {
      const driver = this.seed(sessionId, over);
      engine.watch(driver);
      return driver;
    },
    /** The rows of a driver, short: `[state, reason, [[seq, action, prompt, status], …]]`. */
    record(id) {
      const { driver, turns } = store.history(id);
      return [driver.state, driver.stopReason, turns.map(turn => [turn.seq, turn.action, turn.prompt, turn.status])];
    },
    logged: name => Object.values(logger).flatMap(level => level.mock.calls).filter(([event]) => event === name).map(([, fields]) => fields),
  };
}
