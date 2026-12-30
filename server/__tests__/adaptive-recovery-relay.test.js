/** Holds read from the board of members, and the owner's answers handed back to it once. */
import { HOLD_ADVICE } from '../../shared/owner-questions.mjs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import Database from 'better-sqlite3';
import { randomUUID } from 'node:crypto';
import { createRecoveryRelay } from '../pipelines/recovery-relay.js';
import { createRunStore } from '../pipelines/run-store.js';
import { backendWorld } from './helpers/backend.js';

const spied = vi.hoisted(() => ({ runtime: null, client: null, engine: null, router: null, relay: null, order: [] }));
const spying = vi.hoisted(() => (name, record) => async importOriginal => {
  const real = await importOriginal();
  return { ...real, [name]: options => record(options, real[name]) };
});
vi.mock('../terminal-runtime.js', async importOriginal => {
  const real = await importOriginal();
  return { ...real, createTerminalRuntime: (...args) => spied.runtime(real.createTerminalRuntime(...args)) };
});
vi.mock('../cli-naming-client.js', async importOriginal => ({ ...(await importOriginal()), createCliNamingClient: () => spied.client }));
vi.mock('../pipelines/run-engine.js', spying('createRunEngine', (options, real) => {
  const engine = real(options);
  spied.engine = options;
  return { ...engine, answer: async (...args) => { spied.order.push(['answer', ...args]); },
    reconcileOnStartup: async () => { spied.order.push(['reconciled', await options.recoveryHolds(spied.runId)]); return engine.reconcileOnStartup(); } };
}));
vi.mock('../routes/objectives.js', spying('createObjectivesRouter', (options, real) => { spied.router = options; return real(options); }));
// The relay the backend makes, seen from outside. The other tests of this file use it as it is.
vi.mock('../pipelines/recovery-relay.js', spying('createRecoveryRelay', (options, real) => {
  const relay = real(options);
  if (spied.runtime === null) return relay;
  spied.relay = options;
  const seen = name => (...args) => { spied.order.push([name, ...args]); return relay[name](...args); };
  return { ...relay, start: seen('start'), stop: seen('stop'), deliver: seen('deliver') };
}));

const START = '2026-03-01T10:00:00.000Z';
const BOARD = '00000000-0000-4000-8000-000000000061';
const sha = letter => letter.repeat(64);
const cleanup = [];
afterEach(() => { vi.useRealTimers(); cleanup.splice(0).reverse().forEach(fn => fn()); });

/** The program with its board: what it recorded, and what it does with an answer. */
function program() {
  const rows = [];
  const applied = new Map();
  const add = (workflowRunId, kind, body, extra = {}) => {
    const row = { seq: (rows.at(-1)?.seq ?? 0) + 1, at: START, kind, subject: 'R1', actor: kind === 'repair_answer' ? 'owner' : 'service', boardId: BOARD, workflowRunId, stepIndex: 0, attempt: 1, round: 1, body, ...extra };
    rows.push(row);
    return row;
  };
  const hold = (runId, questionId, subject, generation = 1, question = `Repair blocked: what about ${subject}?`) => {
    if (generation === 1) add(runId, 'repair_chain', { key: 'rule.' + subject, risk: null, episode: 1, reopens: null, source: 'verify', originalOwner: 'm1', used: 3, priorFailed: [] }, { subject });
    add(runId, 'repair_hold', { generation, reason: 'specialist_failed', questionId, question, options: ['Go on'], remaining: ['late write'], attempts: 3 }, { subject });
  };
  const self = {
    rows, add, hold, online: true, size: 2,
    recovery: vi.fn(async ({ workflowRunId, afterSeq }) => {
      const later = rows.filter(row => row.workflowRunId === workflowRunId && row.seq > afterSeq);
      const data = later.slice(0, self.size);
      return { asOf: START, afterSeq, throughSeq: data.at(-1)?.seq ?? afterSeq, hasMore: later.length > data.length, data };
    }),
    recoveryAnswer: vi.fn(async ({ workflowRunId, questionId, generation, operationId, answer }) => {
      if (!self.online) return { state: 'offline', reason: null };
      if (applied.get(questionId) === operationId) return { state: 'replayed', reason: null };
      const asked = rows.findLast(row => row.kind === 'repair_hold' && row.body.questionId === questionId);
      if (applied.has(questionId) || asked.body.generation !== generation) return { state: 'conflict', reason: 'The question was answered' };
      applied.set(questionId, operationId);
      add(workflowRunId, 'repair_answer', { questionId, generation, operationId, answer, via: 'host' }, { subject: asked.subject });
      return { state: 'applied', reason: null };
    }),
    typed(runId, questionId, answer, subject = 'R1') {
      applied.set(questionId, 'terminal');
      add(runId, 'repair_answer', { questionId, generation: 1, operationId: null, answer, via: 'terminal' }, { subject });
    },
  };
  return self;
}

function world({ adaptive = true, decisions = null, objective = { version: 'objective-v1', continuesRunId: null } } = {}) {
  const db = new Database(':memory:');
  cleanup.push(() => db.close());
  const runStore = createRunStore(db, { now: () => START, interruptOnStart: false });
  const workflowId = randomUUID();
  const run = runStore.create({
    requestId: 'req-' + randomUUID().slice(0, 8), workflowId, project: 'Demo', host: 'local', input: 'Show the total', status: 'pending', stopReason: null, currentStepIndex: 0, error: null,
    definition: {
      workflowId, workflowName: 'Build', workflowRevision: 4, agentsDecide: false, progressFile: null, notesDir: null, inputMode: 'descriptive', team: null,
      steps: [{ kind: 'node', name: 'Develop', role: 'Developer', prompt: 'Build', repeat: { mode: 'once' }, readOnly: false, approval: false,
        askOwner: false, agent: { id: randomUUID(), name: 'Agent', launchCommand: 'cmd', resetCommand: 'reset' } }],
    },
    steps: [{ status: 'pending', attempt: 0, iteration: 0, roundsCompleted: 0, detail: null, sessionId: null, priorSessionIds: [], startedAt: null, finishedAt: null, elapsedMs: 0 }],
    homePath: '/srv/app', worktreePath: '/srv/worktrees/app', worktreeBranch: 'feature/x', baseCommit: '1'.repeat(40), worktreeState: 'present',
    worktreeDetail: null, inputRequest: null, taskId: null, attachments: [], finishedAt: null,
    qualitySnapshot: { digest: sha('d'), body: { version: 1, requirements: [], dependencies: [], decisions: [] } },
    ...(objective && { objective }),
  });
  const journal = runStore.quality.objectives;
  // Only the status, the request and the revision of the run matter here.
  const over = { status: 'running', inputRequest: null, updatedAt: START };
  const definition = { ...run.definition, ...(adaptive && { adaptive: { policy: 'adaptive-v1', ...(decisions && { decisions }) } }) };
  const seen = { get: id => (id === run.id ? { ...run, definition, ...over } : null), quality: runStore.quality };
  const board = program();
  const warn = vi.fn();
  const resume = vi.fn(async () => { over.status = 'running'; over.inputRequest = null; });
  const relayOf = (extra = {}) => createRecoveryRelay({ runStore: seen, board, resume, now: () => START, warn, ...extra });
  const waits = questions => { over.status = 'needs_input'; over.inputRequest = { questions, truncated: false }; };
  const holdOf = questionId => journal.holds(run.id).findLast(hold => hold.boardQuestionId === questionId);
  const answer = (questionId, text = 'Go on') => {
    const { generation, revision, questionId: id } = holdOf(questionId);
    const operationId = randomUUID();
    journal.appendAnswer(run.id, { operationId, questionId: id, generation, revision, answer: text });
    return operationId;
  };
  return { run, id: run.id, journal, over, board, warn, resume, relay: relayOf(), relayOf, waits, answer, holdOf };
}
const states = w => w.journal.holds(w.id).map(hold => [hold.boardQuestionId, hold.state]);

describe('adaptive-owner-question: a hold beside another question', () => {
  const HOLD = `1. [Q1] Repair blocked: what about R1?\n   a) Go on\n   Recommended: ${HOLD_ADVICE}`;
  const answered = async questions => {
    const w = world({ decisions: 'owner-v1' });
    w.board.hold(w.id, 'Q1', 'R1');
    await w.relay.sync(w.id);
    w.waits(questions);
    w.answer('Q1', 'Use the other parser');
    await w.relay.sync(w.id);
    expect(w.holdOf('Q1').state).toBe('applied');
    return w;
  };

  it('lets the terminal go on when it asks about the hold alone', async () => {
    const w = await answered(HOLD);
    expect(w.resume.mock.calls).toEqual([[w.id, 'Use the other parser']]);
  });

  it.each([
    ['an undeclared one', '2. May I read the ledger?\n   Recommended: Yes'],
    ['a technical one', '2. [Q2] Array or map?\n   Recommended: A map'],
  ])('types nothing into a terminal that asks %s with it', async (_name, other) => {
    const w = await answered(`${HOLD}\n${other}`);
    expect(w.resume).not.toHaveBeenCalled();
  });
});

describe('adaptive-recovery relay: reading the board', () => {
  it('imports every page in order once and goes on from the last row', async () => {
    const w = world();
    w.board.hold(w.id, 'Q1', 'R1');
    w.board.hold(w.id, 'Q2', 'R2');
    await w.relay.sync(w.id);
    await w.relay.sync(w.id);
    expect(w.journal.recovery(w.id).map(record => record.body.sourceSeq)).toEqual([1, 2, 3, 4]);
    expect(w.board.recovery.mock.calls.map(([query]) => query.afterSeq)).toEqual([0, 2, 4]);
    expect(w.board.recovery.mock.calls[0][0]).toEqual({ workflowRunId: w.id, afterSeq: 0, size: expect.any(Number) });
    expect(w.warn).not.toHaveBeenCalled();
  });

  it('warns about a page that conflicts, is out of order or fails, keeps what was read and tries again', async () => {
    const w = world();
    w.board.hold(w.id, 'Q1', 'R1');
    const [chain, hold] = w.board.rows;
    const page = (...data) => ({ asOf: START, afterSeq: 0, throughSeq: 9, hasMore: false, data });
    w.board.recovery.mockResolvedValueOnce(page(hold, chain)).mockResolvedValueOnce(page(chain, { ...chain, body: { ...chain.body, used: 0 } }))
      .mockRejectedValueOnce(new Error('invalid page')).mockRejectedValueOnce(new Error('invalid page')).mockResolvedValueOnce({ ...page(), hasMore: true });
    await w.relay.sync(w.id);
    expect(w.journal.recovery(w.id)).toHaveLength(0);
    await w.relay.sync(w.id);
    expect(w.journal.recovery(w.id)).toHaveLength(1);
    await w.relay.sync(w.id);
    await w.relay.sync(w.id);
    // The same failure is said once, not every five seconds.
    expect(w.warn).toHaveBeenCalledTimes(3);
    await w.relay.sync(w.id);
    expect(w.warn).toHaveBeenCalledTimes(4);
    await w.relay.sync(w.id);
    expect(states(w)).toEqual([['Q1', 'open']]);
    expect(w.warn.mock.calls.every(([message]) => message.includes(w.id))).toBe(true);
  });

  it.each([['an ordinary run', { adaptive: false }], ['a run that measures nothing', { objective: null }]])('asks nothing about %s', async (_what, options) => {
    const w = world(options);
    await w.relay.sync(w.id);
    await w.relay.tick();
    expect(await w.relay.openHolds(w.id)).toEqual([]);
    expect(w.board.recovery).not.toHaveBeenCalled();
    expect(w.warn).not.toHaveBeenCalled();
  });

  it('gives the engine the holds that still wait, read anew, and throws when it cannot know', async () => {
    const w = world();
    expect(await w.relay.openHolds(w.id)).toEqual([]);
    w.board.hold(w.id, 'Q1', 'R1');
    expect((await w.relay.openHolds(w.id)).map(hold => hold.boardQuestionId)).toEqual(['Q1']);
    w.board.online = false;
    w.answer('Q1');
    expect((await w.relay.openHolds(w.id)).map(hold => hold.state)).toEqual(['answered']);
    w.board.online = true;
    await w.relay.deliver(w.id);
    expect(await w.relay.openHolds(w.id)).toEqual([]);
    w.board.recovery.mockRejectedValueOnce(new Error('no program'));
    await expect(w.relay.openHolds(w.id)).rejects.toThrow('no program');
  });

  it('answers the engine while the run is being continued, because the engine may wait for both', async () => {
    const w = world();
    w.board.hold(w.id, 'Q1', 'R1');
    await w.relay.sync(w.id);
    w.answer('Q1');
    w.waits('1. Repair blocked: what about R1?');
    let holds;
    w.resume.mockImplementation(async () => { holds = await w.relay.openHolds(w.id); w.over.status = 'running'; });
    await w.relay.deliver(w.id);
    expect(holds).toEqual([]);
  });
});

describe('adaptive-recovery relay: handing over an answer', () => {
  const held = async (options) => {
    const w = world(options);
    w.board.hold(w.id, 'Q1', 'R1');
    await w.relay.sync(w.id);
    return w;
  };

  it('hands over the stored operation, question and generation, then continues the waiting terminal once', async () => {
    const w = await held();
    w.waits('1. Repair blocked: what\n   about R1?\nRecommended: Go on');
    const operationId = w.answer('Q1');
    await Promise.all([w.relay.deliver(w.id), w.relay.sync(w.id), w.relay.tick()]);
    expect(w.board.recoveryAnswer.mock.calls).toEqual([[{ workflowRunId: w.id, boardId: BOARD, questionId: 'Q1', generation: 1, operationId, answer: 'Go on' }]]);
    expect(w.resume.mock.calls).toEqual([[w.id, 'Go on']]);
    expect(states(w)).toEqual([['Q1', 'applied']]);
    expect(w.warn).not.toHaveBeenCalled();
  });

  it('leaves a run alone that is at work', async () => {
    const w = await held();
    w.answer('Q1');
    await w.relay.deliver(w.id);
    expect(states(w)).toEqual([['Q1', 'applied']]);
    expect(w.resume).not.toHaveBeenCalled();
  });

  it('continues the terminal when the run starts to wait only after the answer was applied', async () => {
    const w = await held();
    w.answer('Q1');
    await w.relay.deliver(w.id);
    w.waits('Repair blocked: what about R1?');
    await w.relay.sync(w.id);
    await w.relay.sync(w.id);
    expect(w.resume).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['another hold', 'Repair blocked: what about R2?'], ['something else', 'Which colour?'], ['words nobody could read', null],
  ])('never types the answer into a terminal that asks about %s', async (_what, questions) => {
    const w = await held();
    w.board.hold(w.id, 'Q2', 'R2');
    await w.relay.sync(w.id);
    w.waits(questions);
    w.answer('Q1');
    await w.relay.deliver(w.id);
    expect(states(w)).toEqual([['Q1', 'applied'], ['Q2', 'open']]);
    expect(w.resume).not.toHaveBeenCalled();
  });

  it('continues a terminal whose question could not be read when only this one was open', async () => {
    const w = await held();
    w.waits(null);
    w.answer('Q1');
    await w.relay.deliver(w.id);
    expect(w.resume).toHaveBeenCalledTimes(1);
  });

  it('does not take the same words of a later generation for the answered question', async () => {
    const w = await held();
    w.answer('Q1');
    await w.relay.deliver(w.id);
    w.board.hold(w.id, 'Q2', 'R1', 2);
    w.waits('Repair blocked: what about R1?');
    // The first read came just too early to see the new hold.
    w.board.recovery.mockImplementationOnce(async ({ afterSeq }) => ({ asOf: START, afterSeq, throughSeq: afterSeq, hasMore: false, data: [] }));
    await w.relay.sync(w.id);
    expect(w.resume).not.toHaveBeenCalled();
    expect(states(w)).toEqual([['Q1', 'applied'], ['Q2', 'open']]);
  });

  it('keeps an answer while nobody is there and hands it over later', async () => {
    const w = await held();
    w.board.online = false;
    w.answer('Q1');
    await w.relay.deliver(w.id);
    expect(states(w)).toEqual([['Q1', 'answered']]);
    w.board.online = true;
    await w.relay.tick();
    expect(states(w)).toEqual([['Q1', 'applied']]);
  });

  it.each(['stopped', 'complete', 'error'])('hands nothing to a run that is %s, and goes on after its Resume', async status => {
    const w = await held();
    w.answer('Q1');
    w.over.status = status;
    await w.relay.deliver(w.id);
    await w.relay.tick();
    await w.relay.tick();
    expect(w.board.recoveryAnswer).not.toHaveBeenCalled();
    expect(states(w)).toEqual([['Q1', 'answered']]);
    Object.assign(w.over, { status: 'running', updatedAt: '2026-03-01T11:00:00.000Z' });
    await w.relay.tick();
    expect(states(w)).toEqual([['Q1', 'applied']]);
  });

  it('obeys a Stop that comes while the board is read', async () => {
    const w = await held();
    w.answer('Q1');
    w.board.recovery.mockImplementationOnce(async ({ afterSeq }) => {
      w.over.status = 'stopped';
      return { asOf: START, afterSeq, throughSeq: afterSeq, hasMore: false, data: [] };
    });
    await w.relay.deliver(w.id);
    expect(w.board.recoveryAnswer).not.toHaveBeenCalled();
  });

  it('gives up an answer that lost to one typed into the terminal, with one warning', async () => {
    const w = await held();
    w.answer('Q1');
    // The page was read just before the other answer was typed.
    w.board.recovery.mockImplementationOnce(async ({ afterSeq }) => {
      w.board.typed(w.id, 'Q1', 'Use the fixture');
      return { asOf: START, afterSeq, throughSeq: afterSeq, hasMore: false, data: [] };
    });
    await w.relay.deliver(w.id);
    await w.relay.tick();
    expect(w.board.recoveryAnswer).toHaveBeenCalledTimes(1);
    expect(w.warn).toHaveBeenCalledTimes(1);
    expect(w.warn.mock.calls[0][0]).toMatch(/The question was answered/);
    expect(states(w)).toEqual([['Q1', 'superseded']]);
    expect(w.resume).not.toHaveBeenCalled();
  });

  it('gives up an answer to an earlier generation', async () => {
    const w = await held();
    w.answer('Q1');
    w.board.hold(w.id, 'Q2', 'R1', 2);
    await w.relay.deliver(w.id);
    expect(w.board.recoveryAnswer).not.toHaveBeenCalled();
    expect(states(w)).toEqual([['Q1', 'superseded'], ['Q2', 'open']]);
  });
});

describe('adaptive-recovery relay: interruptions', () => {
  const waiting = async () => {
    const w = world();
    w.board.hold(w.id, 'Q1', 'R1');
    await w.relay.sync(w.id);
    w.waits('Repair blocked: what about R1?');
    return { ...w, operationId: w.answer('Q1') };
  };

  it('hands over an answer that was stored before a restart', async () => {
    const w = await waiting();
    await w.relayOf().tick();
    expect(states(w)).toEqual([['Q1', 'applied']]);
    expect(w.resume).toHaveBeenCalledTimes(1);
  });

  it('continues the run when the answer was applied and its reply was lost', async () => {
    const w = await waiting();
    const apply = w.board.recoveryAnswer.getMockImplementation();
    w.board.recoveryAnswer.mockImplementationOnce(async input => { await apply(input); throw new Error('timed out'); });
    await w.relay.deliver(w.id);
    expect(w.resume).not.toHaveBeenCalled();
    expect(w.warn).toHaveBeenCalledTimes(1);
    await w.relay.tick();
    expect(w.resume.mock.calls).toEqual([[w.id, 'Go on']]);
    expect(w.board.rows.filter(row => row.kind === 'repair_answer')).toHaveLength(1);
  });

  it('continues the run after a restart between the delivery and its record, or after it', async () => {
    for (const recorded of [false, true]) {
      const w = await waiting();
      await w.board.recoveryAnswer({ workflowRunId: w.id, questionId: 'Q1', generation: 1, operationId: w.operationId, answer: 'Go on' });
      const relay = w.relayOf();
      if (recorded) await relay.openHolds(w.id);
      await relay.tick();
      expect(states(w)).toEqual([['Q1', 'applied']]);
      expect(w.resume.mock.calls).toEqual([[w.id, 'Go on']]);
    }
  });

  it('tries to continue the run again when its terminal could not be reached', async () => {
    const w = await waiting();
    w.resume.mockRejectedValueOnce(new Error('The agent is no longer waiting for an answer.'));
    await w.relay.deliver(w.id);
    expect(w.warn).toHaveBeenCalledTimes(1);
    expect(states(w)).toEqual([['Q1', 'applied']]);
    await w.relay.tick();
    await w.relay.tick();
    expect(w.resume).toHaveBeenCalledTimes(2);
  });

  it('reads the runs on a timer until it is stopped, and hands over nothing after that', async () => {
    vi.useFakeTimers();
    const w = await waiting();
    w.board.online = false;
    const relay = w.relayOf({ intervalMs: 1000 });
    relay.start();
    relay.start();
    await vi.advanceTimersByTimeAsync(2500);
    const asked = w.board.recoveryAnswer.mock.calls.length;
    expect(asked).toBe(3);
    relay.stop();
    w.board.online = true;
    await vi.advanceTimersByTimeAsync(5000);
    await relay.deliver(w.id);
    expect(w.board.recoveryAnswer).toHaveBeenCalledTimes(asked);
    expect(w.resume).not.toHaveBeenCalled();
  });

  it.each(['runStore', 'board', 'resume', 'now', 'warn', 'intervalMs'])('needs a valid %s', name => {
    expect(() => world().relayOf({ [name]: 0 })).toThrow(new RegExp(`recovery relay: ${name}`));
  });
});

describe('adaptive-recovery relay in the real backend', () => {
  it('starts after the reconciliation, which may ask for holds, delivers an answer at once and stops with the backend', async () => {
    spied.runId = randomUUID();
    const deck = backendWorld(spied);
    cleanup.push(() => { spied.runtime = null; });
    try {
      createRunStore(deck.db, { now: () => START, interruptOnStart: false });
      await deck.boot();
      expect(spied.order).toEqual([['reconciled', []], ['start']]);
      await spied.router.onAnswer(spied.runId);
      expect(spied.order.at(-1)).toEqual(['deliver', spied.runId]);
      await spied.relay.resume(spied.runId, 'Go on');
      expect(spied.order.at(-1)).toEqual(['answer', spied.runId, 'Go on', { decided: true }]);
      // It talks to the program through the real adapter.
      expect(await spied.relay.board.recoveryAnswer({ workflowRunId: spied.runId, boardId: BOARD, questionId: 'q', generation: 1, operationId: BOARD, answer: 'Go on' }).catch(error => error.message)).toMatch(/invalid questionId/);
      deck.signal();
      expect(spied.order.at(-1)).toEqual(['stop']);
      expect(deck.output.flat().filter(text => String(text).includes('recovery relay'))).toEqual([]);
    } finally {
      await deck.close();
    }
  });
});
