import { describe, expect, it } from 'vitest';
import { afterRunChecks } from '../pipelines/after-run-checks.js';

const dependency = (id, label, extra = {}) => ({
  id, label, source: 'docs/todos/export.md:12', critical: false, available: false,
  check: 'Check after the run', reason: 'Left to a person. The run does not wait for it.', ...extra,
});
const snapshot = (dependencies = [], requirements = []) => ({ body: { requirements, dependencies } });
const closure = (unverified, extra = {}) => ({ stage: 'completion', status: unverified ? 'deferred' : 'verified', ...(unverified && { unverified }), ...extra });

describe('afterRunChecks', () => {
  it('lists what the agents could not settle, then what was left to a person before the start', () => {
    expect(afterRunChecks({
      status: 'complete',
      closure: closure([{ id: 'export.printer', outcome: 'skip', reason: 'No printer on this machine. Tried the PDF driver.' }]),
      snapshot: snapshot([dependency('d1', 'Scan the label with a real phone')]),
    })).toEqual([
      { id: 'export.printer', label: 'export.printer', reason: 'No printer on this machine. Tried the PDF driver.' },
      { id: 'd1', label: 'Scan the label with a real phone', reason: 'Left to a person in docs/todos/export.md:12.' },
    ]);
  });

  it('names an open check by the requirement or dependency it stands for', () => {
    const unverified = [{ id: 'AC-2', outcome: 'skip', reason: 'Needs the paid plan' }, { id: 'd2', outcome: 'flaky', reason: 'Two of five runs failed' }];
    expect(afterRunChecks({
      status: 'complete', closure: closure(unverified),
      snapshot: snapshot([dependency('d2', 'Payment sandbox', { critical: true, check: 'Verify Payment sandbox' })], [{ id: 'AC-2', excerpt: 'Refunds reach the bank' }]),
    }).map(({ label }) => label)).toEqual(['Refunds reach the bank', 'Payment sandbox']);
  });

  it('names a check once when the agents could not settle one announced before the start', () => {
    expect(afterRunChecks({
      status: 'complete', closure: closure([{ id: 'd1', outcome: 'skip', reason: 'No phone here' }]),
      snapshot: snapshot([dependency('d1', 'Scan the label with a real phone')]),
    })).toEqual([{ id: 'd1', label: 'Scan the label with a real phone', reason: 'No phone here' }]);
  });

  it('keeps an optional service out: only a check left to a person is one for the owner', () => {
    expect(afterRunChecks({
      status: 'complete', closure: closure(),
      snapshot: snapshot([dependency('d3', 'Redis cache', { check: 'Verify Redis cache', reason: 'No independent local proof identified.' })]),
    })).toEqual([]);
  });

  it('says nothing before the run is complete, or without a record', () => {
    const open = [{ id: 'x', outcome: 'skip', reason: 'Not here' }];
    expect(afterRunChecks({ status: 'running', closure: closure(open), snapshot: snapshot() })).toEqual([]);
    expect(afterRunChecks({ status: 'complete', closure: null, snapshot: null })).toEqual([]);
  });

  it('refuses a call without a status', () => {
    expect(() => afterRunChecks({ closure: null, snapshot: null })).toThrow(/status/);
  });
});
