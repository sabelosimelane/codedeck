import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import Database from 'better-sqlite3';
import { createAgentStore } from '../pipelines/agent-store.js';
import { createTaskDriverEngine } from '../task-driver/engine.js';
import { createTaskDriverStore } from '../task-driver/store.js';

const uuid = n => `${String(n).padStart(8, '0')}-0000-4000-8000-000000000000`;

function ready(sessionId) {
  return {
    sessionId, incarnationId: 'inc-1', paneId: '%1', agentCli: 'claude', dead: false,
    text: 'ready', input: { kind: 'empty' }, inMode: false, inputDisabled: false, needsInput: false,
    backgroundAgents: 0, backgroundShells: 0, executionStatus: 'idle', executionReason: 'agent_prompt_idle',
    foregroundCommand: 'claude',
  };
}

describe('task driver engine', () => {
  let db;
  let store;
  let engine;
  let panes;
  let started;

  beforeEach(() => {
    db = new Database(':memory:');
    db.pragma('foreign_keys = ON');
    store = createTaskDriverStore(db);
    const agents = createAgentStore(db);
    const driver = agents.create({ name: 'Driver', launchCommand: 'command claude --model fable', resetCommand: '/clear' });
    const worker = agents.create({ name: 'Worker', launchCommand: 'command claude --model fable', resetCommand: '/clear' });
    started = [];
    panes = {
      observe: vi.fn(async sessionId => ready(sessionId)),
      typeLiteral: vi.fn(async () => {}),
      pressEnter: vi.fn(async () => {}),
    };
    const clock = {
      now: () => 10_000,
      setTimeout: (fn, _ms) => ({ fn }),
      clearTimeout: () => {},
    };
    engine = createTaskDriverEngine({
      store, panes, agentStore: agents, clock, logger: { error: vi.fn() },
      client: { decide: vi.fn(async () => '{"action":"open_worker","role":"investigator","reason":"Start looking"}') },
      startSession: vi.fn(async () => {
        const session = { id: `sess-${started.length + 1}` };
        started.push(session.id);
        return session;
      }),
      deleteSession: vi.fn(async () => {}),
      typeLine: vi.fn(async () => {}),
    });
    const record = store.start({
      taskId: uuid(9), project: 'demo', worktreePath: '/srv/app/task', workflowId: 'defect-fix',
      objective: 'The save button stays disabled', outline: 'Investigate first',
      driver: { agentId: driver.id, agentName: driver.name, agentRevision: driver.revision, effort: 'high' },
      investigator: { agentId: worker.id, agentName: worker.name, agentRevision: worker.revision, effort: 'max', launchCommand: 'command claude --model fable --effort max' },
      fixer: { agentId: worker.id, agentName: worker.name, agentRevision: worker.revision, effort: 'medium', launchCommand: 'command claude --model fable --effort medium' },
      reviewer: { agentId: worker.id, agentName: worker.name, agentRevision: worker.revision, effort: 'high', launchCommand: 'command claude --model fable --effort high' },
      promptCap: 15,
    });
    engine.watch(record);
  });

  afterEach(() => {
    engine.close();
    db.close();
  });

  it('opens the investigator in a terminal it owns and records the action', async () => {
    await vi.waitFor(() => expect(store.turns(store.listDriving()[0].id).some(turn => turn.action === 'open_worker')).toBe(true));
    const current = store.listDriving()[0];
    const investigator = current.workers.find(worker => worker.role === 'investigator');
    expect(investigator.sessionId).toBe('sess-1');
    expect(store.ownsSession('sess-1')).toBe(true);
    expect(store.turns(current.id)[0]).toMatchObject({ action: 'open_worker', role: 'investigator', status: 'applied' });
  });
});
