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
  let decide;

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
    vi.useFakeTimers();
    const clock = { now: () => performance.now(), setTimeout, clearTimeout };
    decide = vi.fn(async () => '{"action":"open_worker","role":"investigator","reason":"Start looking"}');
    engine = createTaskDriverEngine({
      store, panes, agentStore: agents, clock, logger: { error: vi.fn() },
      client: { decide },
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
    vi.useRealTimers();
  });

  const prompt = JSON.stringify({ action: 'prompt', role: 'investigator', prompt: 'Check the save button', reason: 'Investigate' });
  const idle = (kind = 'unreadable') => ({ ...ready('sess-1'), input: { kind }, text: 'private screen' });

  it.each(['unreadable', 'draft'])('blocks once after 30 seconds of idle %s input and resumes on the same worker', async kind => {
    await vi.advanceTimersByTimeAsync(0);
    const { id } = store.listDriving()[0];
    panes.observe.mockResolvedValue(idle(kind));
    await vi.advanceTimersByTimeAsync(34_999); // first observation at 5 seconds
    expect(store.openQuestion(id)).toBeNull();
    await vi.advanceTimersByTimeAsync(1);
    expect(store.get(id)).toMatchObject({ activity: 'blocked', promptsSent: 0 });
    const question = store.openQuestion(id);
    expect(question.message).toContain('investigator');
    expect(question.message).toContain('sess-1');
    expect(question.message).toContain(kind === 'draft' ? 'draft' : 'read');
    expect(question.message).not.toContain('private screen');
    await vi.advanceTimersByTimeAsync(60_000);
    expect(store.turns(id).filter(turn => turn.action === 'ask_owner')).toHaveLength(1);
    expect(decide).toHaveBeenCalledTimes(1);
    expect(panes.typeLiteral).not.toHaveBeenCalled();
    expect(panes.pressEnter).not.toHaveBeenCalled();

    engine.reply(id, 'Checked the editor');
    await vi.advanceTimersByTimeAsync(5_000);
    expect(store.openQuestion(id)).toBeNull();
    panes.observe.mockResolvedValue(ready('sess-1'));
    decide.mockResolvedValue(prompt);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(started).toEqual(['sess-1']);
    expect(store.get(id).promptsSent).toBe(1);
    expect(panes.pressEnter).toHaveBeenCalledTimes(1);
  });

  it('restarts the idle interval after work and requires two fresh empty samples after a redraw', async () => {
    await vi.advanceTimersByTimeAsync(0);
    const { id } = store.listDriving()[0];
    panes.observe.mockResolvedValue(idle());
    await vi.advanceTimersByTimeAsync(30_000);
    panes.observe.mockResolvedValue({ ...idle(), executionStatus: 'running' });
    await vi.advanceTimersByTimeAsync(60_000);
    panes.observe.mockResolvedValue(idle());
    await vi.advanceTimersByTimeAsync(30_000);
    expect(store.openQuestion(id)).toBeNull();
    decide.mockResolvedValue(prompt);
    panes.observe.mockResolvedValueOnce(ready('sess-1')).mockResolvedValueOnce(idle()).mockResolvedValue(ready('sess-1'));
    await vi.advanceTimersByTimeAsync(15_000);
    expect(panes.typeLiteral).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(panes.typeLiteral).toHaveBeenCalledTimes(1);
  });

  it('tracks idle waits per worker and does not count time spent checking another worker', async () => {
    await vi.advanceTimersByTimeAsync(0);
    const { id } = store.listDriving()[0];
    store.markWorker(id, 'fixer', {
      sessionId: 'sess-2', paneId: '%2', incarnationId: 'inc-2', agentCli: 'grok', status: 'working',
    });
    const fixer = { ...ready('sess-2'), paneId: '%2', incarnationId: 'inc-2', agentCli: 'grok' };
    panes.observe.mockImplementation(async session => session === 'sess-1' ? idle() : fixer);
    await vi.advanceTimersByTimeAsync(30_000);
    panes.observe.mockImplementation(async session => session === 'sess-1' ? ready(session) : { ...fixer, input: { kind: 'unreadable' } });
    await vi.advanceTimersByTimeAsync(30_000);
    expect(store.openQuestion(id)).toBeNull();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(store.openQuestion(id)?.message).toMatch(/fixer.*sess-2/);
    expect(panes.typeLiteral).not.toHaveBeenCalled();
  });

  it('waits for the current observation before polling again', async () => {
    await vi.advanceTimersByTimeAsync(0);
    const { promise, resolve } = Promise.withResolvers();
    panes.observe.mockClear().mockReturnValueOnce(promise);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(panes.observe).toHaveBeenCalledTimes(1);
    resolve(ready('sess-1'));
    await vi.advanceTimersByTimeAsync(0);
  });

  it.each([
    ['unreadable input', { input: { kind: 'unreadable' } }], ['a draft', { input: { kind: 'draft' } }],
    ['a running agent', { executionStatus: 'running' }], ['a different CLI', { agentCli: 'grok' }],
    ['a dead terminal', { dead: true }], ['a replacement pane', { paneId: '%2' }],
    ['a different incarnation', { incarnationId: 'inc-2' }], ['a changed workspace', { text: 'different workspace' }],
  ])('does not write if the final observation shows %s', async (_name, changes) => {
    await vi.advanceTimersByTimeAsync(0);
    const storeId = store.listDriving()[0].id;
    decide.mockImplementation(async () => {
      panes.observe.mockResolvedValue({ ...ready('sess-1'), ...changes });
      return prompt;
    });
    await vi.advanceTimersByTimeAsync(10_000);
    expect(decide).toHaveBeenCalledTimes(2);
    expect(panes.typeLiteral).not.toHaveBeenCalled();
    expect(panes.pressEnter).not.toHaveBeenCalled();
    expect(store.turns(storeId).some(turn => turn.action === 'prompt')).toBe(false);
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
