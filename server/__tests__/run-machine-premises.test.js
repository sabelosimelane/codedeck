import { describe, expect, it } from 'vitest';
import { applyEvent, computeActions } from '../pipelines/run-machine.js';

// Workflow pipelines spec §§5, 8.6–8.9, 8.13. These fixtures represent events
// the engine observes. They do not use its transition or eligibility helpers.
const at = seconds => new Date(Date.UTC(2026, 11, 26, 0, 0, seconds)).toISOString();
const request = { questions: 'Which build?', truncated: false };
const once = { mode: 'once' };
const capped = { mode: 'until_complete', max: 3 };

function pending(...repeats) {
  return {
    status: 'pending', worktreeState: 'present', currentStepIndex: 0,
    finishedAt: null, inputRequest: null, stopReason: null, error: null,
    definition: { steps: repeats.map(repeat => ({ repeat })) },
    steps: repeats.map(() => ({
      status: 'pending', sessionId: null, priorSessionIds: [], startedAt: null, finishedAt: null,
      attempt: 0, iteration: 0, roundsCompleted: 0, extraRounds: 0, elapsedMs: 0,
    })),
  };
}

function send(run, type, second, fields = {}) {
  const before = structuredClone(run);
  try {
    return applyEvent(run, { type, at: at(second), ...fields });
  } finally {
    expect(run).toStrictEqual(before);
  }
}

function working(repeat = capped, approval = false) {
  const initial = pending(repeat);
  initial.definition.steps[0].approval = approval;
  const launched = send(initial, 'start', 0);
  launched.steps[0].sessionId = 'terminal-1';
  return send(launched, 'step_running', 1);
}

// An output signal only changes the run that is actively waiting for it.
// input_received is also used by the engine when a launch dialog clears,
// even though only a genuine agent question gives the owner Answer.
const productive = working();
const waiting = send(productive, 'needs_input', 2, { inputRequest: request });
const dialog = send(send(pending(capped), 'start', 0), 'needs_input', 2, { inputRequest: null });
const paused = send(productive, 'limit_reached', 2);
const approval = send(working(once, true), 'approval_requested', 2);
const complete = send(productive, 'step_complete', 2);
const interrupted = {
  ...productive, status: 'interrupted', steps: [{ ...productive.steps[0], status: 'interrupted' }],
};
const ownerStates = [
  ['pending', pending(capped), ['stop']],
  ['launching', send(pending(capped), 'start', 0), ['stop']],
  ['working', productive, ['stop']],
  ['launch dialog', dialog, ['stop']],
  ['question', waiting, ['stop', 'answer']],
  ['approval', approval, ['stop', 'approve', 'sendBack']],
  ['limit', paused, ['stop', 'continue']],
  ['interrupted', interrupted, ['stop', 'resume', 'cleanup']],
  ['stopped', send(waiting, 'stop', 3), ['resume', 'cleanup']],
  ['failed', send(waiting, 'error', 3, { error: 'agent exited' }), ['resume', 'cleanup']],
  ['completed', complete, ['cleanup']],
];
const actions = {
  stop: ['stop', 'stopped'], answer: ['input_received', 'running'], approve: ['approve', 'complete'],
  sendBack: ['send_back', 'running'], resume: ['resume', 'running'], continue: ['continue', 'running'],
  finish: ['finish_open', 'complete'],
};

describe.each(ownerStates)('%s ownership', (_label, state, allowed) => {
  it.each(['present', 'external', 'not_created', 'released', 'removal_blocked', 'removed'])(
    'exposes only actions permitted with worktree %s', worktreeState => {
      const expected = allowed.filter(action => {
        if (action === 'resume') return ['present', 'external', 'not_created'].includes(worktreeState);
        if (action === 'cleanup') return !['removed', 'released'].includes(worktreeState);
        return true;
      });
      const flags = computeActions({ ...state, worktreeState });
      expect(Object.keys(flags).filter(key => flags[key]).sort()).toEqual(expected.sort());
    },
  );

  it.each(Object.keys(actions))('accepts or rejects %s and expires the request on exit', action => {
    const [type, status] = actions[action];
    const act = () => send(state, type, 10, { newTerminal: true });
    if (!allowed.includes(action) && !(action === 'answer' && state === dialog)) {
      expect(act).toThrow(/illegal transition/);
    } else {
      expect(act()).toMatchObject({ status, inputRequest: null });
    }
  });
});

describe('retry histories', () => {
  const paths = ['stop', 'error', 'send_back'].flatMap(exit =>
    [true, false].flatMap(newTerminal => [false, true].map(answer => ({ exit, newTerminal, answer }))));
  it.each(paths)('$exit, new terminal $newTerminal, answered beforehand $answer', ({ exit, newTerminal, answer }) => {
    let run = working(once, exit === 'send_back');
    if (answer) {
      run = send(run, 'needs_input', 2, { inputRequest: request });
      run = send(run, 'input_received', 102);
    }
    const end = answer ? 105 : 5;
    const gate = exit === 'send_back' ? 'approval_requested' : exit;
    run = send(run, gate, end, gate === 'error' ? { error: 'terminal exited' } : {});
    run = send(run, exit === 'send_back' ? exit : 'resume', end + 200, { newTerminal });
    expect(run).toMatchObject({ status: 'running', currentStepIndex: 0, error: null, finishedAt: null, stopReason: null });
    expect(run.steps[0]).toMatchObject({
      status: 'launching', attempt: 2, iteration: 0, elapsedMs: 5000,
      sessionId: newTerminal ? null : 'terminal-1',
      priorSessionIds: newTerminal ? ['terminal-1'] : [],
    });
    run = send(run, 'step_running', end + 201);
    const done = exit === 'send_back'
      ? send(send(run, 'approval_requested', end + 204), 'approve', end + 205)
      : send(run, 'step_complete', end + 204);
    expect(done.status).toBe('complete');
    expect(done.steps[0].elapsedMs).toBe(9000);
    expect(() => send(done, 'step_complete', end + 205)).toThrow(/illegal transition/);
  });
});

describe('loop boundaries', () => {
  const cases = [1, 2, 3, 4].flatMap(last =>
    Array.from({ length: last }, (_, target) => ({ last, target })));
  it.each(cases)('only reopens steps $target through $last on a loop or a granted round', ({ last, target }) => {
    const repeat = { mode: 'loop_back', max: 2, toStepIndex: target };
    let run = pending(...Array(last).fill(once), repeat, once);
    const traverse = (start, offset = 0) => {
      for (let i = start; i <= last; i++) {
        const time = offset + i * 3;
        run = send(run, 'start', time);
        run.steps[i].sessionId = 's' + i;
        run = send(run, 'step_running', time + 1);
        if (i < last) run = send(run, 'step_complete', time + 2);
      }
    };
    traverse(0);
    const prefix = run.steps.slice(0, target);
    const suffix = run.steps.at(-1);
    for (const round of [1, 2]) {
      const atLimit = round === repeat.max;
      run = atLimit
        ? send(send(run, 'limit_reached', 40, { limit: 'overall' }), 'continue', 41)
        : send(run, 'loop_back', 20, { toStepIndex: target });
      expect(run.currentStepIndex).toBe(target);
      expect(run.steps.slice(0, target)).toEqual(prefix);
      expect(run.steps.at(-1)).toEqual(suffix);
      for (let i = target; i <= last; i++) {
        expect(run.steps[i]).toMatchObject({
          status: 'pending', sessionId: 's' + i, iteration: 0, attempt: round,
          roundsCompleted: i === last ? round : 0, extraRounds: atLimit && i === last ? 1 : 0,
        });
      }
      traverse(target, round * 21);
    }
    expect(send(run, 'step_complete', 60).currentStepIndex).toBe(last + 1);
  });
});

describe('a Continue grant cannot exceed the saved pass or round ceilings', () => {
  it('allows pass 100 exactly once per pause', () => {
    const limit = send(working({ ...capped, max: 99 }), 'limit_reached', 2);
    const granted = send(limit, 'continue', 3);
    expect(granted.steps[0]).toMatchObject({ iteration: 99, extraRounds: 1 });
    expect(() => send(granted, 'continue', 4)).toThrow(/illegal transition/);
  });

  it.each([1, 50, 99, 100])('enforces the pass ceiling from a saved maximum of %i', max => {
    const run = working({ ...capped, max });
    run.steps[0].extraRounds = 100 - max;
    const limit = send(run, 'limit_reached', 2);
    expect(() => send(limit, 'continue', 3)).toThrow(/100/);
  });

  it.each(['phase', 'overall'])('protects the %s grant ceiling', limit => {
    const repeat = { mode: 'loop_back', max: 100, roundsPerPhase: 5, toStepIndex: 0 };
    const run = pending(once, repeat);
    run.status = 'running';
    run.currentStepIndex = 1;
    run.steps[0].status = 'complete';
    Object.assign(run.steps[1], { ...productive.steps[0], extraRounds: 100, roundsCompleted: 199 });
    const phaseBudget = { position: 1, number: 1, title: 'Build', startRound: 95, granted: 100 };
    const limitRun = send(run, 'limit_reached', 2, { limit, phaseBudget });
    expect(() => send(limitRun, 'continue', 3)).toThrow(/100/);
  });
});

it.each([['constructor'], ['toString'], ['__proto__'], [['start']], [['step_complete']]])(
  'rejects undeclared or non-string event type %j without dispatch', type => {
    expect(() => send(type[0] === 'start' ? pending(capped) : productive, type, 3)).toThrow(/unknown event/);
  },
);

describe('handoffs require their own predecessor and consume it once', () => {
  const live = working();
  live.steps[0].iteration = 2;
  const queued = structuredClone(live);
  Object.assign(queued.definition.steps[0], { agent: { id: 'A' }, nextAgent: { id: 'B' } });
  const lost = send(live, 'stop', 3, { reason: 'terminal' });
  const checks = send(live, 'stop', 3, { reason: 'no_progress', ownerChecks: ['review'] });
  it.each([
    ['pass_limit', live, { max: 5 }, { status: 'running', attempt: 1, iteration: 2 }],
    ['limit_cleared', paused, {}, { status: 'complete', attempt: 1, elapsedMs: 2000 }],
    ['terminal_reopened', lost, { newTerminal: true }, { status: 'launching', attempt: 2, sessionId: null, priorSessionIds: ['terminal-1'] }],
    ['owner_checks_settled', checks, {}, { status: 'complete', attempt: 1, elapsedMs: 3000 }],
    ['agent_restarted', live, {}, { status: 'launching', attempt: 2, iteration: 0, sessionId: 'terminal-1' }],
    ['agent_switched', queued, {}, { status: 'launching', attempt: 2, sessionId: null, iteration: 2, elapsedMs: 5000 }],
    ['quota_takeover', live, { pass: 2 }, { status: 'launching', attempt: 2, iteration: 1, quotaRestartPending: true, elapsedMs: 5000 }],
  ])('%s preserves completed work and refuses replay', (type, state, fields, result) => {
    for (const blocked of [pending(capped), waiting, approval, complete]) {
      expect(() => send(blocked, type, 4, fields)).toThrow(/illegal transition/);
    }
    const next = send(state, type, 5, fields);
    expect(next.steps[0]).toMatchObject(result);
    if (type === 'agent_switched') expect(next.definition.steps[0].agent.id).toBe('B');
    if (type === 'pass_limit') expect(next.definition.steps[0].repeat.max).toBe(5);
    expect(() => send(next, type, 6, fields)).toThrow(/illegal transition|pass_limit/);
  });
  it.each([undefined, '1', 1.5, 0, -1, Number.MAX_SAFE_INTEGER + 1])('a matching malformed pass %j cannot authorize takeover', pass => {
    const corrupt = structuredClone(live);
    corrupt.steps[0].iteration = pass;
    expect(() => send(corrupt, 'quota_takeover', 5, { pass })).toThrow(/pass/);
  });
});
