import { describe, expect, it } from 'vitest';
import { caseResult, deriveQualification, shouldStopCase } from '../../shared/eval-results.mjs';

const pass = (activeMs) => ({ state: 'passed', activeMs });
const failed = { state: 'failed', activeMs: 1 };
const error = { state: 'error', activeMs: 1 };
const ready = ['a', 'b', 'c'].map((caseId) => ({ caseId, revision: 1 }));
const summaries = ready.map(({ caseId }) => ({ caseId, ...caseResult([pass(10), pass(20), error], 'done') }));
const done = { state: 'done', agentRevision: 1, cases: ready };
const value = (options = {}) => deriveQualification({ ready, agentRevision: 1, batch: done, summaries, ...options });

describe('eval results', () => {
  it.each([[[15], 15], [[30, 11], 20.5], [[30, 11, 15], 15]])('takes the median of passed runs %j', (times, median) => {
    expect(caseResult([...times.map(pass), error, failed], 'done').medianActiveMs).toBe(median);
  });

  it('stops only on a majority of passes or failures, and reports pending and incomplete', () => {
    expect(shouldStopCase([pass(10), pass(20)])).toBe(true);
    expect(shouldStopCase([failed, failed])).toBe(true);
    expect(shouldStopCase([pass(10), failed, error, error])).toBe(false);
    expect(caseResult([pass(10), failed, error, error], 'running')).toEqual({
      result: 'pending', passedRuns: 1, failedRuns: 1, errorRuns: 2, medianActiveMs: 10,
    });
    expect(caseResult([pass(10), failed], 'done').result).toBe('incomplete');
    expect(caseResult([], 'cancelled').result).toBe('incomplete');
  });

  it('handles all seven qualification values, prioritizing failure over incomplete', () => {
    expect(value()).toEqual({ qualification: 'qualified', casesPassed: 3, casesTotal: 3, totalMedianActiveMs: 45 });
    const incomplete = { ...summaries[2], result: 'incomplete' };
    expect(value({ summaries: [...summaries.slice(0, 2), incomplete] })).toEqual({
      qualification: 'incomplete', casesPassed: 2, casesTotal: 3, totalMedianActiveMs: 30,
    });
    expect(value({ summaries: [summaries[0], incomplete, { ...summaries[1], result: 'failed' }] }).qualification).toBe('failed');
    for (const state of ['running', 'queued']) expect(value({ batch: { ...done, state, agentRevision: 9 } }).qualification).toBe('evaluating');
    expect(value({ batch: null }).qualification).toBe('not_evaluated');
    expect(value({ batch: { ...done, state: 'cancelled' } }).qualification).toBe('not_evaluated');
    expect(value({ batch: { ...done, state: 'running' }, ready: ready.slice(0, 2) }).qualification).toBe('too_few_cases');
    expect(value({ agentRevision: 2 }).qualification).toBe('stale');
  });

  it('detects changed revisions and membership while ignoring order', () => {
    expect(value({ ready: [...ready].reverse() }).qualification).toBe('qualified');
    expect(value({ ready: [{ ...ready[0], revision: 2 }, ...ready.slice(1)] }).qualification).toBe('stale');
    expect(value({ ready: [{ caseId: 'd', revision: 1 }, ...ready.slice(1)] }).qualification).toBe('stale');
    expect(value({ ready: [...ready, { caseId: 'd', revision: 1 }] }).qualification).toBe('stale');
  });
});
