import { describe, expect, it } from 'vitest';
import {
  CHECK_DEFAULTS, checksForShape, plannedCheckShape, resolveRunChecks, validateRunStartBody, validateWorkflowBody,
} from '../../shared/pipeline-definitions.mjs';

const node = (name, role, repeat = { mode: 'once' }, extra = {}) => ({ name, role, prompt: 'do {input}', repeat, ...extra });
const develop = (repeat = { mode: 'until_complete', max: 3 }, extra = {}) => node('Develop', 'Developer', repeat, extra);
const verify = (to = 'Develop', extra = {}) => node('Verify', 'Tester', { mode: 'loop_back', to, max: 5 }, extra);
const perPhase = { mode: 'loop_back', to: 'Develop', max: 5, roundsPerPhase: 2 };
const body = (nodes, checks) => ({ name: 'Feature', agentsDecide: false, nodes, ...(checks !== undefined && { checks }) });
const errorsOf = (nodes, checks) => validateWorkflowBody(body(nodes, checks));

describe('plannedCheckShape', () => {
  it('is paced when a repeating Develop is closed by a later loop to it or to an earlier step', () => {
    expect(plannedCheckShape([develop(), verify()])).toBe('paced');
    expect(plannedCheckShape([node('Plan', 'Planner'), develop(), node('Review', 'Reviewer'), verify('Plan')])).toBe('paced');
    expect(plannedCheckShape([node('Fix', 'Developer', { mode: 'until_complete', max: 3 }), verify(' fix ')])).toBe('paced');
  });

  it('is each_phase when Develop runs once and the loop has rounds per phase', () => {
    expect(plannedCheckShape([develop({ mode: 'once' }), node('Verify', 'Tester', perPhase)])).toBe('each_phase');
  });

  it.each([
    ['no step closes a loop', [develop(), node('Verify', 'Tester')]],
    ['the loop starts after Develop', [develop(), node('Review', 'Reviewer'), node('Verify', 'Tester', { mode: 'loop_back', to: 'Review', max: 5 })]],
    ['Develop runs once and the loop has no rounds per phase', [develop({ mode: 'once' }), verify()]],
    ['there is no Develop step', [node('Plan', 'Planner', { mode: 'until_complete', max: 3 }), verify('Plan')]],
    ['Develop is switched off', [node('Plan', 'Planner'), develop(undefined, { enabled: false }), verify('Plan')]],
    ['the check is switched off', [develop(), verify('Develop', { enabled: false })]],
    ['Develop itself closes a loop', [node('Plan', 'Planner'), develop({ mode: 'loop_back', to: 'Plan', max: 3 })]],
    ['there are no steps', []],
    ['the steps are not a list', null],
  ])('is null when %s', (_label, nodes) => expect(plannedCheckShape(nodes)).toBe(null));

  it('is null, not an error, for steps that are not valid yet', () => {
    expect(plannedCheckShape([null, { name: 7 }, { name: 'Develop', role: 'Developer' }])).toBe(null);
  });
});

describe('validateWorkflowBody: checks', () => {
  const paced = [develop(), verify()];
  const eachPhase = [develop({ mode: 'once' }), node('Verify', 'Tester', perPhase)];

  it('accepts a workflow without checks, with null, and with both fields at their bounds', () => {
    expect(errorsOf(paced)).toEqual([]);
    expect(errorsOf(paced, null)).toEqual([]);
    expect(errorsOf(paced, { everyPhases: 1, verifyRepairs: true })).toEqual([]);
    expect(errorsOf(paced, { everyPhases: 20, verifyRepairs: false })).toEqual([]);
  });

  it.each([0, 21, -1, 1.5, '3', null, undefined, NaN])('refuses everyPhases %s', everyPhases => {
    expect(errorsOf(paced, { everyPhases, verifyRepairs: true })).toEqual([{ field: 'checks.everyPhases', message: 'Use a whole number from 1 to 20' }]);
  });

  it.each(['true', 1, null, undefined])('refuses verifyRepairs %s', verifyRepairs => {
    expect(errorsOf(paced, { everyPhases: 3, verifyRepairs })).toEqual([{ field: 'checks.verifyRepairs', message: 'Use true or false' }]);
  });

  it('names every bad field at once, and an unknown one', () => {
    expect(errorsOf(paced, { everyPhases: 0, verifyRepairs: 'no', often: 1 }).map(error => error.field))
      .toEqual(['checks.often', 'checks.everyPhases', 'checks.verifyRepairs']);
  });

  it.each([[[]], ['3'], [3], [true]])('refuses checks that are %j', checks => {
    expect(errorsOf(paced, checks)).toEqual([{ field: 'checks', message: 'Use an object with everyPhases and verifyRepairs' }]);
  });

  it('takes only verifyRepairs where every phase is checked already', () => {
    expect(errorsOf(eachPhase, { verifyRepairs: false })).toEqual([]);
    expect(errorsOf(eachPhase, { everyPhases: 3, verifyRepairs: false })).toEqual([
      { field: 'checks.everyPhases', message: 'This workflow already checks after every phase' }]);
    expect(errorsOf(eachPhase, { everyPhases: 99, verifyRepairs: 'no', often: 1 }).map(error => error.field).sort()).toEqual(['checks.everyPhases', 'checks.often', 'checks.verifyRepairs']);
  });

  it('refuses checks on a workflow that has no planned check', () => {
    expect(errorsOf([develop()], { everyPhases: 3, verifyRepairs: true })).toEqual([
      { field: 'checks', message: 'Planned checks need a Develop step and a later step that loops back to it' }]);
  });
});

describe('validateRunStartBody: checks', () => {
  const start = checks => ({ requestId: 'r1', workflowId: '11111111-1111-4111-8111-111111111111', teamId: '22222222-2222-4222-8222-222222222222',
    project: 'demo', input: 'x', checks });

  it('accepts no checks, one field or both', () => {
    for (const checks of [undefined, { everyPhases: 1 }, { verifyRepairs: false }, { everyPhases: 20, verifyRepairs: true }]) {
      expect(validateRunStartBody(start(checks))).toEqual([]);
    }
  });

  it.each([
    [null, ['checks']], [{}, ['checks']], [[], ['checks']], [{ everyPhases: 0 }, ['checks.everyPhases']], [{ everyPhases: 21 }, ['checks.everyPhases']],
    [{ everyPhases: null, verifyRepairs: null }, ['checks.everyPhases', 'checks.verifyRepairs']], [{ other: 1, everyPhases: 2 }, ['checks.other']],
  ])('refuses %j', (checks, fields) => {
    expect(validateRunStartBody(start(checks)).map(error => error.field)).toEqual(fields);
  });
});

describe('the checks a run uses', () => {
  it('takes each field from the start, else the workflow, else the default', () => {
    expect(CHECK_DEFAULTS).toEqual({ everyPhases: 3, verifyRepairs: true });
    expect(resolveRunChecks('paced', null, undefined)).toEqual({ everyPhases: 3, verifyRepairs: true });
    expect(resolveRunChecks('paced', { everyPhases: 5, verifyRepairs: false }, undefined)).toEqual({ everyPhases: 5, verifyRepairs: false });
    expect(resolveRunChecks('paced', { everyPhases: 5, verifyRepairs: false }, { everyPhases: 1 })).toEqual({ everyPhases: 1, verifyRepairs: false });
  });

  it('is one phase for each_phase, and nothing where no planned check fits', () => {
    expect(resolveRunChecks('each_phase', { verifyRepairs: false }, undefined)).toEqual({ everyPhases: 1, verifyRepairs: false });
    expect(resolveRunChecks(null, null, undefined)).toBe(null);
  });

  it('keeps saved values that still fit when the steps of a workflow change', () => {
    const saved = { everyPhases: 5, verifyRepairs: false };
    expect(checksForShape('paced', saved)).toEqual(saved);
    expect(checksForShape('each_phase', saved)).toEqual({ verifyRepairs: false });
    expect(checksForShape('paced', { verifyRepairs: false })).toEqual({ everyPhases: 3, verifyRepairs: false });
    expect(checksForShape(null, saved)).toBe(null);
    expect(checksForShape('paced', null)).toBe(null);
  });
});
