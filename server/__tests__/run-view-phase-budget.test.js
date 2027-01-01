import { MAINTENANCE_STOP } from '../pipelines/repair-impact.js';
import { describe, expect, it } from 'vitest';
import { grantNamesPause } from '../pipelines/run-machine.js';
import { createRunViewBuilder, phaseBudgetView } from '../pipelines/run-view.js';

const loop = (extra = {}) => ({ mode: 'loop_back', toStepIndex: 0, max: 40, ...extra });
const budget = { position: 2, number: 2, title: 'Phase 2', startRound: 4, granted: 3 };
const step = (extra = {}) => ({ roundsCompleted: 6, phaseBudget: budget, limit: null, ...extra });
const plan = status => ({ file: 'plan.md', status, phaseCount: status === 'in_progress' || status === 'all_done' ? 3 : null, phase: null, tasksDone: null, tasksTotal: null });

describe('phaseBudgetView', () => {
  it('shows no fixed phase allowance during progress-based Final checks',()=>{
    expect(phaseBudgetView(loop({roundsPerPhase:3,noProgressRounds:2}),step({phaseBudget:{...budget,position:0,number:0}}),plan('all_done')).phaseBudget).toBeNull();
  });
  it('is off for a step without rounds per phase, whatever the plan says', () => {
    expect(phaseBudgetView({ mode: 'once' }, step({ phaseBudget: null }), plan('in_progress'))).toEqual({ phaseBudgetState: 'off', phaseBudget: null, limit: null });
    expect(phaseBudgetView(loop(), step({ phaseBudget: null }), plan('in_progress'))).toEqual({ phaseBudgetState: 'off', phaseBudget: null, limit: null });
  });

  it('applies to a phased loop whose plan is read, with the allowance and the rounds used in the phase', () => {
    // Round 7 of the loop is the 3rd of Phase 2, which started after round 4; 3 rounds granted on top of r = 3.
    expect(phaseBudgetView(loop({ roundsPerPhase: 3 }), step(), plan('in_progress'))).toEqual({
      phaseBudgetState: 'applied', limit: null,
      phaseBudget: { ...budget, allowance: 6, used: 3 },
    });
    expect(phaseBudgetView(loop({ roundsPerPhase: 3 }), step({ limit: 'phase' }), plan('all_done')).limit).toBe('phase');
  });

  it('names a plan that is missing, has no phases or cannot be read', () => {
    for (const [progress, state] of [[null, 'no_plan'], [plan('missing'), 'no_plan'], [plan('no_phases'), 'no_plan'], [plan('unreadable'), 'unreadable']]) {
      expect(phaseBudgetView(loop({ roundsPerPhase: 3 }), step(), progress).phaseBudgetState).toBe(state);
    }
  });

  it('has no budget to show before the loop first decides', () => {
    expect(phaseBudgetView(loop({ roundsPerPhase: 3 }), step({ phaseBudget: null }), plan('in_progress'))).toEqual({ phaseBudgetState: 'applied', phaseBudget: null, limit: null });
  });
});

describe('run view with a phase budget', () => {
  const defStep = (name, repeat) => ({
    kind: 'node', name, role: null, askOwner: false, readOnly: false, approval: false,
    agent: { id: '00000000-0000-4000-8000-000000000001', name: 'A', launchCommand: 'command codex', resetCommand: '/new' },
    repeat,
  });
  const progressStep = extra => ({ status: 'complete', sessionId: null, priorSessionIds: [], attempt: 1, iteration: 1, roundsCompleted: 0, extraRounds: 0, phaseBudget: null, limit: null, detail: null, startedAt: null, finishedAt: null, elapsedMs: 0, ...extra });
  const builder = createRunViewBuilder({
    runStore: { list: () => [], testTiming: { guidance: () => 'Investigate suite' }, lastAuditDetail: () => MAINTENANCE_STOP }, taskStore: { get: () => null }, workflowStore: { get: () => null },
    decisionStore: { count: () => 0 }, noteStore: { latestByStep: () => new Map() }, phaseRoundStore: { listByRun: () => [{ phaseNumber: 1, rounds: 2 }, { phaseNumber: 2, rounds: 3 }] },
    progressReader: { read: async () => null, worktreeExists: async () => true },
  });
  const run = {
    id: 'r1', host: 'local', project: 'Demo', workflowId: 'w1', status: 'limit_paused', currentStepIndex: 1, input: '', attachments: [],
    inputRequest: null, worktreePath: '/srv/wt', worktreeState: 'present', createdAt: '2026-01-01T00:00:00.000Z',
    definition: { workflowName: 'W', progressFile: null, notesDir: null,
      steps: [defStep('Develop', { mode: 'once' }), defStep('Test', loop({ roundsPerPhase: 3 }))] },
    steps: [progressStep(), progressStep({ status: 'limit_reached', roundsCompleted: 6, phaseBudget: budget, limit: 'phase' })],
  };

  it('leaves passed checks out of the rounds it shows, and accepts a Continue that names them so', async () => {
    const steps = [progressStep(), progressStep({ status: 'limit_reached', roundsCompleted: 42, checksPassed: 36, phaseBudget: budget, limit: 'overall' })];
    const shown = await builder({ ...run, steps });
    expect(shown.steps[1].roundsCompleted).toBe(6);
    expect(shown.limitPause.roundsCompleted).toBe(6);
    expect(grantNamesPause({ stepIndex: 1, roundsCompleted: 6, extraRounds: 0 }, { ...run, steps })).toBe(true);
    expect(grantNamesPause({ stepIndex: 1, roundsCompleted: 42, extraRounds: 0 }, { ...run, steps })).toBe(false);
  });

  describe('with planned checks', () => {
    const phase = (position, done) => ({ position, number: position, title: `Part ${position}`, tasksDone: done ? 1 : 0, tasksTotal: 1 });
    const id = ({ position, number, title }) => ({ position, number, title });
    const turn = (built, endReason, finishedBefore = []) => ({ kind: 'build', phase: null, builtPhases: built.map(n => id(phase(n))), endReason, finishedBefore });
    const view = async ({ finished = 0, count = 7, turns = [], everyPhases = 3, phases, ownsDevelopment, ...over } = {}) => {
      const list = phases === undefined ? Array.from({ length: count }, (_, i) => phase(i + 1, i < finished)) : phases;
      const read = async () => ({ file: 'plan.md', status: 'in_progress', phaseCount: count, phase: null, tasksDone: 0, tasksTotal: 1, phases: list });
      const build = createRunViewBuilder({
        runStore: { list: () => [], turns: { list: () => turns }, lastAuditDetail: () => null }, taskStore: { get: () => null }, workflowStore: { get: () => null },
        decisionStore: { count: () => 0 }, noteStore: { latestByStep: () => new Map() }, phaseRoundStore: { listByRun: () => [] },
        progressReader: { read, worktreeExists: async () => true }, ownsDevelopment });
      return (await build({ ...run, status: 'running', definition: { ...run.definition, progressFile: 'plan.md', checks: { everyPhases, verifyRepairs: true },
        steps: [{ ...defStep('Develop', { mode: 'until_complete', max: 8 }), role: 'Developer' }, { ...defStep('Test', loop()), role: 'Tester' }] }, ...over })).checks;
    };

    it('counts the phases built since the last check, with those of the turn under way', async () => {
      expect(await view({ finished: 5, turns: [turn([1, 2, 3], 'check'), turn([4], 'finished'), turn([], null)] })).toEqual({ everyPhases: 3, verifyRepairs: true, builtSinceCheck: 2, nextKind: 'planned' });
    });
    it('does not count what was finished before the run', async () => {
      expect(await view({ finished: 2, turns: [turn([], null, [1, 2].map(n => id(phase(n))))] })).toMatchObject({ builtSinceCheck: 0, nextKind: 'planned' });
    });
    it('calls the check final when the open phases end before the next planned one', async () => {
      const turns = [turn([1, 2, 3], 'check'), turn([], null)];
      expect(await view({ finished: 4, turns })).toMatchObject({ builtSinceCheck: 1, nextKind: 'planned' });
      expect(await view({ finished: 5, turns })).toMatchObject({ builtSinceCheck: 2, nextKind: 'planned' });
      expect(await view({ finished: 4, count: 6, turns })).toMatchObject({ builtSinceCheck: 1, nextKind: 'final' });
      expect(await view({ finished: 3, count: 7, everyPhases: 20, turns })).toMatchObject({ nextKind: 'final' });
    });
    it('does not count on a reopened phase to be built again', async () => {
      const phases = [1, 2, 3, 4, 5, 6].map(n => phase(n, n === 2 || n === 3));
      expect(await view({ phases, count: 6, turns: [turn([1, 2, 3], 'check'), turn([], null)] })).toMatchObject({ builtSinceCheck: 0, nextKind: 'final' });
    });
    it('goes by what is left when a pass built more than a check waits for', async () => {
      const turns = [turn([1, 2, 3, 4, 5], 'check'), turn([], null)];
      expect(await view({ finished: 7, everyPhases: 1, turns })).toMatchObject({ builtSinceCheck: 2, nextKind: 'final' });
      expect(await view({ finished: 7, count: 9, everyPhases: 1, turns })).toMatchObject({ builtSinceCheck: 2, nextKind: 'planned' });
    });
    it('calls it final without phases', async () => {
      expect(await view({ phases: null, turns: [turn([], null)] })).toMatchObject({ builtSinceCheck: 0, nextKind: 'final' });
    });
    it('has no next check once the run has ended', async () => {
      expect((await view({ finished: 7, turns: [turn([7], 'check')], status: 'complete' })).nextKind).toBeNull();
      expect((await view({ turns: [turn([], 'run_ended')], status: 'stopped', worktreeState: 'released' })).nextKind).toBeNull();
      expect((await view({ turns: [turn([], null)], status: 'stopped' })).nextKind).toBe('planned');
    });
    it('is left out where automatic development took the Develop step over, and for a run without them', async () => {
      expect(await view({ ownsDevelopment: command => command === 'command codex' })).toBeUndefined();
      expect(await builder(run)).not.toHaveProperty('checks');
    });
  });

  it.each([true, false])('exposes a saved developmentOptOut of %s and omits it for older runs', async developmentOptOut => {
    const view = await builder({ ...run, definition: { ...run.definition, developmentOptOut } });
    expect(view.developmentOptOut).toBe(developmentOptOut);
    expect(await builder(run)).not.toHaveProperty('developmentOptOut');
  });

  it('exposes the development profile chosen for the run, and none for another run', async () => {
    expect((await builder({ ...run, definition: { ...run.definition, developmentProfile: 'fast' } })).developmentProfile).toBe('fast');
    expect(await builder(run)).not.toHaveProperty('developmentProfile');
  });

  it('surfaces maintenance and timing alerts', async () => {
    expect(await builder({...run,status:'stopped',stopReason:'no_progress'})).toMatchObject({
      repairEscalated:true, testWarning:'Investigate suite'
    });
    expect((await builder(run)).repairEscalated).toBeUndefined();
  });

  it('shows the checks a step waits on the owner for only while it has them', async () => {
    const waiting = { ...run, status: 'stopped', stopReason: 'no_progress',
      steps: [progressStep(), progressStep({ status: 'stopped', ownerChecks: ['req-1', 'suite.slow'] })] };
    const view = await builder(waiting);
    expect(view.steps[1].ownerChecks).toEqual(['req-1', 'suite.slow']);
    expect(Object.hasOwn(view.steps[0], 'ownerChecks')).toBe(false);
  });

  it('lists on a finished run what is left for the owner to check', async () => {
    const open = [{ id: 'export.printer', outcome: 'skip', reason: 'No printer on this machine' }];
    const quality = { latestClosure: () => ({ body: { stage: 'completion', status: 'deferred', unverified: open } }), latestSnapshot: () => ({ body: { requirements: [], dependencies: [] } }) };
    const finishing = createRunViewBuilder({
      runStore: { list: () => [], quality }, taskStore: { get: () => null }, workflowStore: { get: () => null },
      decisionStore: { count: () => 0 }, noteStore: { latestByStep: () => new Map() }, phaseRoundStore: { listByRun: () => [] },
      progressReader: { read: async () => null, worktreeExists: async () => true },
    });
    const finished = { ...run, status: 'complete', steps: [progressStep(), progressStep()] };
    expect((await finishing(finished)).afterRunChecks).toEqual([{ id: 'export.printer', label: 'export.printer', reason: 'No printer on this machine' }]);
    expect(Object.hasOwn(await finishing(run), 'afterRunChecks')).toBe(false);
    quality.latestClosure = () => ({ body: { stage: 'completion', status: 'verified' } });
    expect(Object.hasOwn(await finishing(finished), 'afterRunChecks')).toBe(false);
  });

  it('puts the budget on each step and names the phase grant on the pause', async () => {
    const view = await builder(run);
    expect(view.steps[0]).toMatchObject({ phaseBudgetState: 'off', phaseBudget: null, limit: null });
    expect(view.steps[1]).toMatchObject({ phaseBudgetState: 'no_plan', limit: 'phase', phaseBudget: { title: 'Phase 2', allowance: 6, used: 3 } });
    expect(view.limitPause).toMatchObject({ limit: 'phase', roundsPerPhase: 3, phaseGranted: 3, phaseTitle: 'Phase 2', phaseAllowance: 6 });
  });

  it('does not count Final checks rounds towards a plan phase numbered 0', async () => {
    const finalChecks = { position: 0, number: 0, title: 'Final checks', startRound: 4, granted: 0 };
    const progressBuilder = createRunViewBuilder({
      runStore: { list: () => [] }, taskStore: { get: () => null }, workflowStore: { get: () => ({ progressFile: 'plan.md' }) },
      decisionStore: { count: () => 0 }, noteStore: { latestByStep: () => new Map() }, phaseRoundStore: { listByRun: () => [] },
      progressReader: { read: async () => ({ file: 'plan.md', status: 'all_done', phaseCount: 1, phase: null, tasksDone: 2, tasksTotal: 2, phases: [
        { number: 0, position: 1, title: 'Store', tasksDone: 2, tasksTotal: 2 },
      ] }), worktreeExists: async () => true },
    });
    const view = await progressBuilder({ ...run, definition: { ...run.definition, progressFile: 'plan.md' },
      steps: [run.steps[0], { ...run.steps[1], phaseBudget: finalChecks }] });
    expect(view.progress.phases.map(phase => phase.rounds)).toEqual([null]);
  });

  it('keeps the rounds of the last phase on a run that completed in it', async () => {
    // A closing COMPLETE is not a loop-back: the step keeps the budget of the phase it finished in.
    const progressBuilder = createRunViewBuilder({
      runStore: { list: () => [] }, taskStore: { get: () => null }, workflowStore: { get: () => ({ progressFile: 'plan.md' }) },
      decisionStore: { count: () => 0 }, noteStore: { latestByStep: () => new Map() }, phaseRoundStore: { listByRun: () => [{ phaseNumber: 1, rounds: 4 }] },
      progressReader: { read: async () => ({ file: 'plan.md', status: 'all_done', phaseCount: 2, phase: null, tasksDone: 4, tasksTotal: 4, phases: [
        { number: 1, position: 1, title: 'Store', tasksDone: 2, tasksTotal: 2 },
        { number: 2, position: 2, title: 'Show', tasksDone: 2, tasksTotal: 2 },
      ] }), worktreeExists: async () => true },
    });
    const view = await progressBuilder({ ...run, status: 'complete', definition: { ...run.definition, progressFile: 'plan.md' },
      steps: [run.steps[0], { ...run.steps[1], status: 'complete', limit: null }] });
    expect(view.progress.phases.map(phase => phase.rounds)).toEqual([4, 3]);
  });

  it('describes an overall pause without phase fields', async () => {
    const overall = { ...run, steps: [run.steps[0], { ...run.steps[1], limit: 'overall' }],
      definition: { ...run.definition, steps: [run.definition.steps[0], defStep('Test', loop())] } };
    const view = await builder(overall);
    expect(view.limitPause.limit).toBe('overall');
    expect(view.limitPause).not.toHaveProperty('phaseGranted');
  });

  it('adds recorded and active rounds to each plan phase', async () => {
    const progressRun = { ...run, definition: { ...run.definition, progressFile: 'plan.md' } };
    const progressBuilder = createRunViewBuilder({
      runStore: { list: () => [] }, taskStore: { get: () => null }, workflowStore: { get: () => ({ progressFile: 'plan.md' }) },
      decisionStore: { count: () => 0 }, noteStore: { latestByStep: () => new Map() },
      phaseRoundStore: { listByRun: () => [{ phaseNumber: 1, rounds: 2 }, { phaseNumber: 2, rounds: 3 }] },
      progressReader: { read: async () => ({ file: 'plan.md', status: 'in_progress', phaseCount: 3, phase: { number: 2, position: 2, title: 'Show' }, tasksDone: 2, tasksTotal: 4, phases: [
        { number: 1, position: 1, title: 'Store', tasksDone: 2, tasksTotal: 2 },
        { number: 2, position: 2, title: 'Show', tasksDone: 0, tasksTotal: 2 },
        { number: 3, position: 3, title: 'Check', tasksDone: 0, tasksTotal: 0 },
      ] }), worktreeExists: async () => true },
    });
    const view = await progressBuilder(progressRun);
    expect(view.progress.phases.map(phase => phase.rounds)).toEqual([2, 6, null]);
  });
});
