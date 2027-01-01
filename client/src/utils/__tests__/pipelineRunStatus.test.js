// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { verificationStopDetail, describeRunStatus, describeRunCompletion, describeStepState, describeStepProgress, describeStepDuration, describeRunDuration, describeLimitPause, describeContinueToast, ownerChecksWaiting, describeOwnerChecks, describeAfterRunChecks, describeNextCheck } from '../pipelineRunStatus';

describe('describeRunStatus', () => {
  it('shows a no-progress stop as waiting for the owner', () => {
    expect(describeRunStatus({ status: 'stopped', stopReason: 'no_progress', actions: { resume: true } }))
      .toEqual({ label: 'Stopped: no progress', tone: 'waiting', primaryAction: 'resume', needsOwner: true });
  });
  it('says how many checks a stopped run waits on the owner to decide', () => {
    const waiting = (ownerChecks) => ({ status: 'stopped', stopReason: 'no_progress', currentStepIndex: 1, actions: { resume: true },
      steps: [{ status: 'complete' }, { status: 'stopped', ...(ownerChecks && { ownerChecks }) }] });
    expect(describeRunStatus(waiting(['req-1', 'suite.slow'])))
      .toEqual({ label: 'Waiting for you: 2 checks to decide', tone: 'waiting', primaryAction: 'resume', needsOwner: true });
    expect(describeRunStatus(waiting(['req-1'])).label).toBe('Waiting for you: 1 check to decide');
    expect(describeRunStatus(waiting()).label).toBe('Stopped: no progress');
    expect(ownerChecksWaiting(waiting(['req-1']))).toEqual(['req-1']);
    expect(ownerChecksWaiting(waiting())).toBeNull();
    expect(ownerChecksWaiting({ ...waiting(['req-1']), stopReason: 'user' })).toBeNull();
    expect(describeOwnerChecks(['req-1', 'suite.slow'])).toBe('Nothing else blocks closing. 2 checks need your decision: defer them under Checks you can defer in the run quality panel, then Resume. Resume without deferring sends them back to the tester for one more pass.');
    expect(describeOwnerChecks(['req-1'])).toMatch(/^Nothing else blocks closing\. 1 check needs your decision: defer it under/);
    expect(() => describeOwnerChecks([])).toThrow(/ownerChecks/);
  });
  it('says how many checks a finished run left for the owner, without calling the run unfinished', () => {
    const left = (count) => describeAfterRunChecks(Array.from({ length: count }, (_, i) => ({ id: `c${i}`, label: 'x', reason: 'y' })));
    expect(left(1)).toBe('1 check left for you. It was not counted as passed.');
    expect(left(2)).toBe('2 checks left for you. None was counted as passed.');
    expect(() => describeAfterRunChecks([])).toThrow(/afterRunChecks/);
  });
  it('says when a run stopped because its terminal was closed, and counts it as needing the owner', () => {
    expect(describeRunStatus({ status: 'stopped', stopReason: 'terminal', actions: { resume: true } }))
      .toEqual({ label: 'Stopped: terminal closed', tone: 'waiting', primaryAction: 'resume', needsOwner: true });
  });
  it('highlights nothing on a run that finished in a task or in Main: what comes next is landing the task', () => {
    expect(describeRunStatus({ status: 'complete', actions: { cleanup: true }, worktree: { state: 'external' } }))
      .toEqual({ label: 'Complete', tone: 'done', primaryAction: null, needsOwner: false });
    expect(describeRunStatus({ status: 'complete', actions: { cleanup: true }, worktree: { state: 'removal_blocked' } }).primaryAction).toBe('cleanup');
  });
  it.each([
    ['pending', 'Starting', 'neutral', null, false], ['running', 'Running', 'active', null, false],
    ['needs_input', 'Needs your input', 'waiting', 'answer', true],
    ['limit_paused', 'Paused at its limit', 'waiting', 'continue', true],
    ['awaiting_approval', 'Waiting for your approval', 'waiting', 'approve', true],
    ['interrupted', 'Interrupted', 'waiting', 'resume', true],
    ['stopped', 'Stopped', 'neutral', 'resume', false], ['error', 'Failed', 'danger', 'resume', true],
    ['complete', 'Complete', 'done', 'cleanup', false],
  ])('%s description, offered action and whether it needs the owner', (status, label, tone, action, needsOwner) => {
    expect(describeRunStatus({ status, actions: action ? { [action]: true } : {} }))
      .toEqual({ label, tone, primaryAction: action, needsOwner });
    if (action) expect(describeRunStatus({ status, actions: {} }).primaryAction).toBeNull();
  });
  it('rejects unknown and malformed statuses', () => {
    expect(() => describeRunStatus({ status: 'mystery', actions: {} })).toThrow(/status/);
    expect(() => describeRunStatus(null)).toThrow(/run/);
  });
});

describe('describeNextCheck', () => {
  const next = (checks) => describeNextCheck({ progress: { phases: [{ position: 1 }] }, checks: { everyPhases: 3, verifyRepairs: true, builtSinceCheck: 0, nextKind: 'planned', ...checks } });
  it('says after how many more phases the next check comes', () => {
    expect(next()).toBe('Next check after 3 more phases');
    expect(next({ builtSinceCheck: 2 })).toBe('Next check after 1 more phase');
  });
  it('says so when enough phases are built for it', () => {
    for (const builtSinceCheck of [3, 5]) expect(next({ builtSinceCheck })).toBe('Next check when this pass ends');
  });
  it('names the final check', () => { expect(next({ nextKind: 'final' })).toBe('Next check is the final one, after the last phase'); });
  it('claims no last phase while no phases are known', () => {
    for (const progress of [null, { phases: null }, { phases: [] }]) {
      expect(describeNextCheck({ progress, checks: { everyPhases: 3, verifyRepairs: true, builtSinceCheck: 0, nextKind: 'final' } })).toBe('No phases known, so the only check is the final one');
    }
  });
  it('says nothing without planned checks or once the run has ended', () => {
    expect(next({ nextKind: null })).toBeNull();
    expect(describeNextCheck({})).toBeNull();
  });
  it('rejects a kind it does not know', () => { expect(() => next({ nextKind: 'later' })).toThrow(/nextKind/); });
});

describe('describeStepState', () => {
  it.each([
    ['complete', false, 'done'], ['limit_accepted', false, 'done'], ['limit_accepted', true, 'done'], ['failed', true, 'failed'], ['stopped', true, 'stopped'],
    ['running', true, 'current'], ['launching', true, 'current'],
    ['needs_input', true, 'current'], ['awaiting_approval', true, 'current'],
    ['limit_reached', true, 'current'], ['interrupted', true, 'current'],
    ['running', false, 'pending'], ['pending', true, 'pending'],
  ])('%s, current=%s yields %s', (status, isCurrent, state) => {
    expect(describeStepState({ status }, { isCurrent })).toEqual({ state });
  });
  it('rejects malformed inputs', () => {
    expect(() => describeStepState(null, { isCurrent: true })).toThrow(/step/);
    expect(() => describeStepState({ status: 'running' }, {})).toThrow(/isCurrent/);
  });
});

describe('describeStepProgress', () => {
  const once = { mode: 'once' };
  const passes = { mode: 'until_complete', max: 5 };
  const loop = { mode: 'loop_back', max: 12, toStepIndex: 1 };
  it.each([
    [{ status: 'pending', repeat: once, iteration: 0, roundsCompleted: 0 }, 'Not started', null],
    [{ status: 'launching', repeat: once, iteration: 0, roundsCompleted: 0 }, 'Starting', null],
    [{ status: 'running', repeat: once, iteration: 1, roundsCompleted: 0 }, 'Running', null],
    [{ status: 'needs_input', repeat: once, iteration: 1, roundsCompleted: 0 }, 'Needs your input', null],
    [{ status: 'awaiting_approval', repeat: once, iteration: 1, roundsCompleted: 0 }, 'Waiting for your approval', null],
    [{ status: 'complete', repeat: once, iteration: 1, roundsCompleted: 0 }, 'Done', null],
    [{ status: 'failed', repeat: once, iteration: 1, roundsCompleted: 0 }, 'Failed', null],
    [{ status: 'stopped', repeat: once, iteration: 1, roundsCompleted: 0 }, 'Stopped', null],
    [{ status: 'interrupted', repeat: once, iteration: 1, roundsCompleted: 0 }, 'Interrupted', null],
    [{ status: 'pending', repeat: passes, iteration: 0, roundsCompleted: 0 }, 'Not started', 'up to 5 passes'],
    [{ status: 'running', repeat: passes, iteration: 2, roundsCompleted: 0 }, 'Running', 'pass 2 of 5'],
    [{ status: 'complete', repeat: passes, iteration: 1, roundsCompleted: 0 }, 'Done', '1 pass'],
    [{ status: 'complete', repeat: passes, iteration: 3, roundsCompleted: 0 }, 'Done', '3 passes'],
    [{ status: 'limit_reached', repeat: passes, iteration: 5, roundsCompleted: 0 }, 'Paused at its limit', 'pass 5 of 5'],
    [{ status: 'running', repeat: passes, iteration: 6, roundsCompleted: 0, extraRounds: 1 }, 'Running', 'pass 6 of 6'],
    [{ status: 'limit_accepted', repeat: passes, iteration: 5, roundsCompleted: 0 }, 'Stopped at its limit; you continued', '5 passes'],
    [{ status: 'running', repeat: loop, iteration: 1, roundsCompleted: 3 }, 'Running', 'round 4 of 12'],
    [{ status: 'complete', repeat: loop, iteration: 1, roundsCompleted: 0 }, 'Done', '1 round'],
    [{ status: 'limit_reached', repeat: loop, iteration: 1, roundsCompleted: 11 }, 'Paused at its limit', 'round 12 of 12'],
    [{ status: 'limit_reached', repeat: loop, iteration: 1, roundsCompleted: 11, extraRounds: 1 }, 'Paused at its limit', 'round 12 of 13'],
    [{ status: 'limit_accepted', repeat: loop, iteration: 1, roundsCompleted: 11 }, 'Stopped at its limit; you continued', '12 rounds'],
  ])('%j reads %s (%s)', (step, label, detail) => {
    expect(describeStepProgress(step)).toEqual({ label, detail });
  });
  it('rejects a status it has no words for, and malformed steps', () => {
    expect(() => describeStepProgress({ status: 'mystery', repeat: once, iteration: 0, roundsCompleted: 0 })).toThrow(/status mystery/);
    expect(() => describeStepProgress(null)).toThrow(/step/);
    expect(() => describeStepProgress({ status: 'running', iteration: 0, roundsCompleted: 0 })).toThrow(/repeat/);
    expect(() => describeStepProgress({ status: 'running', repeat: passes, iteration: -1, roundsCompleted: 0 })).toThrow(/iteration/);
    expect(() => describeStepProgress({ status: 'running', repeat: loop, iteration: 1, roundsCompleted: 'x' })).toThrow(/roundsCompleted/);
  });
});

describe('describeStepDuration', () => {
  const at = seconds => new Date(Date.UTC(2026, 10, 19, 10, 0, 0) + seconds * 1000).toISOString();
  const now = seconds => Date.UTC(2026, 10, 19, 10, 0, 0) + seconds * 1000;
  const step = (overrides = {}) => ({ status: 'complete', elapsedMs: 252000, startedAt: null, ...overrides });

  it.each([
    [400, 'under 1s'], [1000, '1s'], [59900, '59s'], [60000, '1m 0s'], [252000, '4m 12s'], [3599000, '59m 59s'], [3600000, '1h 0m'], [3900000, '1h 5m'], [90000000, '25h 0m'],
  ])('says a finished step that worked %s milliseconds took %s', (elapsedMs, words) => {
    expect(describeStepDuration(step({ elapsedMs }), now(0))).toEqual({ words, live: false });
  });

  it('says nothing for a non-working step with no time kept', () => {
    expect(describeStepDuration(step({ elapsedMs: 0 }), now(0))).toBeNull();
    expect(describeStepDuration(step({ status: 'pending', elapsedMs: 0 }), now(0))).toBeNull();
  });

  it.each(['complete', 'limit_accepted', 'pending', 'needs_input', 'awaiting_approval', 'limit_reached', 'failed', 'stopped', 'interrupted'])(
    'shows the accumulated working time for a %s step that has worked before',
    (status) => {
      expect(describeStepDuration(step({ status }), now(99999))).toEqual({ words: '4m 12s', live: false });
    },
  );

  it.each(['launching', 'running'])(
    'counts live from startedAt on top of accumulated elapsedMs while a step is %s',
    (status) => {
      expect(describeStepDuration(step({ status, elapsedMs: 60000, startedAt: at(10) }), now(75))).toEqual({ words: '2m 5s', live: true });
    },
  );

  it('never counts backwards when this device\'s clock is behind the backend\'s', () => {
    expect(describeStepDuration(step({ status: 'running', elapsedMs: 0, startedAt: at(10) }), now(5))).toEqual({ words: 'under 1s', live: true });
    expect(describeStepDuration(step({ status: 'running', elapsedMs: 60000, startedAt: at(10) }), now(5))).toEqual({ words: '1m 0s', live: true });
  });

  it('falls back to settled elapsedMs (or null) when a working step has no startedAt', () => {
    expect(describeStepDuration(step({ status: 'running', elapsedMs: 9000, startedAt: null }), now(100))).toEqual({ words: '9s', live: false });
    expect(describeStepDuration(step({ status: 'running', elapsedMs: 0, startedAt: null }), now(100))).toBeNull();
  });

  it.each([
    ['a step that is not an object', null, 0, 'step duration: step must be an object'],
    ['an unknown status', step({ status: 'weird' }), 0, 'step duration: status weird is unknown'],
    ['a missing time', step({ elapsedMs: undefined }), 0, 'step duration: elapsedMs must be an integer ≥ 0'],
    ['a time that is null', step({ elapsedMs: null }), 0, 'step duration: elapsedMs must be an integer ≥ 0'],
    ['a negative time', step({ elapsedMs: -1 }), 0, 'step duration: elapsedMs must be an integer ≥ 0'],
    ['a time that is not whole', step({ elapsedMs: 1.5 }), 0, 'step duration: elapsedMs must be an integer ≥ 0'],
    ['a time as text', step({ elapsedMs: '252000' }), 0, 'step duration: elapsedMs must be an integer ≥ 0'],
    ['a malformed startedAt', step({ startedAt: 'yesterday' }), 0, 'step duration: startedAt must be a timestamp or null'],
    ['a time now that is not a number', step(), 'now', 'step duration: now must be a time in milliseconds'],
  ])('throws on %s', (_label, value, time, message) => {
    expect(() => describeStepDuration(value, time)).toThrow(message);
  });
});

describe('describeRunDuration', () => {
  const at = seconds => new Date(Date.UTC(2026, 10, 19, 10, 0, 0) + seconds * 1000).toISOString();
  const now = seconds => Date.UTC(2026, 10, 19, 10, 0, 0) + seconds * 1000;
  const run = (overrides = {}) => ({ status: 'running', createdAt: at(0), updatedAt: at(30), finishedAt: null, ...overrides });

  it('counts a run that is not over from its start to now, and says it is still counting', () => {
    expect(describeRunDuration(run(), now(725))).toEqual({ words: '12m 5s', live: true });
    expect(describeRunDuration(run({ status: 'needs_input' }), now(3900))).toEqual({ words: '1h 5m', live: true });
  });

  it('gives a finished run the time from its start to its end, whatever the time is now', () => {
    for (const status of ['complete', 'stopped', 'error']) {
      expect(describeRunDuration(run({ status, finishedAt: at(252) }), now(99999))).toEqual({ words: '4m 12s', live: false });
    }
  });

  it('stops counting an interrupted run at its last change: nothing is working in it', () => {
    expect(describeRunDuration(run({ status: 'interrupted', updatedAt: at(90) }), now(99999))).toEqual({ words: '1m 30s', live: false });
  });

  it('shows nothing negative when this device\'s clock is behind the backend\'s', () => {
    expect(describeRunDuration(run(), now(-3))).toEqual({ words: 'under 1s', live: true });
  });

  it.each([
    ['a run that is not an object', null, 0, 'run duration: run must be an object'],
    ['a status that is not a name', run({ status: '' }), 0, 'run duration: status must be a nonempty string'],
    ['a missing start', run({ createdAt: null }), 0, 'run duration: createdAt must be a timestamp'],
    ['a last change that is not a time', run({ updatedAt: 'yesterday' }), 0, 'run duration: updatedAt must be a timestamp'],
    ['a missing end field', run({ finishedAt: undefined }), 0, 'run duration: finishedAt must be a timestamp or null'],
    ['an end before the start', run({ status: 'complete', finishedAt: at(-1) }), 0, 'run duration: the run ends before it starts'],
    ['a last change before the start', run({ status: 'interrupted', updatedAt: at(-1) }), 0, 'run duration: the run ends before it starts'],
    ['a time now that is not a number', run(), 'now', 'run duration: now must be a time in milliseconds'],
  ])('throws on %s', (_label, value, time, message) => {
    expect(() => describeRunDuration(value, time)).toThrow(message);
  });
});

it('totals recorded intervals per attempt, with owner, handoff and unobserved time separate', async () => {
  const { describeAuditIntervals } = await import('../pipelineRunStatus');
  const events = ['step_running','prompt_submitted','work_observed','observation_unavailable',
    'observation_restored','needs_input','input_received','work_observed','disposition_requested','signal_accepted','step_complete']
    .map((kind,index)=>({kind,attempt:1,createdAt:new Date(1000 * index).toISOString()}));
  events.push({kind:'step_running',attempt:2,createdAt:new Date(60000).toISOString()});
  expect(describeAuditIntervals(events)).toEqual([
    {attempt:1,words:'Launch 1s · Work observed 2s · Owner wait 1s · Handoff 2s · Unclassified 4s'},
    {attempt:2,words:'No closed interval yet'},
  ]);
});

it('counts the time from a terminal reopened by CodeDeck to its prompt as launch time, as for a Resume', async () => {
  const { describeAuditIntervals } = await import('../pipelineRunStatus');
  expect(describeAuditIntervals([
    { kind: 'terminal_reopened', attempt: 2, createdAt: new Date(0).toISOString() },
    { kind: 'prompt_submitted', attempt: 2, createdAt: new Date(4000).toISOString() },
  ])).toEqual([{ attempt: 2, words: 'Launch 4s' }]);
});

describe('describeLimitPause', () => {
  it('names the capped step, its cap, any grant, and the round or pass wording', () => {
    const paused = (step, extra = {}) => ({
      id: 'run-1', status: 'limit_paused', currentStepIndex: 1,
      steps: [
        { index: 0, name: 'Develop', repeat: { mode: 'once' }, status: 'pending', roundsCompleted: 0, extraRounds: 0 },
        { index: 1, name: 'Test', repeat: { mode: 'loop_back', toStepIndex: 0, max: 8 }, status: 'limit_reached', roundsCompleted: 7, extraRounds: 0, ...step },
      ],
      ...extra,
    });
    expect(describeLimitPause(paused())).toMatchObject({
      stepIndex: 1, stepName: 'Test', repeatMode: 'loop_back', maxRounds: 8, extraRounds: 0, roundsCompleted: 7,
      actionLabel: 'Run one more round',
    });
    expect(describeLimitPause(paused({ extraRounds: 1 })).extraRounds).toBe(1);
    const pass = paused({ repeat: { mode: 'until_complete', max: 3 }, roundsCompleted: 0, iteration: 3 });
    expect(describeLimitPause(pass)).toMatchObject({ repeatMode: 'until_complete', actionLabel: 'Run one more pass' });
    expect(describeLimitPause({ ...paused(), status: 'running' })).toBeNull();
  });
});

describe('describeLimitPause for a phase budget', () => {
  const budget = { position: 2, number: 2, title: 'Phase 2', startRound: 4, granted: 0, allowance: 3, used: 3 };
  const paused = step => ({
    id: 'run-1', status: 'limit_paused', currentStepIndex: 1,
    steps: [
      { index: 0, name: 'Develop', repeat: { mode: 'once' }, status: 'pending', roundsCompleted: 0, extraRounds: 0 },
      { index: 1, name: 'Test', repeat: { mode: 'loop_back', toStepIndex: 0, max: 40, roundsPerPhase: 3 }, status: 'limit_reached', roundsCompleted: 6, extraRounds: 0,
        phaseBudgetState: 'applied', phaseBudget: budget, limit: 'phase', ...step },
    ],
  });

  it('says which phase used its rounds, offers that many more and binds the grant to the phase', () => {
    expect(describeLimitPause(paused())).toMatchObject({
      limit: 'phase', actionLabel: 'Run 3 more rounds',
      words: 'Test paused: Phase 2 used its 3 rounds.',
      grant: { stepIndex: 1, roundsCompleted: 6, extraRounds: 0, phaseGranted: 0 },
    });
    expect(describeLimitPause(paused({ phaseBudget: { ...budget, granted: 3, allowance: 6 } })).words).toBe('Test paused: Phase 2 used its 6 rounds (3 granted).');
  });

  it('names the overall limit of a phased loop and grants one round without a phase grant', () => {
    const pause = describeLimitPause(paused({ limit: 'overall', roundsCompleted: 39, extraRounds: 0 }));
    expect(pause).toMatchObject({ limit: 'overall', actionLabel: 'Run one more round', words: 'Test paused at the overall limit of 40 rounds.' });
    expect(pause.grant).toEqual({ stepIndex: 1, roundsCompleted: 39, extraRounds: 0 });
  });

  it('explains an upgrade without promising the old grant size or changing the grant token', () => {
    const run = paused({ phaseBudget: { ...budget, position: 0, number: 0, title: 'Final checks', granted: 3 } });
    run.limitPause = { upgradeOnResume: true };
    expect(describeLimitPause(run)).toMatchObject({
      words: 'Test paused during Final checks under the previous limits.',
      actionLabel: 'Resume with updated limits',
      grant: { stepIndex: 1, roundsCompleted: 6, extraRounds: 0, phaseGranted: 3 },
    });
  });

  it('keeps the words of a loop without a phase budget', () => {
    const pause = describeLimitPause(paused({ repeat: { mode: 'loop_back', toStepIndex: 0, max: 8 }, phaseBudgetState: 'off', phaseBudget: null, limit: 'overall', roundsCompleted: 7, extraRounds: 1 }));
    expect(pause.words).toBe('Test paused at its limit: 9 rounds used of 8 allowed + 1 granted.');
    expect(pause.grant).toEqual({ stepIndex: 1, roundsCompleted: 7, extraRounds: 1 });
  });
});

describe('describeStepProgress for a phase budget', () => {
  const step = extra => ({ status: 'running', iteration: 1, roundsCompleted: 9, extraRounds: 0,
    repeat: { mode: 'loop_back', toStepIndex: 0, max: 40, roundsPerPhase: 3 }, phaseBudgetState: 'applied',
    phaseBudget: { position: 2, number: 2, title: 'Phase 2', startRound: 9, granted: 0, allowance: 3, used: 1 }, limit: null, ...extra });

  it('counts the round in its phase and in all while the budget applies', () => {
    expect(describeStepProgress(step()).detail).toBe('round 1 of 3 in Phase 2 · 10 of 40 overall');
  });

  it('shows only the overall round count once Final checks no longer has a phase cap', () => {
    const repeat = { ...step().repeat, noProgressRounds: 4 };
    expect(describeStepProgress(step({ repeat, phaseBudget: null })).detail).toBe('round 10 of 40');
  });

  it('counts rounds as before without a budget, and says why a phased loop has none', () => {
    expect(describeStepProgress(step({ phaseBudgetState: 'off', phaseBudget: null })).detail).toBe('round 10 of 40');
    expect(describeStepProgress(step({ phaseBudget: null })).detail).toBe('round 10 of 40');
    expect(describeStepProgress(step({ phaseBudgetState: 'no_plan' })).detail).toBe('round 10 of 40 · no phased plan, so no phase budget');
    expect(describeStepProgress(step({ phaseBudgetState: 'unreadable' })).detail).toBe('round 10 of 40 · plan unreadable, so no phase budget');
  });
});

describe('describeRunCompletion', () => {
  const steps = [
    { status: 'complete' },
    { status: 'complete' },
    { status: 'limit_accepted' },
  ];
  it('marks a complete run with an accepted limit as ended at its limit', () => {
    expect(describeRunCompletion({ status: 'complete', steps })).toEqual({ endedAtLimit: true, successfulSteps: 2, totalSteps: 3 });
  });
  it('keeps a verified run as complete with every step counted', () => {
    expect(describeRunCompletion({ status: 'complete', steps: [{ status: 'complete' }, { status: 'complete' }] }))
      .toEqual({ endedAtLimit: false, successfulSteps: 2, totalSteps: 2 });
  });
  it('rejects malformed runs', () => {
    expect(() => describeRunCompletion(null)).toThrow(/run/);
    expect(() => describeRunCompletion({ status: 'complete' })).toThrow(/steps/);
  });
});

describe('describeRunStatus for an accepted limit', () => {
  const accepted = {
    status: 'complete',
    actions: { cleanup: true },
    steps: [{ status: 'complete' }, { status: 'limit_accepted' }],
  };
  it('shows Ended at limit without the green completion tone', () => {
    expect(describeRunStatus(accepted)).toEqual({ label: 'Ended at limit', tone: 'neutral', primaryAction: 'cleanup', needsOwner: false });
  });
  it('keeps a verified run green', () => {
    expect(describeRunStatus({ status: 'complete', actions: { cleanup: true }, steps: [{ status: 'complete' }] }).label).toBe('Complete');
  });
});

describe('describeContinueToast', () => {
  const run = repeat => ({ workflowName: 'Feature build', steps: [{ repeat: { mode: 'once' } }, { repeat, extraRounds: 1 }] });
  it('names the rounds a phase grant started', () => {
    expect(describeContinueToast(run({ mode: 'loop_back', toStepIndex: 0, max: 40, roundsPerPhase: 3 }), { stepIndex: 1, roundsCompleted: 5, extraRounds: 0, phaseGranted: 0 }))
      .toBe('Feature build started 3 more rounds');
  });
  it('announces an upgrade without promising a phase extension', () => {
    expect(describeContinueToast(run({ mode: 'loop_back', max: 40, roundsPerPhase: 3 }), { stepIndex: 1, phaseGranted: 0 }, true))
      .toBe('Feature build resumed with updated limits');
  });
  it('names one round or one pass otherwise', () => {
    expect(describeContinueToast(run({ mode: 'loop_back', toStepIndex: 0, max: 8 }), { stepIndex: 1, roundsCompleted: 7, extraRounds: 0 })).toBe('Feature build started one more round');
    expect(describeContinueToast(run({ mode: 'until_complete', max: 3 }), undefined)).toBe('Feature build started one more pass');
    expect(describeContinueToast({ steps: [] }, undefined)).toBe('Workflow started one more round');
  });
});

it.each([
  ['Design review required','Design review required'],
  ['Verification and rework budget reached','Budget decision required'],
])('shows the owner why the workflow paused for %s', (prefix, label) => {
  const detail = prefix + '. Review findings before Resume.';
  const run = {status:'stopped', stopReason:'no_progress', currentStepIndex:0, steps:[{status:'stopped',detail}], actions:{resume:true}};
  expect(verificationStopDetail(run)).toBe(detail);
  expect(describeRunStatus(run)).toMatchObject({label,primaryAction:'resume',needsOwner:true});
  expect(verificationStopDetail({...run,steps:[{detail:'Something unrelated'}]})).toBeNull();
});
