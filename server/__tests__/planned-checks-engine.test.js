import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import Database from 'better-sqlite3';
import { createRunStore } from '../pipelines/run-store.js';
import { createRunEngine } from '../pipelines/run-engine.js';
import { createTerminalWorkflow } from '../terminal-workflow.js';
import { createDecisionStore } from '../pipelines/decision-store.js';
import { createAnswerStore } from '../pipelines/answer-store.js';
import { createNoteStore } from '../pipelines/note-store.js';
import { createReviewStore } from '../pipelines/review-store.js';
import { createPhaseRoundStore } from '../pipelines/phase-round-store.js';

// A run with planned checks over the real store, engine and terminal loop; only the agents are scripted.
const WORKFLOW_ID = '11111111-1111-4111-8111-111111111111';
const DEVELOPER = '22222222-2222-4222-8222-222222222222';
const CHECKER = '33333333-3333-4333-8333-333333333333';
const TIMEOUTS = { agentReadySeconds: 120, resetSettleSeconds: 15, finalSignalIdleSeconds: 24, lostPromptSeconds: 30, stallWarningMinutes: 15 };
const agent = (id, name, launchCommand = 'codex') => ({ id, name, launchCommand, resetCommand: '/clear',
  assignment: { agentRevision: 4, source: 'team', teamId: WORKFLOW_ID, teamRevision: 1 } });
const node = (name, repeat, overrides = {}) => ({ kind: 'node', role: '', askOwner: false, readOnly: false, approval: false, name, prompt: `do ${name}`, repeat,
  agent: agent(name === 'Develop' ? DEVELOPER : CHECKER, name.toLowerCase()), ...overrides });
const step = () => ({ status: 'pending', sessionId: null, priorSessionIds: [], attempt: 0, iteration: 0, roundsCompleted: 0, detail: null, startedAt: null, finishedAt: null, elapsedMs: 0 });
const databases = [];

beforeEach(() => vi.useFakeTimers());
afterEach(async () => { await vi.advanceTimersByTimeAsync(5000); vi.useRealTimers(); for (const db of databases.splice(0)) db.close(); });

/** A todo of `count` phases with two tasks each. */
function todo(count) {
  const done = Array(count).fill(0);
  const phases = () => done.map((tasksDone, index) => ({ number: index + 1, position: index + 1, title: `Part ${index + 1}`, tasksDone, tasksTotal: 2 }));
  return {
    done,
    finish(amount = 1) { for (let i = 0; i < amount; i += 1) done[done.findIndex(ticked => ticked < 2)] = 2; },
    tick() { done[done.findIndex(ticked => ticked < 2)] += 1; },
    finished: () => done.filter(ticked => ticked === 2).length,
    read() {
      const list = phases();
      const phase = list.find(item => item.tasksDone < 2) ?? null;
      return { file: 'docs/todo.md', status: phase ? 'in_progress' : 'all_done', phaseCount: count, phases: list, phase,
        tasksDone: done.reduce((sum, ticked) => sum + ticked, 0), tasksTotal: count * 2 };
    },
  };
}

function bench({ plan, checks = { everyPhases: 3, verifyRepairs: true }, develop, verify, steps, db = new Database(':memory:'), engineExtras = {}, create = true, max = 8, notesDir = null }) {
  if (!databases.includes(db)) databases.push(db);
  const runStore = createRunStore(db, { interruptOnStart: false });
  const prompts = [];   // [step, text] of each prompt sent
  const workflows = [];
  let sessions = db.prepare('SELECT count(*) AS n FROM pipeline_runs').get().n * 10;
  const act = { Develop: develop, Verify: verify };
  const createWorkflow = vi.fn(({ notify }) => {
    const workflow = createTerminalWorkflow({ notify, resetTimeoutMs: 15000, handoffIdleMs: 24000, write(data) {
      if (data.includes('/clear')) setTimeout(() => workflow.output('new conversation\r\n> '), 200);
      if (!data.includes('Iteration identifier')) return;
      const name = /do (\w+)/.exec(data)[1];
      prompts.push([name, data]);
      setTimeout(async () => {
        const signal = await (act[name] ?? (() => 'COMPLETE'))(prompts.filter(([sent]) => sent === name).length);
        if (signal) workflow.output(`[[CDW:${workflow.signalIdentifier()}:${signal}]]`);
      }, 500);
    } });
    workflows.push(workflow);
    return workflow;
  });
  const idle = { executionReason: 'agent_prompt_idle', foregroundCommand: 'node', lines: ['› '], profile: { promptVisible: () => true, skillPrefix: '/' }, isAlive: true, entryExists: true };
  const engine = createRunEngine({
    readAgentPluginsOff: () => [], readTimeouts: () => TIMEOUTS, runStore, createWorktree: vi.fn(async () => ({ baseCommit: 'a'.repeat(40) })),
    startSession: vi.fn(async () => `Demo-${sessions += 1}`), attachBackground: vi.fn(() => ({ write() {}, release() {} })), createWorkflow,
    classifyReadiness: () => 'ready', readExecutionState: async () => idle, readScreen: async () => [], readProgress: async () => plan?.read() ?? null,
    readProgressCount: async () => null, decisionStore: createDecisionStore(db), answerStore: createAnswerStore(db), writeBrief: async () => null,
    noteStore: createNoteStore(db), reviewStore: createReviewStore(db), phaseRoundStore: createPhaseRoundStore(db), removeWorktree: async () => ({ ok: true }),
    listDirtyPaths: async () => [], pathExists: async () => true, terminalAvailable: () => true, setTerminalMuted: () => true, listWorktreeTerminals: () => [],
    restartAgentTerminal: async () => {}, typeIntoTerminal: async () => {}, inspectTerminal: async () => ({}), terminalInFolder: async () => true,
    setTimeout, now: () => new Date().toISOString(), readinessPollMs: 1000, dialogPollMs: 600000, launchEnterDelayMs: 100, ...engineExtras,
  });
  const definition = { workflowId: WORKFLOW_ID, workflowName: 'Paced', workflowRevision: 1, agentsDecide: false, progressFile: null, notesDir,
    ...(checks && { checks }), steps: steps ?? [node('Develop', { mode: 'until_complete', max }), node('Verify', { mode: 'loop_back', toStepIndex: 0, max: 40 })] };
  const run = create ? runStore.create({ requestId: 'req-1', workflowId: WORKFLOW_ID, project: 'Demo', input: 'ship it', status: 'pending', stopReason: null,
    currentStepIndex: 0, error: null, definition, steps: definition.steps.map(step), homePath: '/srv/home', worktreePath: '/srv/run', worktreeBranch: 'workflow/run',
    baseCommit: 'a'.repeat(40), worktreeState: 'present', worktreeDetail: null, inputRequest: null, taskId: null, finishedAt: null }) : runStore.list()[0];
  const statuses = new Set();
  const settle = async (until = () => ['complete', 'error', 'stopped', 'limit_paused', 'awaiting_approval', 'needs_input'].includes(runStore.get(run.id).status), limit = 1200) => {
    for (let i = 0; i < limit && !until(); i += 1) { await vi.advanceTimersByTimeAsync(500); statuses.add(runStore.get(run.id).status); }
    expect(until(), `run is ${JSON.stringify({ status: runStore.get(run.id).status, error: runStore.get(run.id).error })}`).toBe(true);
    return runStore.get(run.id);
  };
  const audit = () => runStore.auditPage(run.id, { page: 0, size: 100, direction: 'asc', stepIndex: null }).data;
  return { db, runStore, engine, run, prompts, workflows, statuses, settle, audit, turns: () => runStore.turns.list(run.id) };
}

/** Each Develop pass finishes one phase; each check notes how many were finished and asks for the rest. */
function onePhaseAPass(count, overrides = {}) {
  const plan = todo(count);
  const checkedAfter = [];
  const ctx = bench({ plan, develop: () => { plan.finish(); return 'CONTINUE'; },
    verify: () => { checkedAfter.push(plan.finished()); return plan.finished() === count ? 'COMPLETE' : 'CONTINUE'; }, ...overrides });
  return { plan, checkedAfter, ...ctx };
}

describe('a planned check after every N phases', () => {
  it.each([[1, [1, 2, 3, 4, 5, 6, 7]], [3, [3, 6, 7]], [20, [7]]])('with N = %i checks seven phases after %j', async (everyPhases, expected) => {
    const ctx = onePhaseAPass(7, { checks: { everyPhases, verifyRepairs: true } });
    ctx.engine.start(ctx.run.id);
    expect((await ctx.settle()).status).toBe('complete');
    expect(ctx.checkedAfter).toEqual(expected);
    expect(ctx.prompts.filter(([name]) => name === 'Develop')).toHaveLength(7);
    for (const status of ['limit_paused', 'stopped', 'needs_input', 'error']) expect(ctx.statuses).not.toContain(status);
  });

  it('records one turn for each phase, and ends the last one before a check', async () => {
    const ctx = onePhaseAPass(4);
    ctx.engine.start(ctx.run.id);
    await ctx.settle();
    expect(ctx.turns().map(turn => [turn.turn, turn.reason, turn.kind, turn.phase.position, turn.builtPhases.map(phase => phase.position), turn.endReason])).toEqual([
      [1, 'start', 'build', 1, [1], 'finished'], [2, 'next_phase', 'build', 2, [2], 'finished'], [3, 'next_phase', 'build', 3, [3], 'check'], [4, 'next_phase', 'build', 4, [4], 'check']]);
    expect(ctx.audit().filter(event => event.kind === 'turn_started').map(event => event.detail)).toEqual([
      'Turn 1: build, start, phase 1', 'Turn 2: build, next_phase, phase 2', 'Turn 3: build, next_phase, phase 3', 'Turn 4: build, next_phase, phase 4']);
    expect(ctx.turns()[0]).toMatchObject({ stepIndex: 0, agentId: DEVELOPER, agentName: 'develop', agentRevision: 4, agentEffort: null, rotationSize: 1, finishedBefore: [] });
  });

  it('says in the audit why Develop handed over', async () => {
    const ctx = onePhaseAPass(4);
    ctx.engine.start(ctx.run.id);
    await ctx.settle();
    expect(ctx.audit().filter(entry => entry.kind === 'step_complete' && entry.stepIndex === 0).map(entry => entry.detail))
      .toEqual(['Handed over for a planned check after 3 phases', 'Handed over for the final check after 1 phase']);
  });

  it('does not count what was finished before the run, and counts every phase of one pass', async () => {
    const plan = todo(8);
    plan.finish(2);
    const checkedAfter = [];
    const ctx = bench({ plan, develop: pass => { plan.finish(pass === 1 ? 1 : 2); return 'CONTINUE'; }, verify: () => { checkedAfter.push(plan.finished()); return plan.finished() === 8 ? 'COMPLETE' : 'CONTINUE'; } });
    ctx.engine.start(ctx.run.id);
    await ctx.settle();
    expect(checkedAfter).toEqual([5, 8]);
    expect(ctx.turns()[0].finishedBefore.map(phase => phase.position)).toEqual([1, 2]);
    expect(ctx.turns()[1].builtPhases.map(phase => phase.position)).toEqual([4, 5]);
  });

  it('takes no phase for built in the run when the todo could not be read at its start', async () => {
    const plan = todo(7);
    plan.finish(3);
    const checkedAfter = [];
    let reads = 0;
    const unreadable = { file: 'docs/todo.md', status: 'unreadable', phaseCount: null, phases: null, phase: null, tasksDone: 0, tasksTotal: 0 };
    const ctx = bench({ plan, develop: () => { plan.finish(); return 'CONTINUE'; }, verify: () => { checkedAfter.push(plan.finished()); return plan.finished() === 7 ? 'COMPLETE' : 'CONTINUE'; },
      engineExtras: { readProgress: async () => (ctx.prompts.length === 0 ? (reads += 1, unreadable) : plan.read()) } });
    ctx.engine.start(ctx.run.id);
    expect((await ctx.settle()).status).toBe('complete');
    expect(reads).toBeGreaterThan(0);
    expect(checkedAfter).toEqual([7]);
    expect(ctx.turns().map(turn => [turn.finishedBefore?.length ?? null, turn.builtPhases.map(phase => phase.position)])).toEqual([[null, []], [4, [5]], [5, [6]], [6, [7]]]);
  });

  it('never hands over in the middle of a phase', async () => {
    const plan = todo(2);
    const checkedAfter = [];
    const ctx = bench({ plan, checks: { everyPhases: 1, verifyRepairs: true }, develop: () => { plan.tick(); return 'CONTINUE'; },
      verify: () => { checkedAfter.push([...plan.done]); return plan.finished() === 2 ? 'COMPLETE' : 'CONTINUE'; } });
    ctx.engine.start(ctx.run.id);
    await ctx.settle();
    expect(checkedAfter).toEqual([[2, 0], [2, 2]]);
    expect(ctx.turns()).toHaveLength(2);
  });

  it('hands over on the last allowed pass too, where the loop would pause at its limit', async () => {
    const plan = todo(1);
    const ctx = bench({ plan, max: 2, develop: () => { plan.tick(); return 'CONTINUE'; }, verify: () => 'COMPLETE' });
    ctx.engine.start(ctx.run.id);
    expect((await ctx.settle()).status).toBe('complete');
    expect(ctx.statuses).not.toContain('limit_paused');
    expect(ctx.turns()).toMatchObject([{ endReason: 'check', builtPhases: [{ position: 1 }] }]);
  });

  it('still pauses at the pass limit inside a phase', async () => {
    const plan = { read: () => ({ ...todo(1).read(), phases: [{ number: 1, position: 1, title: 'Part 1', tasksDone: 1, tasksTotal: 9 }], tasksDone: 1, tasksTotal: 9 }) };
    const ctx = bench({ plan, max: 1, engineExtras: { readRoundLimits: () => ({ max: 40, roundsPerPhase: 3, noProgressRounds: 9 }) }, develop: () => 'CONTINUE' });
    ctx.engine.start(ctx.run.id);
    expect((await ctx.settle()).status).toBe('limit_paused');
    expect(ctx.turns()).toMatchObject([{ endReason: null }]);
  });

  it('runs the steps between Develop and the check', async () => {
    const ctx = onePhaseAPass(2, { checks: { everyPhases: 1, verifyRepairs: true }, steps: [node('Develop', { mode: 'until_complete', max: 8 }), node('Review', { mode: 'once' }), node('Verify', { mode: 'loop_back', toStepIndex: 0, max: 40 })] });
    ctx.engine.start(ctx.run.id);
    await ctx.settle();
    expect(ctx.prompts.map(([name]) => name)).toEqual(['Develop', 'Review', 'Verify', 'Develop', 'Review', 'Verify']);
  });

  it('ends Develop on its own COMPLETE, and checks what was built', async () => {
    const plan = todo(3);
    const ctx = bench({ plan, develop: () => { plan.finish(); return 'COMPLETE'; }, verify: () => (plan.finished() === 3 ? 'COMPLETE' : 'CONTINUE') });
    ctx.engine.start(ctx.run.id);
    await ctx.settle();
    expect(ctx.prompts.map(([name]) => name)).toEqual(['Develop', 'Verify', 'Develop', 'Verify', 'Develop', 'Verify']);
    expect(ctx.turns().every(turn => turn.endReason === 'check')).toBe(true);
  });

  it('goes by COMPLETE alone when there is no phased plan', async () => {
    const ctx = bench({ plan: null, develop: pass => (pass < 4 ? 'CONTINUE' : 'COMPLETE'), verify: () => 'COMPLETE' });
    ctx.engine.start(ctx.run.id);
    await ctx.settle();
    expect(ctx.prompts.map(([name]) => name)).toEqual(['Develop', 'Develop', 'Develop', 'Develop', 'Verify']);
    expect(ctx.turns()).toMatchObject([{ phase: null, builtPhases: [], endReason: 'check' }]);
  });

  it('leaves a run without the settings as it was', async () => {
    const ctx = onePhaseAPass(5, { checks: null });
    const plain = ctx.plan;
    ctx.engine.start(ctx.run.id);
    await ctx.settle(() => plain.finished() === 5);
    expect(ctx.prompts.every(([name]) => name === 'Develop')).toBe(true);
    expect(ctx.turns()).toEqual([]);
  });

  it('leaves a run whose phases are each checked already as it was', async () => {
    const ctx = onePhaseAPass(2, { checks: { everyPhases: 1, verifyRepairs: true }, develop: undefined,
      steps: [node('Develop', { mode: 'once' }), node('Verify', { mode: 'loop_back', toStepIndex: 0, max: 40, roundsPerPhase: 3 })] });
    ctx.plan.finish(2);
    ctx.engine.start(ctx.run.id);
    await ctx.settle();
    expect(ctx.turns()).toEqual([]);
  });

  it('fails loudly when the agent of a turn has no revision', async () => {
    const ctx = onePhaseAPass(2, { steps: [node('Develop', { mode: 'until_complete', max: 8 }, { agent: { id: DEVELOPER, name: 'develop', launchCommand: 'codex', resetCommand: '/clear' } }), node('Verify', { mode: 'loop_back', toStepIndex: 0, max: 40 })] });
    ctx.engine.start(ctx.run.id);
    expect(await ctx.settle()).toMatchObject({ status: 'error', error: expect.stringContaining('agentRevision') });
  });
});

describe('a planned check and what interrupts it', () => {
  it('asks for approval at each handover and keeps the turn when the owner sends it back', async () => {
    const ctx = onePhaseAPass(2, { checks: { everyPhases: 1, verifyRepairs: true },
      develop: pass => { if (pass !== 2) ctx.plan.finish(); return 'CONTINUE'; },
      steps: [node('Develop', { mode: 'until_complete', max: 8 }, { approval: true }), node('Verify', { mode: 'loop_back', toStepIndex: 0, max: 40 })] });
    ctx.engine.start(ctx.run.id);
    expect((await ctx.settle()).status).toBe('awaiting_approval');
    expect(ctx.turns()).toMatchObject([{ endReason: null }]);
    await ctx.engine.sendBack(ctx.run.id, 'Name it better');
    await ctx.settle();
    expect(ctx.turns()).toMatchObject([{ endReason: null }]);
    await ctx.engine.approve(ctx.run.id);
    await ctx.settle();
    expect(ctx.turns()).toMatchObject([{ endReason: 'check', builtPhases: [{ position: 1 }] }, { endReason: null }]);
    await ctx.engine.approve(ctx.run.id);
    await ctx.settle();
    expect(ctx.checkedAfter).toEqual([1, 2]);
  });

  it('goes on with the same turn after Stop and Resume', async () => {
    const plan = todo(2);
    const ctx = bench({ plan, develop: pass => { if (pass === 1) return null; plan.finish(); return 'CONTINUE'; }, verify: () => 'COMPLETE' });
    ctx.engine.start(ctx.run.id);
    await ctx.settle(() => ctx.prompts.length === 1);
    await ctx.engine.stop(ctx.run.id);
    await ctx.settle(() => ctx.runStore.get(ctx.run.id).status === 'stopped');
    expect(ctx.turns()).toMatchObject([{ endReason: null }]);
    await ctx.engine.resume(ctx.run.id);
    await ctx.settle();
    expect(ctx.turns().map(turn => [turn.turn, turn.endReason])).toEqual([[1, 'finished'], [2, 'check']]);
  });

  it('decides after a restart that came between the end of a pass and the handover', async () => {
    const plan = todo(4);
    const holding = { read: () => plan.read() };
    const first = bench({ plan: holding, checks: { everyPhases: 2, verifyRepairs: true }, develop: () => { plan.finish(); return 'CONTINUE'; } });
    first.engine.start(first.run.id);
    await first.settle(() => plan.finished() === 1 && first.prompts.length === 1);
    await first.settle(() => first.prompts.length === 2);
    // The backend goes down while it reads the todo after the second pass.
    holding.read = () => new Promise(() => {});
    await first.settle(() => first.runStore.get(first.run.id).workflowState?.phase === 'checking');
    expect(first.turns()).toHaveLength(2);

    const checkedAfter = [];
    const second = bench({ plan, db: first.db, create: false, develop: () => { plan.finish(); return 'CONTINUE'; },
      verify: () => { checkedAfter.push(plan.finished()); return plan.finished() === 4 ? 'COMPLETE' : 'CONTINUE'; } });
    expect((await second.engine.reconcileOnStartup()).reattached).toEqual([first.run.id]);
    expect((await second.settle()).status).toBe('complete');
    expect(checkedAfter).toEqual([2, 4]);
    expect(second.turns().map(turn => turn.endReason)).toEqual(['finished', 'check', 'finished', 'check']);
  });

  it('starts a turn of its own for another agent', async () => {
    const plan = todo(2);
    const ctx = bench({ plan, develop: pass => { if (pass === 1) return null; plan.finish(); return 'CONTINUE'; }, verify: () => 'COMPLETE' });
    ctx.engine.start(ctx.run.id);
    await ctx.settle(() => ctx.prompts.length === 1);
    await ctx.engine.stop(ctx.run.id);
    await ctx.settle(() => ctx.runStore.get(ctx.run.id).status === 'stopped');
    const { definition } = ctx.runStore.get(ctx.run.id);
    ctx.runStore.update(ctx.run.id, { definition: { ...definition, steps: definition.steps.map((item, index) => (index ? item : { ...item, agent: agent(CHECKER, 'other') })) } });
    await ctx.engine.resume(ctx.run.id);
    await ctx.settle();
    expect(ctx.turns().map(turn => [turn.agentName, turn.reason, turn.phase.position, turn.endReason])).toEqual([
      ['develop', 'start', 1, 'reassigned'], ['other', 'reassigned', 1, 'finished'], ['other', 'next_phase', 2, 'check']]);
  });

  it('ends the open turn when automatic development takes the step over in the middle of it', async () => {
    const ctx = onePhaseAPass(4, { engineExtras: { developmentPolicy: { owns: command => command === 'builders run', select: async () => null, checkRoot: async () => {} } }, checks: { everyPhases: 1, verifyRepairs: true },
      develop: pass => { if (pass === 1) return null; ctx.plan.finish(); return ctx.plan.finished() === 4 ? 'COMPLETE' : 'CONTINUE'; } });
    ctx.engine.start(ctx.run.id);
    await ctx.settle(() => ctx.prompts.length === 1);
    await ctx.engine.stop(ctx.run.id);
    await ctx.settle(() => ctx.runStore.get(ctx.run.id).status === 'stopped');
    const { definition } = ctx.runStore.get(ctx.run.id);
    ctx.runStore.update(ctx.run.id, { definition: { ...definition, steps: definition.steps.map((item, index) => (index ? item : { ...item, agent: agent(DEVELOPER, 'builders', 'builders run') })) } });
    await ctx.engine.resume(ctx.run.id);
    await ctx.settle();
    expect(ctx.checkedAfter).toEqual([4]);
    expect(ctx.turns().map(turn => [turn.agentName, turn.endReason])).toEqual([['develop', 'reassigned']]);
  });

  it('plans no check when automatic development takes Develop over', async () => {
    const ctx = onePhaseAPass(4, { engineExtras: { developmentPolicy: { owns: command => command === 'builders run', select: async () => null, checkRoot: async () => {} } },
      checks: { everyPhases: 1, verifyRepairs: true },
      develop: () => { ctx.plan.finish(); return ctx.plan.finished() === 4 ? 'COMPLETE' : 'CONTINUE'; },
      steps: [node('Develop', { mode: 'until_complete', max: 8 }, { agent: agent(DEVELOPER, 'builders', 'builders run') }), node('Verify', { mode: 'loop_back', toStepIndex: 0, max: 40 })] });
    ctx.engine.start(ctx.run.id);
    await ctx.settle();
    expect(ctx.checkedAfter).toEqual([4]);
    expect(ctx.turns()).toEqual([]);
  });
});

describe('what the agents are told around a planned check', () => {
  const withNotes = (verifyNote) => {
    let fingerprint = 0;
    return { notesDir: '.codedeck/runs/abcdef12', engineExtras: { prepareNotes: vi.fn(), fingerprintSources: async () => String(fingerprint += 1).padStart(64, '0'),
      readNote: async ({ stepIndex }) => ({ status: 'present', content: stepIndex === 1 ? verifyNote() : '# Built' }) } };
  };

  it('names no single phase in the prompt that several passes get', async () => {
    const ctx = onePhaseAPass(5, { checks: { everyPhases: 2, verifyRepairs: true }, ...withNotes(() => '# Passed\nThere are no repair findings.') });
    ctx.engine.start(ctx.run.id);
    await ctx.settle();
    const sent = ctx.prompts.filter(([name]) => name === 'Develop').map(([, text]) => text);
    expect(ctx.checkedAfter).toEqual([2, 4, 5]);
    expect(sent[2]).toContain('This round passed. Build the first unfinished phase');
    expect(sent.join('\n')).not.toMatch(/Build Phase \d/);
  });

  it('asks for a missing proof while it can be corrected, and does not fail the run', async () => {
    let ctx;
    const note = () => { const attempt = ctx.prompts.filter(([name]) => name === 'Verify').length; return [`REPAIR ${attempt} late-write | src/draft.js | Task 1.1, a late write wins`, `PREMISE ${attempt} late-write draft-order`,
      `IMPACT ${attempt} late-write product`, `CASES ${attempt} late-write | The newest write wins | late write ${attempt}=fail; second window ${attempt}=fail; single write=pass`,
      `REPAIR_CAUSE ${attempt} late-write implementation | The draft saves without comparing versions`,
      `PROBES ${attempt} late-write | state | save twice | reverse the order`].join('\n'); };
    ctx = onePhaseAPass(6, { checks: { everyPhases: 1, verifyRepairs: true }, verify: () => 'CONTINUE', ...withNotes(note) });
    ctx.engine.start(ctx.run.id);
    await ctx.settle(() => ctx.prompts.filter(([name]) => name === 'Develop').length === 2);
    await vi.advanceTimersByTimeAsync(3000);
    expect(ctx.runStore.get(ctx.run.id)).toMatchObject({ status: 'running', currentStepIndex: 0, error: null });
    expect(ctx.audit().at(-1)).toMatchObject({ kind: 'evidence_correction', detail: expect.stringContaining('proof') });
  });
});
