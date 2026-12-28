import { describe, expect, it, vi } from 'vitest';
import Database from 'better-sqlite3';
import { randomUUID } from 'node:crypto';
import { createObjectiveCollector } from '../pipelines/objective-collector.js';
import { createRunClock } from '../pipelines/run-clock.js';
import { createRunStore } from '../pipelines/run-store.js';

const runId = '771de605-479e-4f8c-a836-392495423401';
const boardId = '771de605-479e-4f8c-a836-392495423999';
const at = n => new Date(Date.UTC(2026, 0, 1, 0, n)).toISOString();
const key = 'b'.repeat(64);

// The journal of contract 2, in memory: a receipt is unique by source, sourceId and phase.
function journal(intent = 'deliver') {
  const records = [];
  return {
    records,
    receipts: () => records.map(r => r.body),
    store: {
      read: id => id === runId ? { objectiveId: runId, revision: 1, records: [
        { id: 'o', seq: 1, kind: 'objective', actor: 'host', body: { intent }, createdAt: at(0) }, ...records] } : null,
      runIds: () => [runId],
      memberHighWater: () => records.reduce((m, r) => r.body.source === 'member' ? Math.max(m, r.body.sourceSeq) : m, 0),
      appendReceipt(id, body) {
        const same = records.find(r => r.body.source === body.source && r.body.sourceId === body.sourceId && r.body.phase === body.phase);
        if (same) {
          if (JSON.stringify(same.body) !== JSON.stringify(body)) throw new Error('409 conflict');
          return { replayed: true, event: same };
        }
        const event = { id: String(records.length), seq: records.length + 2, kind: 'measurement', actor: 'host', body, createdAt: at(0) };
        records.push(event);
        return { replayed: false, event };
      },
    },
  };
}

const step = (name, role, extra = {}) => ({ kind: 'node', name, role, readOnly: false, agent: { launchCommand: 'agent' }, ...extra });
const memberStep = step('Develop', 'Developer', { agent: { launchCommand: 'group-runner --profile p' } });
const row = (seq, status, minute, stepIndex = 0, attempt = 1) => ({ seq, run_id: runId, step: stepIndex, status, at: at(minute), first: 0, attempt });
const turn = (seq, phase, extra = {}) => ({
  seq, phase, boardId, workflowRunId: runId, stepIndex: 0, attempt: 1, round: 1, memberId: 'm1', turn: 1,
  provider: 'claude', model: 'opus', effort: null, work: 'piece', sessionKey: key, startedAt: at(1),
  endedAt: phase === 'closed' ? at(4) : null, outcome: phase === 'closed' ? 'ok' : null,
  inputTokens: phase === 'closed' ? 10 : null, outputTokens: phase === 'closed' ? 5 : null,
  costUsd: null, shared: 'none', ...extra,
});
// Serves the rows after afterSeq, two at a time.
const feed = rows => vi.fn(async ({ afterSeq }) => {
  const data = rows.filter(r => r.seq > afterSeq).slice(0, 2);
  return { asOf: at(9), afterSeq, throughSeq: 99, hasMore: rows.some(r => r.seq > (data.at(-1)?.seq ?? afterSeq)), data };
});

function setup({ steps = [step('Develop', 'Developer')], clock = [], rows = [], status = 'running', intent, purpose = 'work', memberActivity } = {}) {
  const j = journal(intent);
  const run = { id: runId, status, updatedAt: at(9), purpose, definition: { steps } };
  const activity = memberActivity ?? feed(rows);
  const warn = vi.fn();
  const clockRows = [...clock];
  const collector = createObjectiveCollector({
    runStore: { get: id => id === runId ? run : null, quality: { objectives: j.store } },
    readRunClock: () => clockRows, memberActivity: activity,
    isContainerAgent: command => command.startsWith('group-runner'), now: () => at(10), warn,
  });
  return { collector, j, run, activity, warn, clockRows };
}

describe('objective collector (adaptive-accounting)', () => {
  it('records each running interval of a step attempt as an opened and a closed host receipt', async () => {
    const { collector, j, activity } = setup({ clock: [row(1, 'running', 0), row(2, 'needs_input', 3), row(3, 'running', 5, 0, 2)] });
    await collector.sync(runId);
    expect(j.receipts()).toEqual([
      { version: 1, objectiveId: runId, sourceId: `run:${runId}:1`, sourceSeq: 1, source: 'host', phase: 'opened', container: false,
        role: 'implementation', stepIndex: 0, attempt: 1, boardId: null, round: null, memberId: null, turn: null, sessionKey: null,
        startedAt: at(0), endedAt: null, outcome: null, usage: null, cost: null,
        missing: [expect.objectContaining({ field: 'endedAt' }), expect.objectContaining({ field: 'usage' }), expect.objectContaining({ field: 'cost' })], supersedes: null },
      expect.objectContaining({ sourceId: `run:${runId}:1`, phase: 'closed', sourceSeq: 2, endedAt: at(3),
        missing: [expect.objectContaining({ field: 'usage' }), expect.objectContaining({ field: 'cost' })] }),
      expect.objectContaining({ sourceId: `run:${runId}:3`, phase: 'opened', attempt: 2, startedAt: at(5) }),
    ]);
    expect(activity).not.toHaveBeenCalled();
  });

  it('closes an open interval on a later sync and repeats without adding anything', async () => {
    const { collector, j, clockRows, warn } = setup({ clock: [row(1, 'running', 0)] });
    await collector.sync(runId);
    await collector.sync(runId);
    clockRows.push(row(2, 'complete', 2));
    await collector.sync(runId);
    await collector.sync(runId);
    expect(j.receipts().map(r => r.phase)).toEqual(['opened', 'closed']);
    expect(warn).not.toHaveBeenCalled();
  });

  it('keeps what the opened receipt said about a step whose agent changed meanwhile', async () => {
    const steps = [memberStep];
    const { collector, j, clockRows, warn } = setup({ steps, clock: [row(1, 'running', 0)] });
    await collector.sync(runId);
    steps[0] = step('Develop', 'Developer');
    clockRows.push(row(2, 'running', 2, 0, 2));
    await collector.sync(runId);
    expect(j.receipts().map(r => [r.phase, r.attempt, r.container])).toEqual([['opened', 1, true], ['closed', 1, true], ['opened', 2, false]]);
    expect(warn).not.toHaveBeenCalled();
  });

  it.each([
    [step('Prepare', '', { kind: 'setup' }), 'setup'], [step('Fix', 'Developer'), 'implementation'],
    [step('Review', 'Reviewer'), 'verification'], [step('Verify', 'Tester'), 'verification'],
    [step('UX', 'UX Reviewer'), 'verification'], [step('Investigate', 'Investigator', { readOnly: true }), 'diagnosis'],
    [step('Plan', 'Planner'), 'coordination'], [step('Commit', 'Committer'), 'coordination'],
  ])('gives step %o the role %s', async (node, role) => {
    const { collector, j } = setup({ steps: [node], clock: [row(1, 'running', 0)] });
    await collector.sync(runId);
    expect(j.receipts()[0].role).toBe(role);
  });

  it('counts the other steps of a diagnose-only objective as diagnosis', async () => {
    const { collector, j } = setup({ steps: [step('Report', 'Analyst')], intent: 'diagnose', clock: [row(1, 'running', 0)] });
    await collector.sync(runId);
    expect(j.receipts()[0].role).toBe('diagnosis');
  });

  it('records member turns, reporter and split work as coordination, over every page', async () => {
    const rows = [
      turn(1, 'opened', { work: 'split' }), turn(2, 'closed', { work: 'split', costUsd: 0.5, shared: 'tokens' }),
      turn(3, 'opened', { turn: 2 }), turn(4, 'closed', { turn: 2, inputTokens: null, outputTokens: null }),
      turn(5, 'opened', { memberId: 'reporter', work: 'reporter' }),
    ];
    const { collector, j, activity } = setup({ steps: [memberStep], clock: [row(1, 'running', 0)], rows });
    await collector.sync(runId);
    const members = j.receipts().filter(r => r.source === 'member');
    expect(members.map(r => [r.sourceSeq, r.phase, r.role])).toEqual([
      [1, 'opened', 'coordination'], [2, 'closed', 'coordination'], [3, 'opened', 'implementation'],
      [4, 'closed', 'implementation'], [5, 'opened', 'coordination'],
    ]);
    expect(members[0].sourceId).toBe(members[1].sourceId);
    expect(members[0].sourceId).not.toBe(members[2].sourceId);
    expect(members[1]).toMatchObject({
      container: false, boardId, memberId: 'm1', turn: 1, round: 1, sessionKey: key, startedAt: at(1), endedAt: at(4), outcome: 'ok',
      usage: { basis: 'delta', shared: true, input: 10, output: 5, cacheRead: null, reasoning: null },
      cost: { amount: 0.5, currency: 'USD' },
      missing: [expect.objectContaining({ field: 'usage.cacheRead' }), expect.objectContaining({ field: 'usage.reasoning' })],
    });
    expect(members[3]).toMatchObject({ usage: null, cost: null,
      missing: [expect.objectContaining({ field: 'usage' }), expect.objectContaining({ field: 'cost' })] });
    expect(activity.mock.calls.map(c => c[0].afterSeq)).toEqual([0, 2, 4]);
    expect(activity.mock.calls[0][0]).toEqual({ workflowRunId: runId, afterSeq: 0, size: 100 });
  });

  it('continues from the last member sequence after a crash between pages', async () => {
    const rows = [turn(1, 'opened'), turn(2, 'closed'), turn(3, 'opened', { turn: 2 })];
    let fail = true;
    const read = feed(rows);
    const memberActivity = vi.fn(async query => {
      if (query.afterSeq === 2 && fail) throw new Error('program gone');
      return read(query);
    });
    const { collector, j, warn } = setup({ steps: [memberStep], memberActivity, clock: [row(1, 'running', 0)] });
    await collector.sync(runId);
    expect(warn).toHaveBeenCalledWith(expect.stringMatching(new RegExp(runId + '.*program gone')));
    expect(j.receipts().filter(r => r.source === 'member')).toHaveLength(2);
    fail = false;
    await collector.sync(runId);
    expect(j.receipts().filter(r => r.source === 'member')).toHaveLength(3);
    expect(memberActivity.mock.calls.at(-1)[0].afterSeq).toBe(2);
  });

  it('serialises concurrent syncs of one run', async () => {
    let active = 0;
    let peak = 0;
    const read = feed([turn(1, 'opened')]);
    const { collector, j, warn } = setup({ steps: [memberStep], clock: [row(1, 'running', 0)], memberActivity: async query => {
      peak = Math.max(peak, ++active);
      await new Promise(resolve => setTimeout(resolve, 5));
      active--;
      return read(query);
    } });
    await Promise.all([collector.sync(runId), collector.sync(runId), collector.sync(runId)]);
    expect(peak).toBe(1);
    expect(j.receipts()).toHaveLength(2);
    expect(warn).not.toHaveBeenCalled();
  });

  it('polls an ended run until its open turn is closed, then leaves it alone', async () => {
    const rows = [turn(1, 'opened')];
    const { collector, j, activity } = setup({ steps: [memberStep], status: 'complete', purpose: 'eval',
      clock: [row(1, 'running', 0), row(2, 'complete', 2)], rows });
    await collector.tick();
    await collector.tick();
    expect(activity).toHaveBeenCalledTimes(2);
    rows.push(turn(2, 'closed'));
    await collector.tick();
    expect(j.receipts().filter(r => r.source === 'member').map(r => r.phase)).toEqual(['opened', 'closed']);
    activity.mockClear();
    await collector.tick();
    expect(activity).not.toHaveBeenCalled();
  });

  it('does not touch a run without an objective', async () => {
    const { collector, activity, j } = setup();
    await collector.sync('771de605-479e-4f8c-a836-392495423000');
    expect(activity).not.toHaveBeenCalled();
    expect(j.records).toHaveLength(0);
  });

  it('warns about a missing run clock attempt and does not reject', async () => {
    const { collector, warn } = setup({ clock: [row(1, 'running', 0, 0, null)] });
    await expect(collector.sync(runId)).resolves.toBeUndefined();
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('attempt'));
  });

  it('starts ticking once and stops', async () => {
    vi.useFakeTimers();
    try {
      const { collector, activity } = setup({ steps: [memberStep], clock: [row(1, 'running', 0)] });
      collector.start();
      collector.start();
      await vi.advanceTimersByTimeAsync(0);
      expect(activity).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(5000);
      expect(activity).toHaveBeenCalledTimes(2);
      collector.stop();
      await vi.advanceTimersByTimeAsync(20000);
      expect(activity).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each(['runStore', 'readRunClock', 'memberActivity', 'isContainerAgent', 'now', 'warn'])('requires %s', name => {
    const options = { runStore: { get() {}, quality: { objectives: {} } }, readRunClock() {}, memberActivity() {},
      isContainerAgent() {}, now() {}, warn() {} };
    delete options[name];
    expect(() => createObjectiveCollector(options)).toThrow(name);
  });
});

// The same collector over the real run store, journal and run clock.
describe('objective collector on the stored journal (adaptive-accounting)', () => {
  function stored({ rows, purpose = 'work', verify = false }) {
    const db = new Database(':memory:');
    let minute = 0;
    const runs = createRunStore(db, { now: () => at(minute++), interruptOnStart: false });
    const readRunClock = createRunClock(db);
    const workflowId = randomUUID();
    const idle = { status: 'pending', attempt: 0, iteration: 0, roundsCompleted: 0, detail: null, sessionId: null, priorSessionIds: [], startedAt: null, finishedAt: null, elapsedMs: 0 };
    const developer = { kind: 'node', name: 'Develop', role: 'Developer', prompt: 'Build', repeat: { mode: 'once' },
      readOnly: false, approval: false, askOwner: false, agent: { id: randomUUID(), name: 'Agent', launchCommand: 'group-runner --profile p', resetCommand: 'reset' } };
    const steps = [developer];
    if (verify) steps.push({ ...developer, name: 'Verify', role: 'Tester', prompt: 'Verify',
      agent: { ...developer.agent, id: randomUUID(), name: 'Verifier', launchCommand: 'agent' } });
    const run = runs.create({
      requestId: 'req-' + randomUUID().slice(0, 8), workflowId, project: 'Demo', host: 'local', input: 'Invented request', purpose,
      status: 'pending', stopReason: null, currentStepIndex: 0, error: null,
      definition: { workflowId, workflowName: 'Build', workflowRevision: 1, agentsDecide: false, progressFile: null, notesDir: null,
        inputMode: 'descriptive', team: null, steps },
      steps: steps.map(() => ({ ...idle })), homePath: '/srv/app', worktreePath: '/srv/worktrees/app', worktreeBranch: 'feature/x', baseCommit: '1'.repeat(40),
      worktreeState: 'present', worktreeDetail: null, inputRequest: null, taskId: null, attachments: [], finishedAt: null,
      qualitySnapshot: { digest: 'a'.repeat(64), body: { version: 1, requirements: [], dependencies: [], decisions: [] } },
      objective: { version: 'objective-v1', continuesRunId: null },
    });
    runs.update(run.id, { status: 'running', steps: [{ ...idle, status: 'running', attempt: 1, startedAt: at(1) }, ...run.steps.slice(1)] });
    const activity = feed(rows.map(row => ({ ...row, workflowRunId: run.id })));
    const warn = vi.fn();
    const collector = createObjectiveCollector({ runStore: runs, readRunClock, memberActivity: activity,
      isContainerAgent: command => command.startsWith('group-runner'), now: () => at(30), warn });
    const receipts = () => runs.quality.objectives.read(run.id).records.filter(r => r.kind === 'measurement').map(r => r.body);
    return { runs, run, collector, warn, activity, receipts, db };
  }

  it('closes the previous step at attempt zero and collects the next launch exactly once', async () => {
    const { collector, receipts, warn, runs, run, db } = stored({ rows: [], verify: true });
    try {
      const first = runs.get(run.id);
      await collector.sync(run.id);
      const done = { ...first.steps[0], status: 'complete', finishedAt: at(2) };
      const pending = first.steps[1];
      const handoff = runs.update(run.id, { currentStepIndex: 1, steps: [done, pending] });
      await collector.tick();
      expect(warn).not.toHaveBeenCalled();
      expect(receipts().map(r => [r.phase, r.endedAt])).toEqual([['opened', null], ['closed', handoff.updatedAt]]);

      const launched = { ...pending, status: 'launching', attempt: 1, startedAt: at(3) };
      const next = runs.update(run.id, { steps: [done, launched] });
      const end = runs.update(run.id, { status: 'complete', finishedAt: at(4),
        steps: [done, { ...launched, status: 'complete', finishedAt: at(4) }] });
      await collector.sync(run.id);
      await collector.sync(run.id);
      expect(warn).not.toHaveBeenCalled();
      expect(receipts().map(r => [r.role, r.attempt, r.phase, r.startedAt, r.endedAt])).toEqual([
        ['implementation', 1, 'opened', first.updatedAt, null],
        ['implementation', 1, 'closed', first.updatedAt, handoff.updatedAt],
        ['verification', 1, 'opened', next.updatedAt, null],
        ['verification', 1, 'closed', next.updatedAt, end.updatedAt],
      ]);
    } finally { db.close(); }
  });

  it.each(['work', 'eval'])('stores host and member receipts of a %s run that the journal accepts', async purpose => {
    const rows = [turn(1, 'opened'), turn(2, 'closed', { inputTokens: null, costUsd: 0.25 }), turn(3, 'opened', { turn: 2 }),
      turn(4, 'closed', { turn: 2, inputTokens: null, outputTokens: null, sessionKey: null })];
    const { collector, receipts, warn, runs, run, db } = stored({ rows, purpose });
    await collector.sync(run.id);
    expect(warn).not.toHaveBeenCalled();
    expect(receipts().map(r => `${r.source}:${r.phase}`)).toEqual(['host:opened', 'member:opened', 'member:closed', 'member:opened', 'member:closed']);
    expect(runs.quality.objectives.memberHighWater(run.id)).toBe(4);
    db.close();
  });

  it('takes the role from the closed row without changing the turn identity', async () => {
    const rows = [turn(1, 'opened', { work: null }), turn(2, 'closed', { work: 'split' })];
    const { collector, receipts, warn, run, db } = stored({ rows });
    await collector.sync(run.id);
    await collector.sync(run.id);
    expect(warn).not.toHaveBeenCalled();
    const [, opened, closed] = receipts();
    expect(opened).toMatchObject({ role: 'implementation', phase: 'opened' });
    expect(closed).toMatchObject({ sourceId: opened.sourceId, role: 'coordination', phase: 'closed', supersedes: null, startedAt: at(1), endedAt: at(4) });
    expect(receipts()).toHaveLength(3);
    db.close();
  });

  it('stops polling an ended run when the member turn closes', async () => {
    const rows = [turn(1, 'opened', { work: null }), turn(2, 'closed', { work: 'split' })];
    const { collector, runs, run, activity, db } = stored({ rows });
    runs.update(run.id, { status: 'complete', finishedAt: at(20), steps: [{ ...runs.get(run.id).steps[0], status: 'complete' }] });
    await collector.tick();
    await collector.tick();
    expect(activity).toHaveBeenCalledTimes(1);
    db.close();
  });
});
