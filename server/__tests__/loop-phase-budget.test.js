import { describe, expect, it } from 'vitest';
import { loopLimitReached, phaseBudgetProblem, settlePhaseBudget, validateWorkflowBody } from '../../shared/pipeline-definitions.mjs';

const node = (name, repeat = { mode: 'once' }) => ({ name, role: 'Developer', prompt: 'do {input}', repeat });
const workflow = (...nodes) => ({ name: 'Feature', agentsDecide: false, nodes });
const fields = errors => errors.map(error => error.field);
const loopWith = extra => workflow(node('Develop'), node('Test', { mode: 'loop_back', to: 'Develop', max: 12, ...extra }));

describe('validateWorkflowBody: rounds per phase', () => {
  it('accepts a loop without rounds per phase, and with 1 or 10', () => {
    expect(validateWorkflowBody(loopWith({}))).toEqual([]);
    expect(validateWorkflowBody(loopWith({ roundsPerPhase: 1 }))).toEqual([]);
    expect(validateWorkflowBody(loopWith({ roundsPerPhase: 10 }))).toEqual([]);
  });

  it.each([0, 11, 2.5, '3', null])('rejects %s rounds per phase on its own field', (roundsPerPhase) => {
    expect(validateWorkflowBody(loopWith({ roundsPerPhase }))).toEqual([
      { field: 'nodes[1].repeat.roundsPerPhase', message: 'Use a whole number from 1 to 10' },
    ]);
  });

  it('rejects an overall ceiling below the rounds of one phase', () => {
    expect(validateWorkflowBody(loopWith({ roundsPerPhase: 5, max: 4 }))).toEqual([
      { field: 'nodes[1].repeat.max', message: 'Allow at least the 5 rounds of one phase' },
    ]);
    expect(validateWorkflowBody(loopWith({ roundsPerPhase: 5, max: 5 }))).toEqual([]);
  });

  it('rejects rounds per phase on a step that does not loop back', () => {
    expect(fields(validateWorkflowBody(workflow(node('Develop', { mode: 'until_complete', max: 3, roundsPerPhase: 3 })))))
      .toEqual(['nodes[0].repeat.roundsPerPhase']);
    expect(fields(validateWorkflowBody(workflow(node('Develop', { mode: 'once', roundsPerPhase: 3 })))))
      .toEqual(['nodes[0].repeat.roundsPerPhase']);
  });
});

const budget = (over = {}) => ({ position: 1, number: 1, title: 'Build', startRound: 0, granted: 0, ...over });

describe('phaseBudgetProblem', () => {
  it('accepts null and a whole budget, including Final checks', () => {
    expect(phaseBudgetProblem(null)).toBeNull();
    expect(phaseBudgetProblem(budget())).toBeNull();
    expect(phaseBudgetProblem(budget({ position: 0, number: 0, title: 'Final checks' }))).toBeNull();
  });

  it.each([
    ['position', -1], ['position', 1.5], ['number', -1], ['number', '1'],
    ['title', 7], ['title', 'x'.repeat(121)], ['startRound', -1], ['startRound', null],
    ['granted', -1], ['granted', 101], ['granted', undefined],
  ])('names %s when it is %s', (field, value) => {
    expect(phaseBudgetProblem(budget({ [field]: value }))).toBe(`phaseBudget.${field}`);
  });

  it('names an unknown field, and a value that is not an object', () => {
    expect(phaseBudgetProblem({ ...budget(), extra: 1 })).toBe('phaseBudget.extra');
    expect(phaseBudgetProblem([])).toBe('phaseBudget');
    expect(phaseBudgetProblem('phase')).toBe('phaseBudget');
  });
});

describe('settlePhaseBudget', () => {
  const phase = (position, number = position, title = `Phase ${position}`) => ({ position, number, title });

  it('starts a budget at the current round for a first phase', () => {
    expect(settlePhaseBudget(null, phase(1), 4)).toEqual({ position: 1, number: 1, title: 'Phase 1', startRound: 4, granted: 0 });
  });

  it('keeps the budget and its grants while the phase is the same', () => {
    const held = { ...phase(2), startRound: 3, granted: 3 };
    expect(settlePhaseBudget(held, phase(2), 9)).toBe(held);
  });

  it('starts again after the closing round, without grants, when the phase changes in position, number or title', () => {
    // The round that just closed finished the earlier phase: the new phase starts with the next one.
    const held = { ...phase(2), startRound: 3, granted: 3 };
    expect(settlePhaseBudget(held, phase(3), 9)).toMatchObject({ position: 3, startRound: 10, granted: 0 });
    expect(settlePhaseBudget(held, phase(2, 5), 9)).toMatchObject({ number: 5, startRound: 10, granted: 0 });
    expect(settlePhaseBudget(held, phase(2, 2, 'Renamed'), 9)).toMatchObject({ title: 'Renamed', startRound: 10, granted: 0 });
  });

  it('counts every ticked plan as Final checks, starting after the round that ticked the last task', () => {
    expect(settlePhaseBudget(null, null, 6)).toEqual({ position: 0, number: 0, title: 'Final checks', startRound: 6, granted: 0 });
    expect(settlePhaseBudget({ ...phase(4), startRound: 2, granted: 0 }, null, 6)).toMatchObject({ title: 'Final checks', startRound: 7 });
  });
});

describe('loopLimitReached', () => {
  const repeat = (over = {}) => ({ mode: 'loop_back', toStepIndex: 0, max: 8, ...over });
  const step = (over = {}) => ({ roundsCompleted: 0, extraRounds: 0, phaseBudget: null, ...over });

  it('without a phase budget allows rounds up to max plus grants, as before', () => {
    expect(loopLimitReached(repeat(), step({ roundsCompleted: 6 }))).toBeNull();
    expect(loopLimitReached(repeat(), step({ roundsCompleted: 7 }))).toBe('overall');
    expect(loopLimitReached(repeat(), step({ roundsCompleted: 7, extraRounds: 1 }))).toBeNull();
  });

  it('ignores a phase budget on a step without rounds per phase', () => {
    expect(loopLimitReached(repeat(), step({ roundsCompleted: 5, phaseBudget: budget() }))).toBeNull();
  });

  it('stops a phase after its rounds, counted from the round it started', () => {
    const r = repeat({ max: 40, roundsPerPhase: 3 });
    expect(loopLimitReached(r, step({ roundsCompleted: 5, phaseBudget: budget({ startRound: 4 }) }))).toBeNull();
    expect(loopLimitReached(r, step({ roundsCompleted: 6, phaseBudget: budget({ startRound: 4 }) }))).toBe('phase');
  });

  it('lets granted rounds run on in the same phase', () => {
    const r = repeat({ max: 40, roundsPerPhase: 3 });
    expect(loopLimitReached(r, step({ roundsCompleted: 6, phaseBudget: budget({ startRound: 4, granted: 3 }) }))).toBeNull();
    expect(loopLimitReached(r, step({ roundsCompleted: 9, phaseBudget: budget({ startRound: 4, granted: 3 }) }))).toBe('phase');
  });

  it('reports the overall ceiling before the phase budget', () => {
    const r = repeat({ max: 6, roundsPerPhase: 3 });
    expect(loopLimitReached(r, step({ roundsCompleted: 5, phaseBudget: budget({ startRound: 3 }) }))).toBe('overall');
  });

  it('uses the overall ceiling alone while no phase budget is settled', () => {
    const r = repeat({ max: 6, roundsPerPhase: 3 });
    expect(loopLimitReached(r, step({ roundsCompleted: 4, phaseBudget: null }))).toBeNull();
  });
});
