import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import Database from 'better-sqlite3';
import path from 'node:path';
import { createHash } from 'node:crypto';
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
const benches = [];
afterEach(async () => {
  // A run still at work would go on with a closed database: opening its handoff reads a real file, which no fake clock waits for.
  for (const { engine, runStore, run } of benches.splice(0)) if (['pending', 'running'].includes(runStore.get(run.id)?.status)) await engine.stop(run.id);
  await vi.advanceTimersByTimeAsync(5000); vi.useRealTimers(); for (const db of databases.splice(0)) db.close();
});

/** What the handoff files of a run need of a file system, in memory: one for each database, so a restarted backend finds them again. */
const disks = new WeakMap();
function diskOf(db) {
  if (disks.has(db)) return disks.get(db);
  const files = new Map();
  const missing = file => Object.assign(new Error(`ENOENT: ${file}`), { code: 'ENOENT' });
  const stat = file => {
    if (files.has(file)) return { isFile: () => true, isDirectory: () => false, nlink: 1, size: Buffer.byteLength(files.get(file)), ino: 1, mtimeMs: 1, ctimeMs: 1 };
    if (/^\/srv\/run(?:\/\.codedeck(?:\/runs(?:\/[0-9a-f]{8})?)?)?$/.test(file)) return { isFile: () => false, isDirectory: () => true, nlink: 1, size: 0 };
    throw missing(file);
  };
  const read = file => { if (!files.has(file)) throw missing(file); return files.get(file); };
  const fs = { realpath: async file => file, lstat: async file => stat(file), stat: async file => stat(file), readFile: async file => read(file),
    open: async file => { read(file); return { stat: async () => stat(file), readFile: async () => read(file), close: async () => {} }; },
    writeFile: async (file, text) => { files.set(file, text); }, rename: async (from, to) => { files.set(to, read(from)); files.delete(from); }, rm: async file => { files.delete(file); } };
  disks.set(db, { files, fs });
  return disks.get(db);
}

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

function bench({ plan, checks = { everyPhases: 3, verifyRepairs: true }, develop, verify, steps, db = new Database(':memory:'), engineExtras = {}, create = true, onState = null, max = 8, notesDir = null, correct = null, host = 'local' }) {
  if (!databases.includes(db)) databases.push(db);
  const runStore = createRunStore(db, { interruptOnStart: false });
  const prompts = [];   // [step, text] of each prompt sent
  const workflows = [];
  let sessions = db.prepare('SELECT count(*) AS n FROM pipeline_runs').get().n * 10;
  const act = { Develop: develop, Verify: verify };
  const createWorkflow = vi.fn(({ notify: tell }) => {
    const notify = state => { onState?.(state); tell(state); };
    const workflow = createTerminalWorkflow({ notify, resetTimeoutMs: 15000, handoffIdleMs: 24000, write(data) {
      if (data.includes('/clear')) setTimeout(() => workflow.output('new conversation\r\n> '), 200);
      // A correction asks for the signal again, without the step's own prompt.
      if (correct && /CHECK \d+ (?:PASSED|REPAIRS)|The note says (?:PASSED|REPAIRS)|plan cannot be read|Read the complete handoff instructions in/.test(data) && !/do (?:Develop|Verify)/.test(data)) {
        const reference = /Read the complete handoff instructions in (\S+)/.exec(data)?.[1];
        const signal = correct(reference ? diskOf(db).files.get(path.join('/srv/run', reference)) : data, data);
        setTimeout(() => workflow.output(`[[CDW:${workflow.signalIdentifier()}:${signal}]]`), 500);
        return;
      }
      if (!data.includes('Iteration identifier')) return;
      const pinned = /^Read (\S+handoff-brief-\S+\.txt) in full/m.exec(data)?.[1];
      const combined = pinned ? `${diskOf(db).files.get(path.join('/srv/run', pinned)) ?? ''}\n${data}` : data;
      const name = /do (\w+)/.exec(combined)[1];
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
    setTimeout, now: () => new Date().toISOString(), readinessPollMs: 1000, dialogPollMs: 600000, launchEnterDelayMs: 100, resolveHostTools: () => ({ fs: diskOf(db).fs }), ...engineExtras,
  });
  const definition = { workflowId: WORKFLOW_ID, workflowName: 'Paced', workflowRevision: 1, agentsDecide: false, progressFile: null, notesDir,
    ...(checks && { checks }), steps: steps ?? [node('Develop', { mode: 'until_complete', max }), node('Verify', { mode: 'loop_back', toStepIndex: 0, max: 40 })] };
  const run = create ? runStore.create({ requestId: 'req-1', host, workflowId: WORKFLOW_ID, project: 'Demo', input: 'ship it', status: 'pending', stopReason: null,
    currentStepIndex: 0, error: null, definition, steps: definition.steps.map(step), homePath: '/srv/home', worktreePath: '/srv/run', worktreeBranch: 'workflow/run',
    baseCommit: 'a'.repeat(40), worktreeState: 'present', worktreeDetail: null, inputRequest: null, taskId: null, finishedAt: null }) : runStore.list()[0];
  const statuses = new Set();
  const settle = async (until = () => ['complete', 'error', 'stopped', 'limit_paused', 'awaiting_approval', 'needs_input'].includes(runStore.get(run.id).status), limit = 1200) => {
    for (let i = 0; i < limit && !until(); i += 1) { await vi.advanceTimersByTimeAsync(500); statuses.add(runStore.get(run.id).status); }
    expect(until(), `run is ${JSON.stringify({ status: runStore.get(run.id).status, error: runStore.get(run.id).error })}`).toBe(true);
    return runStore.get(run.id);
  };
  const audit = () => runStore.auditPage(run.id, { page: 0, size: 100, direction: 'asc', stepIndex: null }).data;
  benches.push({ engine, runStore, run });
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
    const ctx = onePhaseAPass(5, { checks: { everyPhases: 2, verifyRepairs: true },
      ...withNotes(() => `# Passed\nThere are no repair findings.\nCHECK ${ctx.prompts.filter(([name]) => name === 'Verify').length} PASSED`) });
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
      `PROBES ${attempt} late-write | state | save twice | reverse the order`, `CHECK ${attempt} REPAIRS`].join('\n'); };
    ctx = onePhaseAPass(6, { checks: { everyPhases: 1, verifyRepairs: true }, verify: () => 'CONTINUE', ...withNotes(note) });
    ctx.engine.start(ctx.run.id);
    await ctx.settle(() => ctx.prompts.filter(([name]) => name === 'Develop').length === 2);
    await vi.advanceTimersByTimeAsync(3000);
    expect(ctx.runStore.get(ctx.run.id)).toMatchObject({ status: 'running', currentStepIndex: 0, error: null });
    expect(ctx.audit().at(-1)).toMatchObject({ kind: 'evidence_correction', detail: expect.stringContaining('proof') });
  });
});

describe('what a planned check found', () => {
  const NOTES = '.codedeck/runs/abcdef12';
  const id = n => ({ position: n, number: n, title: `Part ${n}` });
  const by = (n, turn) => ({ ...id(n), turn });
  const verifies = ctx => ctx.prompts.filter(([name]) => name === 'Verify').length;
  /** A run whose checker writes `note(attempt)`; `verify(attempt)` may change the plan and gives the signal. */
  function checked(count, { note, verify, develop, readCount = false, readRoundLimits, plan = todo(count), ...overrides }) {
    const ctx = bench({ plan, notesDir: NOTES, develop: develop ? pass => develop(pass, plan) : () => { plan.finish(); return 'CONTINUE'; }, verify: attempt => verify(attempt, plan),
      engineExtras: { prepareNotes: vi.fn(), readNote: async ({ stepIndex }) => ({ status: 'present', content: stepIndex === 1 ? note(verifies(ctx)) : '# Built' }),
        ...(readRoundLimits && { readRoundLimits }),
        ...(readCount && { readProgressCount: async () => { const { tasksDone, tasksTotal, phase } = plan.read(); return { tasksDone, tasksTotal, phase: phase && { position: phase.position, number: phase.number, title: phase.title } }; } }) }, ...overrides });
    return Object.assign(ctx, { plan, rows: () => ctx.runStore.turns.listChecks(ctx.run.id), step: () => ctx.runStore.get(ctx.run.id).steps[1] });
  }
  const passing = { note: attempt => `CHECK ${attempt} PASSED`, verify: (_, plan) => (plan.read().phase ? 'CONTINUE' : 'COMPLETE') };

  it('records what each check covered, and goes on building after a passed one', async () => {
    const ctx = checked(4, { ...passing, checks: { everyPhases: 2, verifyRepairs: true } });
    ctx.engine.start(ctx.run.id);
    expect((await ctx.settle()).status).toBe('complete');
    expect(ctx.rows()).toMatchObject([
      { stepIndex: 1, attempt: 1, kind: 'planned', result: 'passed', covered: [by(1, 1), by(2, 2)], reopened: [] },
      { stepIndex: 1, attempt: 2, kind: 'final', result: 'passed', covered: [by(1, 1), by(2, 2), by(3, 3), by(4, 4)], reopened: [] }]);
    expect(ctx.step()).toMatchObject({ roundsCompleted: 1, checksPassed: 1 });
    expect(Object.hasOwn(ctx.step(), 'check')).toBe(false);
    expect(ctx.audit().filter(event => event.kind.startsWith('check_')).map(event => [event.kind, event.attempt, event.detail])).toEqual([
      ['check_passed', 1, 'planned: 2 covered, 0 reopened'], ['check_passed', 2, 'final: 4 covered, 0 reopened']]);
  });

  it('takes COMPLETE with PASSED while phases are open as a passed check', async () => {
    const ctx = checked(3, { ...passing, verify: () => 'COMPLETE', checks: { everyPhases: 1, verifyRepairs: true } });
    ctx.engine.start(ctx.run.id);
    expect((await ctx.settle()).status).toBe('complete');
    expect(ctx.plan.finished()).toBe(3);
    expect(ctx.rows().map(row => [row.kind, row.result])).toEqual([['planned', 'passed'], ['planned', 'passed'], ['final', 'passed']]);
  });

  it('uses no round of the overall ceiling for twenty passed checks', async () => {
    const ctx = checked(21, { ...passing, checks: { everyPhases: 1, verifyRepairs: true }, max: 30,
      steps: [node('Develop', { mode: 'until_complete', max: 30 }), node('Verify', { mode: 'loop_back', toStepIndex: 0, max: 2 })] });
    ctx.engine.start(ctx.run.id);
    expect((await ctx.settle(undefined, 6000)).status).toBe('complete');
    expect(ctx.step()).toMatchObject({ roundsCompleted: 20, checksPassed: 20 });
    expect(ctx.statuses).not.toContain('limit_paused');
  });

  it('uses a round for each failed check, and pauses at the ceiling with the check recorded', async () => {
    const ctx = checked(3, { checks: { everyPhases: 1, verifyRepairs: true }, note: attempt => `CHECK ${attempt} REPAIRS`,
      verify: (_, plan) => { plan.done[plan.finished() - 1] = 1; return 'CONTINUE'; },
      steps: [node('Develop', { mode: 'until_complete', max: 8 }), node('Verify', { mode: 'loop_back', toStepIndex: 0, max: 2 })] });
    ctx.engine.start(ctx.run.id);
    // Each check reopens the last finished phase. Develop repairs the first one and builds on before the next check.
    expect((await ctx.settle()).status).toBe('limit_paused');
    expect(ctx.step()).toMatchObject({ roundsCompleted: 1, limit: 'overall' });
    expect(Object.hasOwn(ctx.step(), 'checksPassed')).toBe(false);
    expect(ctx.rows()).toMatchObject([
      { attempt: 1, result: 'repairs', covered: [by(1, 1)], reopened: [{ ...by(1, 1), tasks: 1 }] },
      { attempt: 2, result: 'repairs', covered: [by(1, 2), by(2, 3)], reopened: [{ ...by(2, 3), tasks: 1 }] }]);
  });

  it('counts a passed check that covered no phase as a round', async () => {
    const ctx = checked(2, { ...passing, develop: () => 'COMPLETE', checks: { everyPhases: 1, verifyRepairs: true },
      steps: [node('Develop', { mode: 'until_complete', max: 8 }), node('Verify', { mode: 'loop_back', toStepIndex: 0, max: 2 })] });
    ctx.engine.start(ctx.run.id);
    expect((await ctx.settle()).status).toBe('limit_paused');
    expect(ctx.step()).toMatchObject({ roundsCompleted: 1 });
    expect(Object.hasOwn(ctx.step(), 'checksPassed')).toBe(false);
    expect(ctx.rows().map(row => [row.result, row.covered])).toEqual([['passed', []], ['passed', []]]);
  });

  it('gives the phase its rounds again after a passed check', async () => {
    const ctx = checked(3, { ...passing, checks: { everyPhases: 1, verifyRepairs: true },
      steps: [node('Develop', { mode: 'until_complete', max: 8 }), node('Verify', { mode: 'loop_back', toStepIndex: 0, max: 40, roundsPerPhase: 1 })],
      readCount: true });
    ctx.engine.start(ctx.run.id);
    await ctx.settle(() => ctx.rows().length === 1);
    expect(ctx.step().phaseBudget).toEqual({ position: 2, number: 2, title: 'Part 2', startRound: 1, granted: 0 });
    expect((await ctx.settle()).status).toBe('complete');
  });

  it('leaves passed checks out when Continue takes a new overall limit', async () => {
    let good = false;
    const ctx = checked(6, { note: attempt => `CHECK ${attempt} PASSED`, verify: (_, plan) => (good && !plan.read().phase ? 'COMPLETE' : 'CONTINUE'), checks: { everyPhases: 1, verifyRepairs: true },
      develop: (_, plan) => { if (!plan.read().phase) return 'COMPLETE'; plan.finish(); return 'CONTINUE'; }, readCount: true,
      steps: [node('Develop', { mode: 'until_complete', max: 12 }), node('Verify', { mode: 'loop_back', toStepIndex: 0, max: 40, roundsPerPhase: 1 })],
      readRoundLimits: () => ({ max: 6, roundsPerPhase: 2, noProgressRounds: 3 }) });
    ctx.engine.start(ctx.run.id);
    expect((await ctx.settle()).status).toBe('limit_paused');
    expect(ctx.step()).toMatchObject({ limit: 'phase', checksPassed: 5, phaseBudget: { position: 0 } });
    expect(ctx.step().roundsCompleted).toBeGreaterThanOrEqual(5);
    good = true;
    await ctx.engine.continue(ctx.run.id);
    expect((await ctx.settle()).status).toBe('complete');
  });

  it.each([
    ['is missing', () => 'All good'], ['is doubled', n => `CHECK ${n} PASSED\nCHECK ${n} PASSED`], ['names another attempt', n => `CHECK ${n + 1} PASSED`],
    ['says PASSED over an open repair', n => `CHECK ${n} PASSED\nREPAIR ${n} total | src/a.js:1 | wrong total\nIMPACT ${n} total product\nREPAIR_CAUSE ${n} total unresolved | no log`],
    ['says REPAIRS and names none', n => `CHECK ${n} REPAIRS`],
  ])('asks for a correction when the line %s', async (_, wrong) => {
    let corrected = 0;
    const ctx = checked(2, { checks: { everyPhases: 1, verifyRepairs: true }, verify: passing.verify, note: n => (n === 1 && corrected === 0 ? wrong(n) : `CHECK ${n} PASSED`),
      correct: () => { corrected += 1; return 'CONTINUE'; } });
    ctx.engine.start(ctx.run.id);
    expect((await ctx.settle()).status).toBe('complete');
    expect(corrected).toBe(1);
    expect(ctx.audit().filter(event => event.kind === 'evidence_correction')).toHaveLength(1);
    expect(ctx.rows().map(row => row.result)).toEqual(['passed', 'passed']);
  });

  const gap = 'REPAIR 1 gap | src/demo.js | incorrect result';
  it.each([
    ['covered title renamed', phases => { phases[0].title = 'Renamed'; }, '', 1, []],
    ['covered phase omitted', phases => { phases.splice(0, 1); }, '', 1, []],
    ['covered number changed', phases => { phases[0].number = 11; }, '', 1, []],
    ['unchanged without repair corrected', () => {}, '', 1, []],
    ['named repair accepted', () => {}, gap, 0, []],
    ['matching task reopened', phases => { phases[0].tasksDone = 1; }, '', 0, [1]],
  ])('takes REPAIRS only for a named repair or an unticked task: %s', async (_, change, repair, corrections, reopened) => {
    const plan = todo(4);
    const { read } = plan;
    let checking = false;
    let corrected = 0;
    let before;
    plan.read = () => { const progress = read(); if (checking) change(progress.phases); return progress; };
    const ctx = checked(4, { plan, checks: { everyPhases: 2, verifyRepairs: false }, note: () => `CHECK 1 REPAIRS\n${corrected ? gap : repair}`,
      verify: () => { checking = true; return 'CONTINUE'; },
      correct: () => { corrected += 1; before = { rows: ctx.rows().length, rounds: ctx.step().roundsCompleted }; return 'CONTINUE'; } });
    ctx.engine.start(ctx.run.id);
    await ctx.settle(() => ctx.rows().length > 0);
    expect(corrected).toBe(corrections);
    if (corrections) expect(before).toEqual({ rows: 0, rounds: 0 });
    expect(ctx.rows()[0]).toMatchObject({ result: 'repairs', reopened: reopened.map(position => ({ position, tasks: 1 })) });
  });

  // Phase 1 was finished before the run, or an earlier check settled it: this check covers phase 2 alone.
  it.each([
    ['only pre-run phase 1 reopened', false, [1], '', 1],
    ['only settled phase 1 reopened', true, [1], '', 1],
    ['no reopening', false, [], '', 1],
    ['named repair with phase 1 reopened', false, [1], gap, 0],
    ['covered phase 2 reopened', false, [2], '', 0],
    ['phases 1 and 2 reopened', true, [1, 2], '', 0],
  ].flatMap(row => ['CONTINUE', 'COMPLETE'].map(signal => [row[0], signal, ...row.slice(1)])))('takes an unticked task for a repair only in a phase the check covers: %s on %s', async (_, signal, settled, opened, repair, corrections) => {
    const plan = todo(4);
    if (!settled) plan.finish();
    const attempt = settled ? 2 : 1;
    const asked = [];
    const ctx = checked(4, { plan, checks: { everyPhases: 1, verifyRepairs: false },
      note: n => (n < attempt ? 'CHECK 1 PASSED' : `CHECK ${n} REPAIRS\n${(asked.length ? gap : repair).replace('REPAIR 1', `REPAIR ${n}`)}`),
      verify: n => { if (n === attempt) for (const position of opened) plan.done[position - 1] = 1; return n === attempt ? signal : 'CONTINUE'; },
      correct: () => { asked.push([ctx.rows().length, ctx.step().roundsCompleted]); return signal; } });
    ctx.engine.start(ctx.run.id);
    await ctx.settle(() => ctx.rows().length === attempt);
    expect(asked).toEqual(Array(corrections).fill([attempt - 1, attempt - 1]));
    expect(ctx.rows().at(-1)).toMatchObject({ covered: [{ position: 2 }], result: 'repairs', reopened: opened.map(position => ({ position, tasks: 1 })) });
  });

  /**
   * A check over two phases whose plan changes at the `at`-th reading after its PASSED was accepted, before its row
   * is stored. `answer` is the result the checker states once it is asked to correct its note.
   */
  async function settling({ signal = 'CONTINUE', at = 1, change = () => {}, lost = false, answer = 'PASSED', onStart = null, ...overrides }) {
    const plan = todo(4);
    let accepted = false;
    let checking = false;
    let reads = 0;
    let gone = false;
    const asked = [];
    const ctx = checked(4, { plan, checks: { everyPhases: 2, verifyRepairs: false }, note: () => `CHECK 1 ${asked.length ? answer : 'PASSED'}`,
      develop: () => { checking = false; plan.finish(); return 'CONTINUE'; }, verify: () => { checking = true; return signal; },
      onState: state => { accepted = checking && ['stopped', 'complete'].includes(state.status); },
      correct: () => { gone = false; asked.push({ rows: ctx.rows().length, rounds: ctx.step().roundsCompleted, credit: ctx.step().checksPassed ?? 0, step: ctx.runStore.get(ctx.run.id).currentStepIndex, attempt: ctx.step().attempt }); return signal; },
      engineExtras: { prepareNotes: vi.fn(), readNote: async ({ stepIndex }) => ({ status: 'present', content: stepIndex === 1 ? `CHECK 1 ${asked.length ? answer : 'PASSED'}` : '# Built' }),
        readProgress: async () => { if (accepted && ctx.rows().length === 0 && (reads += 1) === at) { change(plan.done); gone = lost; } return gone ? null : plan.read(); } }, ...overrides });
    onStart?.(ctx);
    ctx.engine.start(ctx.run.id);
    await ctx.settle(() => ctx.rows().length > 0 || ['error', 'stopped'].includes(ctx.runStore.get(ctx.run.id).status));
    return Object.assign(ctx, { asked });
  }
  const untouched = { rows: 0, rounds: 0, credit: 0, step: 1, attempt: 1 };

  it.each([
    ['CONTINUE first covered task reopened at settlement', 'CONTINUE', 1],
    ['second covered task reopened', 'CONTINUE', 2],
    ['COMPLETE covered task reopened', 'COMPLETE', 1],
    ['first covered task reopened at the last reading', 'CONTINUE', 1, 2],
    ['second covered task reopened at the last reading', 'COMPLETE', 2, 2],
  ])('asks for a correction, and stores nothing, when the plan no longer holds an accepted result: %s', async (_, signal, phase, at = 1) => {
    const ctx = await settling({ signal, at, change: done => { done[phase - 1] = 1; }, answer: 'REPAIRS' });
    expect(ctx.asked).toEqual([untouched]);
    expect(ctx.rows()).toMatchObject([{ attempt: 1, result: 'repairs', reopened: [{ position: phase, tasks: 1 }] }]);
    expect(Object.hasOwn(ctx.step(), 'checksPassed')).toBe(false);
    // The note that counts is the corrected one.
    expect(ctx.runStore.get(ctx.run.id).error).toBeNull();
    expect(createNoteStore(ctx.db).lastContent(ctx.run.id, 1)).toBe('CHECK 1 REPAIRS');
  });

  it('asks for a correction when the plan becomes unreadable, and credits the check once it can be read', async () => {
    const ctx = await settling({ lost: true });
    expect(ctx.asked).toEqual([untouched]);
    expect(ctx.rows()).toMatchObject([{ attempt: 1, result: 'passed', reopened: [] }]);
    expect(ctx.step()).toMatchObject({ checksPassed: 1 });
  });

  it.each([['CONTINUE', 1], ['CONTINUE', 2], ['COMPLETE', 1], ['COMPLETE', 2]])('stores a passed check as its last reading found the plan: %s, a change at reading %i', async (signal, at) => {
    for (const change of [() => {}, done => { done[3] = 1; }]) {
      const ctx = await settling({ signal, at, change });
      expect(ctx.asked).toEqual([]);
      expect(ctx.rows()).toMatchObject([{ result: 'passed', reopened: [] }]);
      expect(ctx.step()).toMatchObject({ checksPassed: 1 });
    }
  });

  it('takes the phase of the next rounds from the same reading, also where the check uses up its limit', async () => {
    const stale = { tasksDone: 0, tasksTotal: 8, phase: { position: 1, number: 1, title: 'Part 1' } };
    const phased = [node('Develop', { mode: 'until_complete', max: 8 }), node('Verify', { mode: 'loop_back', toStepIndex: 0, max: 40, roundsPerPhase: 1 })];
    const ctx = checked(4, { ...passing, checks: { everyPhases: 2, verifyRepairs: false }, steps: phased, engineExtras: { prepareNotes: vi.fn(), readNote: async ({ stepIndex }) => ({ status: 'present', content: stepIndex === 1 ? 'CHECK 1 PASSED' : '# Built' }), readProgressCount: async () => stale } });
    ctx.engine.start(ctx.run.id);
    await ctx.settle(() => ctx.rows().length > 0);
    expect(ctx.step().phaseBudget).toMatchObject({ position: 3, number: 3, title: 'Part 3' });
  });

  it('asks for no correction once the owner stopped the run', async () => {
    let ctx;
    const stopped = settling({ change: done => { done[0] = 1; ctx.engine.stop(ctx.run.id); }, onStart: made => { ctx = made; } });
    const done = await stopped;
    expect(done.asked).toEqual([]);
    expect(done.runStore.get(done.run.id)).toMatchObject({ status: 'stopped', error: null });
    expect(done.rows()).toEqual([]);
  });

  /**
   * One check over phases 1 and 2, or over phase `covers` of a plan whose others were built before the run. `during`
   * runs once, while the sources are read after the signal was accepted. `note(asked)` is what the checker wrote.
   */
  async function waiting({ signal = 'CONTINUE', note = asked => `CHECK 1 ${asked ? 'REPAIRS' : 'PASSED'}`, during = () => {}, onPlanRead = null, max = 40, loop = {}, develop, before = 0 }) {
    const plan = todo(4);
    plan.finish(before);
    const asked = [];
    let accepted = false;
    let checking = false;
    let waits = 0;
    let reads = 0;
    const ctx = checked(4, { plan, checks: { everyPhases: 2, verifyRepairs: false },
      develop: develop ?? (() => { checking = false; plan.finish(); return 'CONTINUE'; }), verify: () => { checking = true; return signal; },
      onState: state => { accepted = checking && ['stopped', 'complete'].includes(state.status); },
      correct: () => { asked.push({ rows: ctx.rows().length, rounds: ctx.step().roundsCompleted, credit: ctx.step().checksPassed ?? 0, step: ctx.runStore.get(ctx.run.id).currentStepIndex, attempt: ctx.step().attempt }); return signal; },
      steps: [node('Develop', { mode: 'until_complete', max: 8 }), node('Verify', { mode: 'loop_back', toStepIndex: 0, max, ...loop })],
      engineExtras: { prepareNotes: vi.fn(),
        readNote: async ({ stepIndex }) => { const content = stepIndex === 1 ? note(asked.length) : '# Built'; return content === null ? { status: 'missing' } : { status: 'present', content }; },
        readProgress: async () => { if (accepted && ctx.rows().length === 0) onPlanRead?.(reads += 1, plan.done); return plan.read(); },
        fingerprintSources: async () => { if (accepted && (waits += 1) === 1) await during(plan.done, ctx); return 'a'.repeat(64); } } });
    ctx.engine.start(ctx.run.id);
    await ctx.settle(() => ctx.rows().length > 0 || ['error', 'stopped'].includes(ctx.runStore.get(ctx.run.id).status));
    expect(waits).toBeGreaterThan(0);
    return Object.assign(ctx, { asked });
  }

  /** A named repair with every line its note needs where the sources are read. */
  const finding = (id, file) => [`REPAIR 1 ${id} | ${file} | wrong result of ${id}`, `PREMISE 1 ${id} ${id}-order`, `IMPACT 1 ${id} product`,
    `CASES 1 ${id} | The newest ${id} wins | late ${id}=fail; second ${id}=fail; single ${id}=pass`, `REPAIR_CAUSE 1 ${id} implementation | It saves ${id} without comparing versions`,
    `PROBES 1 ${id} | state | save ${id} twice | reverse the order`].join('\n');
  const repairsNote = `CHECK 1 REPAIRS\n${finding('gap', 'src/demo.js')}`;

  it.each(['CONTINUE', 'COMPLETE'].flatMap(signal => [[signal, 'first', 1], [signal, 'second', 2]]))('stores nothing of a %s whose %s covered phase is reopened while the sources are read', async (signal, _, phase) => {
    const ctx = await waiting({ signal, during: done => { done[phase - 1] = 1; } });
    expect(ctx.asked).toEqual([untouched]);
    expect(ctx.rows()).toMatchObject([{ attempt: 1, result: 'repairs', reopened: [{ position: phase, tasks: 1 }] }]);
    expect(ctx.step()).toMatchObject({ roundsCompleted: 1 });
    expect(Object.hasOwn(ctx.step(), 'checksPassed')).toBe(false);
  });

  it.each(['CONTINUE', 'COMPLETE'])('credits a %s once when nothing it stands on changes while the sources are read', async signal => {
    for (const during of [() => {}, done => { done[3] = 1; }]) {
      const ctx = await waiting({ signal, during });
      expect(ctx.asked).toEqual([]);
      expect(ctx.rows()).toMatchObject([{ attempt: 1, result: 'passed', reopened: [] }]);
      expect(ctx.step()).toMatchObject({ roundsCompleted: 1, checksPassed: 1 });
    }
  });

  it('takes what a repair reopened from the last reading, where the check uses up its limit too', async () => {
    for (const max of [1, 40]) {
      const ctx = await waiting({ max, note: () => repairsNote, during: done => { done[1] = 1; } });
      expect(ctx.asked).toEqual([]);
      expect(ctx.rows()).toMatchObject([{ result: 'repairs', reopened: [{ position: 2, tasks: 1 }] }]);
      if (max === 1) expect(ctx.runStore.get(ctx.run.id).status).toBe('limit_paused');
    }
  });

  it('asks for a correction at the limit as well, before the run pauses', async () => {
    // It covers no phase, so a passed check counts as a round here. The phase before the run is reopened meanwhile.
    const ctx = await waiting({ max: 1, before: 1, develop: () => 'COMPLETE', note: asked => (asked ? repairsNote : 'CHECK 1 PASSED'), during: done => { done[0] = 1; } });
    expect(ctx.asked).toEqual([untouched]);
    expect(ctx.rows()).toMatchObject([{ covered: [], result: 'repairs', reopened: [{ position: 1, tasks: 1 }] }]);
    expect(ctx.runStore.get(ctx.run.id).status).toBe('limit_paused');
  });

  it('asks again when the note is another one, or gone, after the sources were read, and keeps the one it accepts then', async () => {
    let text = 'CHECK 1 PASSED';
    const changed = await waiting({ note: () => text, during: () => { text = repairsNote; } });
    expect(changed.asked).toEqual([untouched]);
    expect(changed.rows()).toMatchObject([{ result: 'repairs' }]);
    expect(createNoteStore(changed.db).lastContent(changed.run.id, 1)).toBe(text);

    let there = true;
    const gone = await waiting({ note: asked => (there || asked ? 'CHECK 1 PASSED' : null), during: () => { there = false; } });
    expect(gone.asked).toEqual([untouched]);
    expect(gone.rows()).toMatchObject([{ result: 'passed' }]);
  });

  it('does not take a plan that changes again at each reading', async () => {
    const ctx = await waiting({ note: () => 'CHECK 1 PASSED', onPlanRead: (read, done) => { if (read <= 6) done[3] = read % 2; } });
    expect(ctx.asked).toEqual([untouched]);
    expect(ctx.rows()).toMatchObject([{ result: 'passed' }]);
  });

  it('keeps nothing of a refused result, so the corrected note may name other repairs', async () => {
    const more = `${repairsNote}\n${finding('other', 'src/other.js')}`;
    let lost = false;
    const ctx = await waiting({ note: asked => (asked ? more : lost ? `${repairsNote}\nCHECK 1 PASSED` : repairsNote), during: () => { lost = true; } });
    expect(ctx.runStore.get(ctx.run.id).error).toBeNull();
    expect(ctx.asked).toEqual([untouched]);
    expect(createNoteStore(ctx.db).verificationObligations(ctx.run.id).map(row => row.checkId).sort()).toEqual(['gap', 'other']);
  });

  it('settles the check after a backend restart that came while the sources were read', async () => {
    const plan = todo(4);
    let accepted = false;
    let down = false;
    const shared = { plan, checks: { everyPhases: 2, verifyRepairs: false }, note: () => 'CHECK 1 PASSED', verify: () => 'CONTINUE', develop: () => { accepted = false; plan.finish(); return 'CONTINUE'; } };
    const extras = fingerprintSources => ({ prepareNotes: vi.fn(), fingerprintSources, readNote: async ({ stepIndex }) => ({ status: 'present', content: stepIndex === 1 ? 'CHECK 1 PASSED' : '# Built' }) });
    const first = checked(4, { ...shared, onState: state => { accepted = plan.finished() === 2 && ['stopped', 'complete'].includes(state.status); },
      engineExtras: extras(async () => (accepted ? (down = true, new Promise(() => {})) : 'a'.repeat(64))) });
    first.engine.start(first.run.id);
    await first.settle(() => down);
    expect(first.rows()).toEqual([]);

    const second = checked(4, { ...shared, db: first.db, create: false, engineExtras: extras(async () => 'a'.repeat(64)) });
    expect((await second.engine.reconcileOnStartup()).reattached).toEqual([first.run.id]);
    second.workflows[0].output(`[[CDW:${second.workflows[0].signalIdentifier()}:CONTINUE]]`);
    await second.settle(() => second.rows().length > 0 || second.runStore.get(second.run.id).status === 'error');
    expect(second.runStore.get(second.run.id).error).toBeNull();
    expect(second.rows()).toMatchObject([{ result: 'passed' }]);
    expect(second.step()).toMatchObject({ roundsCompleted: 1, checksPassed: 1 });
  });

  it('stores and asks nothing when the owner stops the run while the sources are read', async () => {
    const ctx = await waiting({ during: (_, made) => { made.engine.stop(made.run.id); } });
    expect(ctx.asked).toEqual([]);
    expect(ctx.rows()).toEqual([]);
    expect(ctx.runStore.get(ctx.run.id)).toMatchObject({ status: 'stopped', error: null });
  });

  async function finalReadSwap({ signal, start, end, max = 40, onFinalRead = null }) {
    let text = start;
    let swapped = false;
    let ctx;
    const noted = [];
    ctx = await waiting({
      signal,
      max,
      note: asked => {
        if (asked && text === null) text = start;
        return text;
      },
      onPlanRead: (read, done) => {
        if (read === 2 && !swapped) {
          swapped = true;
          text = end;
          onFinalRead?.(done, ctx);
        }
      },
      // Capture whether any note was stored at the moment correction was requested.
      ...(onFinalRead ? {} : {}),
    });
    expect(swapped).toBe(true);
    return { ctx, noted };
  }

  it.each([
    ['CONTINUE pass withdrawn during final plan read', 'CONTINUE', 'CHECK 1 PASSED', null, 'passed', 1, 'CHECK 1 PASSED'],
    ['COMPLETE pass replaced by repairs', 'COMPLETE', 'CHECK 1 PASSED', repairsNote, 'repairs', 0, repairsNote],
    ['CONTINUE repairs replaced by pass', 'CONTINUE', repairsNote, 'CHECK 1 PASSED', 'passed', 1, 'CHECK 1 PASSED'],
  ])('reopens without storing or crediting when the note changes during the final plan read: %s', async (_, signal, start, end, expectedResult, expectedCredit, expectedNote) => {
    let text = start;
    let swapped = false;
    const storedAtAsk = [];
    const plan = todo(4);
    let accepted = false;
    let checking = false;
    let reads = 0;
    const asked = [];
    const ctx = checked(4, {
      plan,
      checks: { everyPhases: 2, verifyRepairs: false },
      develop: () => { checking = false; plan.finish(); return 'CONTINUE'; },
      verify: () => { checking = true; return signal; },
      onState: state => { accepted = checking && ['stopped', 'complete'].includes(state.status); },
      correct: (report, command) => {
        expect(command).toContain('/handoff-1-1.txt');
        expect(command).not.toContain('Finish the required note');
        expect(report).toContain('Finish the required note');
        asked.push({ rows: ctx.rows().length, rounds: ctx.step().roundsCompleted, credit: ctx.step().checksPassed ?? 0, step: ctx.runStore.get(ctx.run.id).currentStepIndex, attempt: ctx.step().attempt });
        storedAtAsk.push(createNoteStore(ctx.db).latestByStep(ctx.run.id).has(1));
        if (text === null) text = start;
        return signal;
      },
      steps: [node('Develop', { mode: 'until_complete', max: 8 }), node('Verify', { mode: 'loop_back', toStepIndex: 0, max: 40 })],
      engineExtras: {
        prepareNotes: vi.fn(),
        readNote: async ({ stepIndex }) => (stepIndex === 0 ? { status: 'present', content: '# Built' } : text === null ? { status: 'missing', content: null } : { status: 'present', content: text }),
        readProgress: async () => { if (accepted && ctx.rows().length === 0 && (reads += 1) === 2 && !swapped) { swapped = true; text = end; } return plan.read(); },
        fingerprintSources: async () => 'a'.repeat(64),
      },
    });
    ctx.engine.start(ctx.run.id);
    await ctx.settle(() => ctx.rows().length > 0 || ['error', 'stopped'].includes(ctx.runStore.get(ctx.run.id).status));
    expect(swapped).toBe(true);
    expect(asked).toEqual([untouched]);
    expect(storedAtAsk).toEqual([false]);
    expect(ctx.runStore.get(ctx.run.id).error).toBeNull();
    expect(ctx.rows()).toMatchObject([{ attempt: 1, result: expectedResult, reopened: [] }]);
    expect(ctx.step()).toMatchObject({ roundsCompleted: 1 });
    expect(ctx.step().checksPassed ?? 0).toBe(expectedCredit);
    expect(createNoteStore(ctx.db).lastContent(ctx.run.id, 1)).toBe(expectedNote);
  });

  it.each([
    ['COMPLETE unchanged repairs', 'COMPLETE', repairsNote, 'repairs', 0],
    ['CONTINUE unchanged pass', 'CONTINUE', 'CHECK 1 PASSED', 'passed', 1],
  ])('settles unchanged results when the note stays stable during the final plan read: %s', async (_, signal, text, expectedResult, expectedCredit) => {
    const { ctx } = await finalReadSwap({ signal, start: text, end: text });
    expect(ctx.asked).toEqual([]);
    expect(ctx.runStore.get(ctx.run.id).error).toBeNull();
    expect(ctx.rows()).toMatchObject([{ attempt: 1, result: expectedResult, reopened: [] }]);
    expect(ctx.step()).toMatchObject({ roundsCompleted: 1 });
    expect(ctx.step().checksPassed ?? 0).toBe(expectedCredit);
    expect(createNoteStore(ctx.db).lastContent(ctx.run.id, 1)).toBe(text);
  });

  /**
   * A check whose note is what `noteAt` says while its signal is being accepted: `reads` counts how often the note was
   * read until then, `plans` how often the plan was read after the note. A correction makes it a plain pass.
   */
  async function whileAccepting(signal, noteAt) {
    const plan = todo(4);
    let accepted = false; let checking = false; let corrected = false; let reads = 0; let plans = 0;
    const asked = [];
    const ctx = checked(4, {
      plan,
      checks: { everyPhases: 2, verifyRepairs: false },
      develop: () => { checking = false; plan.finish(); return 'CONTINUE'; },
      verify: () => { checking = true; return signal; },
      onState: state => { accepted = checking && ['stopped', 'complete'].includes(state.status); },
      correct: text => {
        asked.push({ rows: ctx.rows().length, rounds: ctx.step().roundsCompleted, credit: ctx.step().checksPassed ?? 0, stored: createNoteStore(ctx.db).latestByStep(ctx.run.id).has(1), text });
        corrected = true;
        return signal;
      },
      engineExtras: {
        prepareNotes: vi.fn(),
        readNote: async ({ stepIndex }) => {
          if (stepIndex === 0) return { status: 'present', content: '# Built' };
          if (checking && !accepted) reads += 1;
          return { status: 'present', content: corrected ? 'CHECK 1 PASSED' : noteAt({ reads, plans }) };
        },
        readProgress: async () => { if (reads > 0 && !accepted) plans += 1; return plan.read(); },
        fingerprintSources: async () => 'a'.repeat(64),
      },
    });
    ctx.engine.start(ctx.run.id);
    await ctx.settle(() => ctx.rows().length > 0 || ['error', 'stopped'].includes(ctx.runStore.get(ctx.run.id).status));
    expect(ctx.runStore.get(ctx.run.id).error).toBeNull();
    expect(ctx.rows()).toMatchObject([{ attempt: 1, result: 'passed' }]);
    expect(ctx.step()).toMatchObject({ roundsCompleted: 1, checksPassed: 1 });
    for (const { text, ...kept } of asked) expect(kept).toEqual({ rows: 0, rounds: 0, credit: 0, stored: false });
    return { why: asked.map(({ text }) => text), stored: createNoteStore(ctx.db).lastContent(ctx.run.id, 1), reads };
  }
  const zeroTiming = 'CHECK 1 PASSED\nTIMING {"test":"verify","durationMs":0}';

  describe.each(['CONTINUE', 'COMPLETE'])('accepts a check on one revision of its note: %s', signal => {
    it('asks for a correction when an invalid timing is inserted while the plan is read', async () => {
      const { why, stored } = await whileAccepting(signal, ({ plans }) => (plans ? zeroTiming : 'CHECK 1 PASSED'));
      expect(why).toEqual([expect.stringContaining('durationMs')]);
      expect(stored).toBe('CHECK 1 PASSED');
    });

    it('asks for a correction when the timing is invalid from the first read', async () => {
      const { why, stored } = await whileAccepting(signal, () => zeroTiming);
      expect(why).toEqual([expect.stringContaining('durationMs')]);
      expect(stored).toBe('CHECK 1 PASSED');
    });

    it('takes a stable valid pass once, without reading it more often than one validation needs', async () => {
      const { why, stored, reads } = await whileAccepting(signal, () => 'CHECK 1 PASSED');
      expect({ why, stored }).toEqual({ why: [], stored: 'CHECK 1 PASSED' });
      expect(reads).toBeLessThanOrEqual(3);
    });

    it('validates a valid replacement in full and keeps that one', async () => {
      const replaced = zeroTiming.replace(':0}', ':1}');
      expect(await whileAccepting(signal, ({ plans }) => (plans ? replaced : 'CHECK 1 PASSED'))).toMatchObject({ why: [], stored: replaced });
    });

    it.each([2, 3, 4])('never keeps an invalid revision that appears at read %i of the note', async at => {
      const { stored } = await whileAccepting(signal, ({ reads }) => (reads >= at ? zeroTiming : 'CHECK 1 PASSED'));
      expect(stored).toBe('CHECK 1 PASSED');
    });

    it('asks for a correction, and does not go on reading, when the note never stays the same', async () => {
      const { why, stored, reads } = await whileAccepting(signal, ({ reads }) => `CHECK 1 PASSED\nDraft ${reads}`);
      expect(why).toEqual([expect.stringContaining('The note changed while its signal was checked')]);
      expect(stored).toBe('CHECK 1 PASSED');
      expect(reads).toBeLessThan(30);
    });
  });

  it.each(['CONTINUE', 'COMPLETE'])('reopens at the round limit when the note changes during the final plan read: %s', async signal => {
    const { ctx } = await finalReadSwap({ signal, start: 'CHECK 1 PASSED', end: repairsNote, max: 1 });
    expect(ctx.asked).toEqual([untouched]);
    expect(ctx.rows()).toMatchObject([{ attempt: 1, result: 'repairs', reopened: [] }]);
    expect(ctx.step()).toMatchObject({ roundsCompleted: 0 });
    expect(Object.hasOwn(ctx.step(), 'checksPassed')).toBe(false);
    expect(ctx.runStore.get(ctx.run.id).status).toBe('limit_paused');
    expect(createNoteStore(ctx.db).lastContent(ctx.run.id, 1)).toBe(repairsNote);
  });

  it('stores and asks nothing when the owner stops during the final plan read', async () => {
    let stopRun;
    const plan = todo(4);
    let accepted = false;
    let checking = false;
    let reads = 0;
    const asked = [];
    const ctx = checked(4, {
      plan,
      checks: { everyPhases: 2, verifyRepairs: false },
      develop: () => { checking = false; plan.finish(); return 'CONTINUE'; },
      verify: () => { checking = true; return 'CONTINUE'; },
      onState: state => { accepted = checking && ['stopped', 'complete'].includes(state.status); },
      correct: () => { asked.push(1); return 'CONTINUE'; },
      steps: [node('Develop', { mode: 'until_complete', max: 8 }), node('Verify', { mode: 'loop_back', toStepIndex: 0, max: 40 })],
      engineExtras: {
        prepareNotes: vi.fn(),
        readNote: async ({ stepIndex }) => ({ status: 'present', content: stepIndex === 1 ? 'CHECK 1 PASSED' : '# Built' }),
        readProgress: async () => { if (accepted && ctx.rows().length === 0 && (reads += 1) === 2) stopRun(); return plan.read(); },
        fingerprintSources: async () => 'a'.repeat(64),
      },
    });
    stopRun = () => ctx.engine.stop(ctx.run.id);
    ctx.engine.start(ctx.run.id);
    await ctx.settle(() => ['stopped', 'error'].includes(ctx.runStore.get(ctx.run.id).status));
    expect(asked).toEqual([]);
    expect(ctx.rows()).toEqual([]);
    expect(createNoteStore(ctx.db).latestByStep(ctx.run.id).has(1)).toBe(false);
    expect(ctx.runStore.get(ctx.run.id)).toMatchObject({ status: 'stopped', error: null });
  });

  it('re-reads and reopens when the plan changes during the final note read', async () => {
    const plan = todo(4);
    let accepted = false;
    let checking = false;
    let planReads = 0;
    let edited = false;
    let planVersion = 1n;
    const asked = [];
    const ctx = checked(4, {
      plan,
      checks: { everyPhases: 2, verifyRepairs: false },
      develop: () => { checking = false; plan.finish(); return 'CONTINUE'; },
      verify: () => { checking = true; return 'CONTINUE'; },
      onState: state => { accepted = checking && ['stopped', 'complete'].includes(state.status); },
      correct: () => {
        asked.push({ rows: ctx.rows().length, rounds: ctx.step().roundsCompleted, credit: ctx.step().checksPassed ?? 0, step: ctx.runStore.get(ctx.run.id).currentStepIndex, attempt: ctx.step().attempt });
        return 'CONTINUE';
      },
      steps: [node('Develop', { mode: 'until_complete', max: 8 }), node('Verify', { mode: 'loop_back', toStepIndex: 0, max: 40 })],
      engineExtras: {
        prepareNotes: vi.fn(),
        statCheckSupport: () => ({ note: { mtimeNs: 1n }, plan: { mtimeNs: planVersion } }),
        readProgress: async () => { if (accepted && ctx.rows().length === 0) planReads += 1; return plan.read(); },
        readNote: async ({ stepIndex }) => {
          if (stepIndex === 1 && planReads === 2 && !edited) {
            edited = true;
            plan.done[0] = 1;
            planVersion = 2n;
          }
          return { status: 'present', content: stepIndex === 1 ? (asked.length ? 'CHECK 1 REPAIRS' : 'CHECK 1 PASSED') : '# Built' };
        },
        fingerprintSources: async () => 'a'.repeat(64),
      },
    });
    ctx.engine.start(ctx.run.id);
    await ctx.settle(() => ctx.rows().length > 0 || ['error', 'stopped'].includes(ctx.runStore.get(ctx.run.id).status));
    expect(edited).toBe(true);
    expect(asked).toEqual([untouched]);
    expect(ctx.rows()).toMatchObject([{ attempt: 1, result: 'repairs', reopened: [{ position: 1, tasks: 1 }] }]);
    expect(Object.hasOwn(ctx.step(), 'checksPassed')).toBe(false);
    expect(createNoteStore(ctx.db).lastContent(ctx.run.id, 1)).toBe('CHECK 1 REPAIRS');
  });

  it.each([
    ['CONTINUE', 1],
    ['COMPLETE', 2],
  ])('reopens a remote check when the plan changes during the final note read: %s phase %i', async (signal, position) => {
    const plan = todo(4);
    let accepted = false;
    let checking = false;
    let planReads = 0;
    let edited = false;
    const asked = [];
    const ctx = checked(4, {
      host: 'build-remote',
      plan,
      checks: { everyPhases: 2, verifyRepairs: false },
      develop: () => { checking = false; plan.finish(); return 'CONTINUE'; },
      verify: () => { checking = true; return signal; },
      onState: state => { accepted = checking && ['stopped', 'complete'].includes(state.status); },
      correct: () => {
        asked.push({ rows: ctx.rows().length, rounds: ctx.step().roundsCompleted, credit: ctx.step().checksPassed ?? 0, step: ctx.runStore.get(ctx.run.id).currentStepIndex, attempt: ctx.step().attempt });
        return signal;
      },
      steps: [node('Develop', { mode: 'until_complete', max: 8 }), node('Verify', { mode: 'loop_back', toStepIndex: 0, max: 40 })],
      engineExtras: {
        prepareNotes: vi.fn(),
        readProgress: async () => { if (accepted && ctx.rows().length === 0) planReads += 1; return plan.read(); },
        readNote: async ({ stepIndex }) => {
          if (stepIndex === 1 && planReads === 2 && !edited) {
            edited = true;
            plan.done[position - 1] = 1;
          }
          return { status: 'present', content: stepIndex === 1 ? (asked.length ? 'CHECK 1 REPAIRS' : 'CHECK 1 PASSED') : '# Built' };
        },
        fingerprintSources: async () => 'a'.repeat(64),
      },
    });
    ctx.engine.start(ctx.run.id);
    await ctx.settle(() => ctx.rows().length > 0 || ['error', 'stopped'].includes(ctx.runStore.get(ctx.run.id).status));
    expect(ctx.runStore.get(ctx.run.id).host).toBe('build-remote');
    expect(edited).toBe(true);
    expect(asked).toEqual([untouched]);
    expect(ctx.rows()).toMatchObject([{ attempt: 1, result: 'repairs', reopened: [{ position, tasks: 1 }] }]);
    expect(Object.hasOwn(ctx.step(), 'checksPassed')).toBe(false);
    expect(createNoteStore(ctx.db).lastContent(ctx.run.id, 1)).toBe('CHECK 1 REPAIRS');
  });

  it('reopens when file stats are missing and the plan changes during the final note read', async () => {
    const plan = todo(4);
    let accepted = false;
    let checking = false;
    let planReads = 0;
    let edited = false;
    const asked = [];
    const ctx = checked(4, {
      plan,
      checks: { everyPhases: 2, verifyRepairs: false },
      develop: () => { checking = false; plan.finish(); return 'CONTINUE'; },
      verify: () => { checking = true; return 'CONTINUE'; },
      onState: state => { accepted = checking && ['stopped', 'complete'].includes(state.status); },
      correct: () => {
        asked.push({ rows: ctx.rows().length, rounds: ctx.step().roundsCompleted, credit: ctx.step().checksPassed ?? 0, step: ctx.runStore.get(ctx.run.id).currentStepIndex, attempt: ctx.step().attempt });
        return 'CONTINUE';
      },
      steps: [node('Develop', { mode: 'until_complete', max: 8 }), node('Verify', { mode: 'loop_back', toStepIndex: 0, max: 40 })],
      engineExtras: {
        prepareNotes: vi.fn(),
        statCheckSupport: () => null,
        readProgress: async () => { if (accepted && ctx.rows().length === 0) planReads += 1; return plan.read(); },
        readNote: async ({ stepIndex }) => {
          if (stepIndex === 1 && planReads === 2 && !edited) {
            edited = true;
            plan.done[0] = 1;
          }
          return { status: 'present', content: stepIndex === 1 ? (asked.length ? 'CHECK 1 REPAIRS' : 'CHECK 1 PASSED') : '# Built' };
        },
        fingerprintSources: async () => 'a'.repeat(64),
      },
    });
    ctx.engine.start(ctx.run.id);
    await ctx.settle(() => ctx.rows().length > 0 || ['error', 'stopped'].includes(ctx.runStore.get(ctx.run.id).status));
    expect(edited).toBe(true);
    expect(asked).toEqual([untouched]);
    expect(ctx.rows()).toMatchObject([{ attempt: 1, result: 'repairs', reopened: [{ position: 1, tasks: 1 }] }]);
    expect(Object.hasOwn(ctx.step(), 'checksPassed')).toBe(false);
    expect(createNoteStore(ctx.db).lastContent(ctx.run.id, 1)).toBe('CHECK 1 REPAIRS');
  });

  it('keeps a stable remote pass when the plan and note hold together', async () => {
    const ctx = checked(4, {
      host: 'build-remote',
      ...passing,
      checks: { everyPhases: 2, verifyRepairs: false },
    });
    ctx.engine.start(ctx.run.id);
    await ctx.settle(() => ctx.rows().length > 0 || ['error', 'stopped'].includes(ctx.runStore.get(ctx.run.id).status));
    expect(ctx.runStore.get(ctx.run.id).host).toBe('build-remote');
    expect(ctx.rows()).toMatchObject([{ attempt: 1, result: 'passed' }]);
    expect(ctx.step()).toMatchObject({ checksPassed: 1 });
  });

  it('refuses PASSED when the check itself reopened a phase', async () => {
    let corrected = 0;
    const ctx = checked(2, { checks: { everyPhases: 1, verifyRepairs: true }, note: n => (n === 1 && corrected > 0 ? 'CHECK 1 REPAIRS' : `CHECK ${n} PASSED`),
      verify: (attempt, plan) => { if (attempt === 1) plan.done[0] = 1; return plan.read().phase ? 'CONTINUE' : 'COMPLETE'; }, correct: () => { corrected += 1; return 'CONTINUE'; } });
    ctx.engine.start(ctx.run.id);
    expect((await ctx.settle()).status).toBe('complete');
    expect(corrected).toBe(1);
    expect(ctx.rows()[0]).toMatchObject({ result: 'repairs', reopened: [{ ...by(1, 1), tasks: 1 }] });
  });

  it('keeps what a stopped check had started with, so what it reopened is still told', async () => {
    const ctx = checked(3, { checks: { everyPhases: 1, verifyRepairs: true }, note: n => (n <= 2 ? `CHECK ${n} REPAIRS` : `CHECK ${n} PASSED`),
      verify: (attempt, plan) => { if (attempt === 1) { plan.done[0] = 1; return null; } return plan.read().phase ? 'CONTINUE' : 'COMPLETE'; } });
    ctx.engine.start(ctx.run.id);
    await ctx.settle(() => verifies(ctx) === 1 && ctx.plan.done[0] === 1);
    await ctx.engine.stop(ctx.run.id);
    await ctx.settle(() => ctx.runStore.get(ctx.run.id).status === 'stopped');
    expect(ctx.rows()).toEqual([]);
    await ctx.engine.resume(ctx.run.id);
    expect((await ctx.settle()).status).toBe('complete');
    expect(ctx.rows()[0]).toMatchObject({ attempt: 2, result: 'repairs', covered: [by(1, 1)], reopened: [{ ...by(1, 1), tasks: 1 }] });
  });

  it('goes on with the check, and still holds its result against the plan, after a backend restart', async () => {
    const checks = { everyPhases: 1, verifyRepairs: true };
    const first = checked(2, { checks, note: () => 'All good', verify: () => null });
    first.engine.start(first.run.id);
    await first.settle(() => verifies(first) === 1);
    const held = first.step().check;
    expect(held).toEqual({ kind: 'planned', covered: [by(1, 1)], finished: [by(1, 1)] });

    const plan = first.plan;
    let corrected = 0;
    const second = checked(2, { checks, db: first.db, create: false, note: () => (second.step().attempt === 1 && corrected === 0 ? 'All good' : `CHECK ${second.step().attempt} PASSED`),
      develop: () => { plan.finish(); return 'CONTINUE'; }, verify: () => 'COMPLETE', correct: () => { corrected += 1; return 'CONTINUE'; },
      plan });
    expect((await second.engine.reconcileOnStartup()).reattached).toEqual([first.run.id]);
    expect(second.step().check).toEqual(held);
    second.workflows[0].output(`[[CDW:${second.workflows[0].signalIdentifier()}:CONTINUE]]`);
    expect((await second.settle()).status).toBe('complete');
    expect(corrected).toBe(1);
    expect(second.rows().map(row => [row.attempt, row.kind, row.result])).toEqual([[1, 'planned', 'passed'], [2, 'final', 'passed']]);
  });

  it('records no check when its row cannot be stored, and stops the run with an error that names it', async () => {
    const ctx = checked(2, { ...passing, checks: { everyPhases: 1, verifyRepairs: true } });
    ctx.db.exec("CREATE TRIGGER refuse BEFORE INSERT ON pipeline_run_checks BEGIN SELECT RAISE(ABORT, 'pipeline_run_checks is full'); END");
    ctx.engine.start(ctx.run.id);
    expect(await ctx.settle()).toMatchObject({ status: 'error', error: expect.stringContaining('pipeline_run_checks') });
    expect(ctx.step()).toMatchObject({ roundsCompleted: 0 });
  });

  /** One pass finishes every phase `built` names, of a plan whose other phases stay open; the check of them goes on to the end. */
  async function dispatched(numbers, built = () => true) {
    const plan = todo(numbers.length);
    const { read } = plan;
    plan.read = () => { const progress = read(); for (const [index, phase] of progress.phases.entries()) phase.number = numbers[index]; return progress; };
    const ctx = checked(numbers.length, { plan, checks: { everyPhases: 20, verifyRepairs: true }, note: passing.note, verify: () => 'CONTINUE',
      develop: pass => { numbers.forEach((_, index) => { if (pass > 1 || built(index)) plan.done[index] = 2; }); return 'COMPLETE'; } });
    ctx.engine.start(ctx.run.id);
    await ctx.settle(() => ctx.rows().length > 0 || ctx.runStore.get(ctx.run.id).status === 'error');
    expect(ctx.runStore.get(ctx.run.id).error).toBeNull();
    return { prompt: ctx.prompts.find(([name]) => name === 'Verify')[1], row: ctx.rows()[0] };
  }

  it.each([152, 153, 154, 250, 400])('sends a check of %i phases that one pass built, with every one of them', async count => {
    const { prompt, row } = await dispatched(Array.from({ length: count + 1 }, (_, index) => index + 1), index => index < count);
    expect(row).toMatchObject({ kind: 'planned', result: 'passed' });
    expect(row.covered.map(phase => phase.number)).toEqual(Array.from({ length: count }, (_, index) => index + 1));
    expect(prompt).toContain(`it covers Phases 1 to ${count}, the repairs`);
  });

  it('sends a check of phases that are not in a row with the exact list in its brief', async () => {
    const { prompt, row } = await dispatched(Array.from({ length: 800 }, (_, index) => index + 1), index => index % 2 === 0);
    expect(row.covered).toHaveLength(400);
    expect(prompt).toContain('the 400 phases listed after "Covered phases of this check:"');
    const list = /^Covered phases of this check: (.*)$/m.exec(prompt)[1];
    expect(list.match(/\d+/g).map(Number)).toEqual(row.covered.map(phase => phase.number));
  });

  const sparse = (count, gap = 3) => Array.from({ length: count }, (_, index) => 1000000000 + index * gap);
  /** The check of `numbers`, built in one pass with one more phase open: its command, and the list and file its agent is given. */
  async function listed(numbers, { everyPhases = 20, padding = 0, verify = () => 'CONTINUE', until = null } = {}) {
    const plan = todo(numbers.length + 1);
    const { read } = plan;
    plan.read = () => { const progress = read(); progress.phases.forEach((phase, index) => { phase.number = numbers[index] ?? numbers.at(-1) + 3; }); return progress; };
    const ctx = checked(numbers.length + 1, { plan, checks: { everyPhases, verifyRepairs: true }, note: passing.note, verify, develop: () => { plan.finish(numbers.length); return 'COMPLETE'; },
      steps: [node('Develop', { mode: 'until_complete', max: 8 }), node('Verify', { mode: 'loop_back', toStepIndex: 0, max: 40 }, { prompt: `do Verify ${'Z'.repeat(padding)}` })] });
    ctx.engine.start(ctx.run.id);
    await ctx.settle(() => (until?.(ctx) ?? ctx.rows().length > 0) || ctx.runStore.get(ctx.run.id).status === 'error');
    const { error } = ctx.runStore.get(ctx.run.id);
    const command = (ctx.prompts.find(([name]) => name === 'Verify')?.[1] ?? '').replace(/^[^]*?(?=do Verify)/, '').split('\n\nCodeDeck workflow instruction')[0];
    const [, hash, file = null] = /^Covered phases brief SHA-256: ([a-f0-9]{64})\nRead (\S+) in full first\./m.exec(command) ?? [];
    const brief = file ? diskOf(ctx.db).files.get(path.join('/srv/run', file)) : command;
    if (file) expect(createHash('sha256').update(brief).digest('hex')).toBe(hash);
    return Object.assign(ctx, { error, command, file, named: (/^Covered phases of this check: (.*)$/m.exec(brief)?.[1].match(/\d+/g) ?? []).map(Number), covered: ctx.rows()[0]?.covered.map(phase => phase.number) });
  }

  it('sends an ordinary Verify the exact list of 1400 sparse phases in a pinned brief', async () => {
    const numbers = sparse(1400);
    const { error, command, file, named, covered } = await listed(numbers);
    expect({ error, file, named, covered }).toEqual({ error: null, file: `${NOTES}/handoff-brief-1-1.txt`, named: numbers, covered: numbers });
    expect(command.length).toBeLessThanOrEqual(16384);
    // The wording of an independent brief would keep the checker from notes it may read.
    expect(command).not.toContain('Independent brief');
  });

  it.each([[20, 16383], [20, 16384], [20, 16385], [3, 16383], [3, 16384], [3, 16385]])('gives a list of 1300 sparse phases a pinned brief only where the command would not fit: N %i, %i characters', async (everyPhases, length) => {
    const numbers = sparse(1300);
    const bare = (await listed(numbers, { everyPhases })).command.length;
    const { error, command, file, named, covered } = await listed(numbers, { everyPhases, padding: length - bare });
    expect({ error, pinned: file !== null, named, covered }).toEqual({ error: null, pinned: length > 16384, named: numbers, covered: numbers });
    if (length <= 16384) expect(command).toHaveLength(length);
  });

  it('sends 1300 phases in a row in the guidance where a sparse list would not fit', async () => {
    const padding = 16385 - (await listed(sparse(1300))).command.length;
    const numbers = sparse(1300, 1);
    const { error, file, covered, prompts } = await listed(numbers, { padding });
    expect({ error, file, covered }).toEqual({ error: null, file: null, covered: numbers });
    expect(prompts.find(([name]) => name === 'Verify')[1]).toContain('it covers Phases 1000000000 to 1000001299, the repairs');
  });

  it.each([['unchanged', text => text], ['changed', text => text.replace('1000000003', '1000000004')]])('looks at the pinned list again after a backend restart: %s', async (state, edit) => {
    const numbers = sparse(1400);
    const first = await listed(numbers, { verify: () => null, until: ctx => verifies(ctx) === 1 });
    const { files } = diskOf(first.db);
    const pinned = path.join('/srv/run', first.file);
    files.set(pinned, edit(files.get(pinned)));
    const second = checked(1401, { plan: first.plan, checks: { everyPhases: 20, verifyRepairs: true }, db: first.db, create: false, note: () => 'CHECK 1 PASSED', verify: () => 'CONTINUE', develop: () => null });
    const { reattached, interrupted } = await second.engine.reconcileOnStartup();
    expect({ reattached, interrupted }).toEqual(state === 'unchanged' ? { reattached: [first.run.id], interrupted: [] } : { reattached: [], interrupted: [first.run.id] });
    if (state === 'changed') { expect(second.rows()).toEqual([]); return; }
    second.workflows[0].output(`[[CDW:${second.workflows[0].signalIdentifier()}:CONTINUE]]`);
    await second.settle(() => second.rows().length > 0 || second.runStore.get(second.run.id).status === 'error');
    expect(second.rows()[0]?.covered.map(phase => phase.number)).toEqual(numbers);
  });

  /** Ordinary Verify with a composed prompt of `composed` characters and `numbers` finished in one pass. */
  async function sizedDispatch(numbers, { everyPhases, composed, verify = () => 'CONTINUE', until = null } = {}) {
    const plan = todo(numbers.length + 1);
    const { read } = plan;
    plan.read = () => { const progress = read(); progress.phases.forEach((phase, index) => { phase.number = numbers[index] ?? numbers.at(-1) + 3; }); return progress; };
    const own = 'do Verify '.padEnd(composed, 'Z');
    const ctx = checked(numbers.length + 1, {
      plan, checks: { everyPhases, verifyRepairs: true }, note: passing.note, verify,
      develop: () => { plan.finish(numbers.length); return 'COMPLETE'; },
      steps: [node('Develop', { mode: 'until_complete', max: 8 }), node('Verify', { mode: 'loop_back', toStepIndex: 0, max: 40 }, { prompt: own })],
    });
    ctx.engine.start(ctx.run.id);
    await ctx.settle(() => (until?.(ctx) ?? ctx.rows().length > 0) || ctx.runStore.get(ctx.run.id).status === 'error');
    const run = ctx.runStore.get(ctx.run.id);
    const prompt = ctx.prompts.find(([name]) => name === 'Verify')?.[1] ?? '';
    const command = prompt.replace(/^\x1b\[200~/, '').split('\n\nCodeDeck workflow instruction')[0];
    const [, hash, file = null] = /^Covered phases brief SHA-256: ([a-f0-9]{64})\nRead (\S+) in full first\./m.exec(command) ?? [];
    const brief = file ? diskOf(ctx.db).files.get(path.join('/srv/run', file)) ?? '' : '';
    if (file) expect(createHash('sha256').update(brief).digest('hex')).toBe(hash);
    const all = `${command}\n${brief}`;
    return Object.assign(ctx, {
      error: run.error,
      savedPrompt: run.definition.steps[1].prompt,
      own,
      prompt,
      command,
      file,
      brief,
      whole: all.split(own).length === 2,
      named: (/^Covered phases of this check: (.*)$/m.exec(all)?.[1].match(/\d+/g) ?? []).map(Number),
      covered: ctx.rows()[0]?.covered.map(phase => phase.number),
    });
  }

  it.each([[3, 15756, 16383], [20, 15757, 16384]])('keeps step prompt inline when the pinned coverage reference fits: N %i, prompt %i', async (everyPhases, composed, expectedLength) => {
    const numbers = sparse(400);
    const found = await sizedDispatch(numbers, { everyPhases, composed });
    expect({ error: found.error, pinned: found.file !== null, whole: found.whole, length: found.command.length, named: found.named, covered: found.covered })
      .toEqual({ error: null, pinned: true, whole: true, length: expectedLength, named: numbers, covered: numbers });
    expect(found.command).toContain(found.own);
    expect(found.savedPrompt).toBe(found.own);
  });

  it.each([[3, 15758], [20, 15758]])('pins step prompt and 400 sparse phases when the coverage reference overflows: N %i, prompt %i', async (everyPhases, composed) => {
    const numbers = sparse(400);
    const found = await sizedDispatch(numbers, { everyPhases, composed });
    expect({ error: found.error, pinned: found.file !== null, whole: found.whole, named: found.named, covered: found.covered })
      .toEqual({ error: null, pinned: true, whole: true, named: numbers, covered: numbers });
    expect(found.command.length).toBeLessThanOrEqual(16384);
    expect(found.command).not.toContain('Independent brief');
    expect(found.command).toContain('validate-handoff.mjs');
    expect(found.brief).toContain(found.own);
    expect(found.savedPrompt).toBe(found.own);
  });

  it('keeps 400 consecutive phases in guidance at prompt length 15758', async () => {
    const numbers = sparse(400, 1);
    for (const everyPhases of [3, 20]) {
      const found = await sizedDispatch(numbers, { everyPhases, composed: 15758 });
      expect({ error: found.error, pinned: found.file !== null, whole: found.whole, length: found.command.length, covered: found.covered })
        .toEqual({ error: null, pinned: false, whole: true, length: 16120, covered: numbers });
      expect(found.prompt).toContain('it covers Phases 1000000000 to 1000000399, the repairs');
    }
  });

  it.each([['unchanged', text => text], ['changed', text => text.replace('do Verify', 'do Other!')]])('verifies a pinned step prompt and coverage brief again after a backend restart: %s', async (state, edit) => {
    const numbers = sparse(400);
    const first = await sizedDispatch(numbers, { everyPhases: 3, composed: 15758, verify: () => null, until: ctx => verifies(ctx) === 1 });
    expect(first.error).toBeNull();
    expect(first.file).toBe(`${NOTES}/handoff-brief-1-1.txt`);
    expect(first.command.length).toBeLessThanOrEqual(16384);
    const { files } = diskOf(first.db);
    const pinned = path.join('/srv/run', first.file);
    files.set(pinned, edit(files.get(pinned)));
    const second = checked(401, { plan: first.plan, checks: { everyPhases: 3, verifyRepairs: true }, db: first.db, create: false, note: () => 'CHECK 1 PASSED', verify: () => 'CONTINUE', develop: () => null });
    const { reattached, interrupted } = await second.engine.reconcileOnStartup();
    expect({ reattached, interrupted }).toEqual(state === 'unchanged' ? { reattached: [first.run.id], interrupted: [] } : { reattached: [], interrupted: [first.run.id] });
    if (state === 'changed') { expect(second.rows()).toEqual([]); return; }
    second.workflows[0].output(`[[CDW:${second.workflows[0].signalIdentifier()}:CONTINUE]]`);
    await second.settle(() => second.rows().length > 0 || second.runStore.get(second.run.id).status === 'error');
    expect(second.rows()[0]?.covered.map(phase => phase.number)).toEqual(numbers);
  });

  it('tells the checker which phases this check covers', async () => {
    const ctx = checked(3, { ...passing, checks: { everyPhases: 2, verifyRepairs: true } });
    ctx.engine.start(ctx.run.id);
    await ctx.settle();
    const sent = ctx.prompts.filter(([name]) => name === 'Verify').map(([, text]) => text);
    expect(sent[0]).toContain('CHECK 1 PASSED or CHECK 1 REPAIRS');
    expect(sent[0]).toContain('Phase 1 "Part 1", Phase 2 "Part 2"');
    expect(sent[1]).toContain('this is the final check');
  });
});
