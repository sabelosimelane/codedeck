import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createDriverProjection } from '../terminal-driver/projection.js';
import { createMobileDiscovery } from '../mobile-integration.js';
import { createMobileNotifications } from '../mobile-notifications.js';
import { createMobileStore } from '../mobile-store.js';
import { createSessionAttention } from '../session-attention.js';
import { createSessionStateService } from '../session-state-service.js';
import { createTerminalStatusCache } from '../terminal-session-status-cache.js';
import { listTerminalSessions } from '../terminal-session-status-service.js';
import { createTerminalWaitingStore } from '../terminal-waiting-store.js';
import { askOwner, done, driverBench, prompt, settle } from './helpers/driver-bench.js';
import { INCARNATION } from './helpers/driver-screens.js';

const OTHER = '33333333-3333-4333-8333-333333333333';
const START = Date.parse('2026-12-24T10:00:00.000Z');
const IDLE = Object.freeze({ executionStatus: 'idle', foregroundCommand: 'codex', executionReason: 'agent_prompt_idle', executionConfidence: 'high', agentCli: 'codex', backgroundAgents: 0, backgroundShells: 0, needsInput: false });
const DRIVEN = { executionStatus: 'running', executionReason: 'driver_active' };

describe('4.1 the projection', () => {
  const driven = { incarnationId: INCARNATION, agentCli: 'codex' };
  const projection = createDriverProjection({ driving: id => (id === 'demo-1' ? driven : null) });
  const project = (execution, { sessionId = 'demo-1', incarnationId = INCARNATION } = {}) => projection.reading(sessionId)(incarnationId, execution);

  it.each(['agent_prompt_idle', 'agent_marker_stale'])('publishes %s of the driven agent as work, and leaves the reading as it was', reason => {
    const raw = Object.freeze({ ...IDLE, executionReason: reason });
    expect(project(raw)).toEqual({ ...raw, ...DRIVEN });
    expect(raw).toEqual({ ...IDLE, executionReason: reason });
  });

  it.each([
    ['a dialog', { executionStatus: 'running', executionReason: 'agent_needs_input', needsInput: true }],
    ['an idle reading that still needs input', { needsInput: true }],
    ['work', { executionStatus: 'running', executionReason: 'agent_working' }],
    ['delegated work', { executionStatus: 'running', executionReason: 'agent_delegated', backgroundAgents: 1 }],
    ['a shell prompt', { executionReason: 'shell_prompt', foregroundCommand: 'zsh', agentCli: null }],
    ['another agent', { agentCli: 'claude', foregroundCommand: 'claude' }],
    ['another program', { executionStatus: 'running', executionReason: 'foreground_command', foregroundCommand: 'npm', agentCli: null }],
    ['an unknown status', { executionStatus: 'unknown', executionReason: 'status_refresh_pending', agentCli: null }],
    ['a stale reading made unknown', { executionStatus: 'unknown' }],
    ['a death', { executionStatus: 'dead', executionReason: 'pane_dead', agentCli: null }],
    ['an unreachable host', { executionStatus: 'unknown', executionReason: 'host_unreachable', agentCli: null }],
  ])('leaves %s alone', (_name, over) => {
    const raw = Object.freeze({ ...IDLE, ...over });
    expect(project(raw)).toBe(raw);
  });

  it('leaves a terminal alone that is not driven, was replaced or has no known identity', () => {
    expect(project(IDLE, { sessionId: 'demo-2' })).toBe(IDLE);
    expect(project(IDLE, { incarnationId: OTHER })).toBe(IDLE);
    expect(project(IDLE, { incarnationId: null })).toBe(IDLE);
  });

  it('judges a reading by the driver there was when it began, or is by now', () => {
    let current = driven;
    const { reading } = createDriverProjection({ driving: () => current });
    const before = reading('demo-1');
    current = null;
    const between = reading('demo-1');
    expect(before(INCARNATION, IDLE)).toMatchObject(DRIVEN);
    expect(between(INCARNATION, IDLE)).toBe(IDLE);
    current = driven;
    expect(between(INCARNATION, IDLE)).toMatchObject(DRIVEN);
  });

  it('needs to be told who is driven', () => {
    expect(() => createDriverProjection({})).toThrow('driving');
  });
});

let deck;
/** The desktop list, the attention service and the phone's own refresh over the bench's raw terminals. */
function openDeck({ decide = null, attached = true, desktopActive = false, devices = [{ installationId: 'phone', token: 'token', notificationsEnabled: true, permission: 'granted' }] } = {}) {
  const sessions = new Map();
  const entry = { alive: true, cwd: '/work/demo', runtimeType: 'tmux', startedAt: '2026-12-24T09:00:00.000Z', lastOutputAt: '2026-12-24T09:30:00.000Z', lastOutputLine: '', attachments: new Map() };
  let cache = null;
  const bench = driverBench({ decide, onReleased: id => cache.renewSession(sessions.get(id) ?? { alive: true, clientDetached: true }, id) });
  const { db, clock, terminals } = bench;
  const now = () => START + clock.now();
  const failing = new Set();
  const runtime = {
    type: 'tmux', isAvailable: () => true,
    getSessionCwdAsync: async () => '/work/demo',
    async getSessionExecutionStateAsync(id) {
      if (failing.has(id) || !terminals.get(id)) return { executionStatus: 'unknown', foregroundCommand: null, executionReason: 'tmux_lookup_failed', executionConfidence: 'low', agentCli: null, backgroundAgents: 0, backgroundShells: 0, needsInput: false };
      const { execution, incarnationId } = await terminals.runtime.readDriverPane(id);
      return { ...execution, incarnationId };
    },
  };
  cache = createTerminalStatusCache({ runtime, now, listAllSessionIds: async () => ['demo-1'].filter(id => terminals.get(id)) });
  const projection = createDriverProjection({ driving: id => bench.engine.driving(id) });
  const waiting = createTerminalWaitingStore(db);
  const landed = vi.fn(id => waiting.clear(id));
  const attention = createSessionAttention({ db, now, onLanded: landed });
  const state = createSessionStateService({ attention, waitingStore: waiting, sessionExists: () => true, isLiveRunStep: () => false, now });
  const store = createMobileStore(db);
  const projects = [{ name: 'demo', path: '/work/demo' }];
  const discovery = createMobileDiscovery({
    store, sessions, deletedSessionIds: new Set(), statusCache: cache, loadProjects: () => projects, resolveHostRuntime: () => null,
    getReachability: () => ({ reachability: 'reachable' }), namingStore: { get: () => null }, getSessionIncarnation: async id => terminals.get(id).incarnationId,
    attention, describeState: state.describe, getSessionActivity: async () => START, listPipelineRuns: () => [], now, projectStatus: projection.reading,
  });
  const provider = { send: vi.fn(async () => 'projects/test/messages/1') };
  const notifications = createMobileNotifications({ db, instanceId: 'instance', ...discovery, listDevices: () => devices, invalidateToken: () => {}, isDesktopActive: () => desktopActive, provider, now });
  const seen = [];
  const events = () => db.prepare('SELECT value FROM mobile_attention_events').all().map(row => JSON.parse(row.value)).sort((a, b) => a.createdAt - b.createdAt).map(event => event.kind);
  terminals.add('demo-1');
  if (attached) sessions.set('demo-1', entry);
  bench.engine.start();
  return {
    bench, cache, sessions, entry, projection, waiting, landed, attention, state, discovery, notifications, provider, seen, events, failing,
    terminal: terminals.get('demo-1'),
    desktop() {
      const [row = null] = listTerminalSessions({ sessions, runtime, projects, computeHealth: () => 'healthy', computeStallReason: () => null, sanitizePreviewLine: line => line, statusCache: cache, projectStatus: projection.reading }).map(state.annotate);
      return row;
    },
    raw: () => cache.getSessionExecutionState(sessions.get('demo-1') ?? { alive: true }, 'demo-1'),
    /** Time passes: the desktop asks every second, the phone's refresh runs every five. */
    async pass(seconds) {
      for (let second = 0; second < seconds; second += 1) {
        const row = this.desktop();
        if (row) seen.push([row.executionStatus, row.executionReason, row.finished]);
        if (clock.now() % 5_000 === 0) await notifications.tick();
        await clock.advance(1_000);
      }
    },
  };
}
beforeEach(() => { deck = null; });
afterEach(async () => { if (deck) { await deck.bench.engine.close(); deck.bench.db.close(); } });

/** Three questions, each answered after a while of work, and then `last`. The agent pauses four times. */
async function investigate(last = done(), options = {}) {
  deck = openDeck({ decide: (_packet, call) => [prompt('Which log line shows it?'), prompt('What does the test print?'), prompt('Which commit broke it?'), last][call - 1], ...options });
  const { id } = deck.bench.drive('demo-1');
  for (const reply of ['Line 12', 'It prints 3', 'The last one']) {
    await deck.pass(12);
    expect(deck.terminal.working).toBe(true);
    deck.bench.terminals.answer('demo-1', reply);
  }
  return id;
}

describe.each([['attached', true], ['detached', false]])('4.1 the desktop list of an %s terminal', (_name, attached) => {
  it('shows a pause as work while the terminal is driven, and the raw reading stays idle', async () => {
    deck = openDeck({ attached });
    deck.bench.drive('demo-1');
    await deck.pass(3);
    expect(deck.desktop()).toMatchObject({ sessionId: 'demo-1', ...DRIVEN, agentCli: 'codex', needsInput: false, finished: false });
    expect(deck.raw()).toMatchObject({ executionStatus: 'idle', executionReason: 'agent_prompt_idle' });
    expect(deck.desktop()).not.toHaveProperty('incarnationId');
    // The driver judges the raw reading, or it would never have asked.
    await deck.pass(3);
    expect(deck.bench.calls).toHaveLength(1);
  });

  it('shows a stale working marker as work, and what is not a pause as it is', async () => {
    deck = openDeck({ attached });
    deck.bench.drive('demo-1');
    Object.assign(deck.terminal, { working: true, quietSeconds: 60 });
    await deck.pass(4);
    expect(deck.raw().executionReason).toBe('agent_marker_stale');
    expect(deck.desktop()).toMatchObject(DRIVEN);
    deck.terminal.quietSeconds = 0;
    await deck.pass(4);
    expect(deck.desktop()).toMatchObject({ executionStatus: 'running', executionReason: 'agent_working' });
    deck.failing.add('demo-1');
    await deck.pass(4);
    expect(deck.desktop()).toMatchObject({ executionStatus: 'unknown', executionReason: 'tmux_lookup_failed' });
  });

  it('stops doing so the moment the driver stops', async () => {
    deck = openDeck({ attached });
    const { id } = deck.bench.drive('demo-1');
    await deck.pass(3);
    await deck.bench.engine.stopByOwner(id);
    await settle();
    expect(deck.desktop()).toMatchObject({ executionStatus: 'idle', executionReason: 'agent_prompt_idle', finished: true });
  });

  it('never covers for another terminal under the same session ID', async () => {
    deck = openDeck({ attached });
    deck.bench.drive('demo-1');
    await deck.pass(3);
    deck.terminal.incarnationId = OTHER;
    deck.cache.invalidateSession('demo-1');
    deck.desktop();
    await settle();
    expect(deck.bench.store.active()).toHaveLength(1);
    expect(deck.desktop()).toMatchObject({ executionStatus: 'idle', executionReason: 'agent_prompt_idle' });
  });
});

describe('4.2 the phone and the shared attention state', () => {
  it.each([['attached', true], ['detached', false]])('keeps quiet through three driven pauses and reports the hand-back once, %s', async (_name, attached) => {
    const id = await investigate(done(), { attached });
    deck.waiting.mark('demo-1', '2026-12-24T10:00:00.000Z');
    expect(deck.seen.filter(([status]) => status === 'idle')).toEqual([]);
    expect(deck.seen.filter(([, reason]) => reason === 'driver_active').length).toBeGreaterThan(10);
    expect(deck.seen.some(([,, finished]) => finished)).toBe(false);
    expect(deck.events()).toEqual([]);
    expect(deck.landed).not.toHaveBeenCalled();
    await deck.pass(4);
    // Paused for the last time, and still driven.
    expect((await deck.discovery.listSessions())[0]).toMatchObject({ status: 'running', finished: false, waiting: true, needsInput: false });
    await deck.pass(8);
    expect(deck.bench.record(id)[1]).toBe('end_state_reached');
    await deck.pass(30);
    expect(deck.events()).toEqual(['idle']);
    expect(deck.provider.send).toHaveBeenCalledTimes(1);
    expect(deck.landed).toHaveBeenCalledTimes(1);
    expect(deck.desktop()).toMatchObject({ executionStatus: 'idle', finished: true, waiting: false });
    expect((await deck.discovery.listSessions())[0]).toMatchObject({ status: 'idle', finished: true, waiting: false });
  });

  it('adds nothing to what the phone is sent', async () => {
    deck = openDeck();
    await deck.pass(1);
    const [view] = await deck.discovery.listSessions();
    const [observation] = await deck.discovery.listObservations();
    deck.bench.drive('demo-1');
    await deck.pass(5);
    const [driven] = await deck.discovery.listSessions();
    expect(Object.keys(driven)).toEqual(Object.keys(view));
    expect(driven).toEqual({ ...view, status: 'running', lastActivityAt: driven.lastActivityAt });
    const [drivenObservation] = await deck.discovery.listObservations();
    expect(drivenObservation).toEqual({ ...observation, executionStatus: 'running', observedAt: drivenObservation.observedAt });
    expect(JSON.stringify([driven, drivenObservation])).not.toContain('driver');
  });

  it('reports a dialog at once, and leaves it to the owner', async () => {
    deck = openDeck({ decide: () => prompt('Which log line shows it?') });
    const { id } = deck.bench.drive('demo-1');
    await deck.pass(3);
    deck.terminal.screen = { rows: ['› 1. Yes, proceed (y)', '  2. No', '', '  Press enter to confirm or esc to cancel'], cursorRow: 0, cursorColumn: 2 };
    await deck.pass(8);
    expect(deck.events()).toEqual(['input_requested']);
    expect(deck.desktop()).toMatchObject({ executionReason: 'agent_needs_input', needsInput: true });
    expect((await deck.discovery.listSessions())[0].needsInput).toBe(true);
    expect(deck.bench.record(id)).toEqual(['driving', null, []]);
    expect(deck.bench.inputs).toEqual([]);
  });

  it('reports the end of the terminal, not an idle one', async () => {
    deck = openDeck();
    const { id } = deck.bench.drive('demo-1');
    await deck.pass(6);
    deck.terminal.dead = true;
    await deck.pass(12);
    expect(deck.bench.record(id)[1]).toBe('session_ended');
    expect(deck.events()).toEqual(['ended']);
    expect(deck.desktop()).toMatchObject({ executionStatus: 'dead', finished: false });
  });

  it('keeps an unknown status unknown, and invents no event from it', async () => {
    deck = openDeck({ decide: () => prompt('Which log line shows it?') });
    deck.bench.drive('demo-1');
    await deck.pass(3);
    deck.failing.add('demo-1');
    await deck.pass(6);
    expect((await deck.discovery.listSessions())[0]).toMatchObject({ status: 'unknown', live: false });
    // The existing rule for running work that becomes unknown.
    expect(deck.desktop()).toMatchObject({ executionStatus: 'unknown', finished: true });
    expect(deck.events()).toEqual([]);
    expect(deck.landed).not.toHaveBeenCalled();
  });

  it('makes no landing of a stop that no running status came before', async () => {
    deck = openDeck();
    const { id } = deck.bench.drive('demo-1');
    deck.waiting.mark('demo-1', '2026-12-24T10:00:00.000Z');
    await deck.bench.engine.stopByOwner(id);
    await deck.pass(15);
    expect(deck.events()).toEqual([]);
    expect(deck.landed).not.toHaveBeenCalled();
    expect(deck.desktop()).toMatchObject({ executionStatus: 'idle', finished: false, waiting: true });
  });

  it('makes no landing of a stop while the agent works, even right after a paused reading', async () => {
    deck = openDeck({ decide: () => prompt('Which log line shows it?') });
    const { id } = deck.bench.drive('demo-1');
    deck.waiting.mark('demo-1', '2026-12-24T10:00:00.000Z');
    await deck.pass(5);
    // The last reading is from before Enter: idle, though the agent has begun since.
    await deck.bench.advance(200);
    expect(deck.terminal.working).toBe(true);
    expect(deck.raw().executionStatus).toBe('idle');
    await deck.bench.engine.stopByOwner(id);
    deck.desktop();
    await deck.notifications.tick();
    await settle();
    await deck.bench.advance(800);
    await deck.pass(10);
    expect(deck.landed).not.toHaveBeenCalled();
    expect(deck.events()).toEqual([]);
    deck.bench.terminals.answer('demo-1', 'Line 12');
    await deck.pass(10);
    expect(deck.landed).toHaveBeenCalledTimes(1);
    expect(deck.events()).toEqual(['idle']);
  });

  it('does not take a phone refresh that began before the stop for a landing', async () => {
    deck = openDeck({ decide: () => prompt('Which log line shows it?') });
    const { id } = deck.bench.drive('demo-1');
    await deck.pass(5);
    const refresh = deck.discovery.listObservations();
    await deck.bench.engine.stopByOwner(id);
    expect((await refresh)[0].executionStatus).toBe('running');
  });

  it('restores desktop and phone projection immediately after a direct reply, without another idle push', async () => {
    deck = openDeck({ decide: () => askOwner() });
    const { id } = deck.bench.drive('demo-1');
    await deck.pass(20);
    expect(deck.desktop()).toMatchObject({ executionStatus: 'idle', finished: true });
    expect(deck.events()).toEqual(['idle']);
    expect((await deck.discovery.listSessions())[0]).toMatchObject({ status: 'idle', finished: true });
    expect(deck.bench.engine.reply(id, 1, 'Continue locally')).toBe(true);
    expect(deck.projection.reading('demo-1')(INCARNATION, IDLE)).toMatchObject(DRIVEN);
    expect(deck.desktop()).toMatchObject({ ...DRIVEN, finished: false });
    expect((await deck.discovery.listSessions())[0]).toMatchObject({ status: 'running', finished: false });
    await deck.notifications.tick();
    expect(deck.events()).toEqual(['idle']);
    expect(deck.provider.send).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['a muted terminal keeps its events and its mute', {}, true, 1],
    ['an active desktop holds the push back', { desktopActive: true }, false, 0],
    ['a phone without permission gets none', { devices: [{ installationId: 'phone', token: 'token', notificationsEnabled: true, permission: 'denied' }] }, false, 0],
  ])('%s', async (_name, options, mute, pushes) => {
    await investigate(askOwner(), options);
    if (mute) deck.state.apply('demo-1', { muted: true });
    await deck.pass(30);
    expect(deck.events()).toEqual(['idle']);
    expect(deck.provider.send).toHaveBeenCalledTimes(pushes);
    expect(deck.desktop()).toMatchObject({ statusMuted: mute, finished: true });
  });
});
