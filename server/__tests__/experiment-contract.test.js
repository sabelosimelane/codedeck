import { it, expect } from 'vitest';
import { randomUUID as uuid } from 'node:crypto';
import { validatePlan, validateExperiment, validateCase } from '../../shared/workflow-experiments.mjs';
const plan = {
  workflowId: uuid(),
  agentId: uuid(),
  revision: 1,
  version: 0,
  dailyLimit: 10,
  cases: ['control', 'holdout', 'adversarial', 'regression', 'control'].map((category) => ({
    caseId: uuid(),
    category,
  })),
};
const row = { id: uuid(), name: 'Sample', role: 'Developer', project: 'Demo', revision: 2 };
const arm = {
  runId: uuid(),
  status: 'passed',
  reason: 'OK',
  activeMs: 1,
  loops: 0,
  launches: 1,
  proofGaps: 0,
  missingFinalNotes: 0,
  checks: [{ id: 'build', passed: true }],
};
const exp = {
  id: uuid(),
  proposalId: uuid(),
  workflowId: plan.workflowId,
  revision: 1,
  agentId: plan.agentId,
  agentName: 'Demo',
  at: new Date().toISOString(),
  step: 'Develop',
  scope: { tested: ['Develop'], excluded: [] },
  before: 'old',
  after: 'new',
  status: 'running',
  verdict: 'pending',
  reason: 'testing',
  pairs: plan.cases.map((c) => ({
    ...c,
    name: 'Test',
    baseCommit: 'a'.repeat(40),
    current: { ...arm, runId: uuid() },
    candidate: null,
  })),
};
it('checks each field at both boundaries', () => {
  for (const [validate, value] of [
    [validatePlan, plan],
    [validateCase, row],
    [validateExperiment, exp],
  ]) {
    expect(validate(value)).toEqual(value);
    function fields(o) {
      for (const key of Object.keys(o)) {
        const saved = o[key];
        delete o[key];
        expect(() => validate(value), key).toThrow();
        o[key] = saved;
        if (saved && typeof saved === 'object') fields(saved);
      }
    }
    fields(value);
  }
});
it('rejects invalid plans, stale formats and malformed measurements', () => {
  for (const patch of [
    { extra: 0 },
    { workflowId: 'x' },
    { version: -1 },
    { revision: 0 },
    { dailyLimit: 41 },
    { dailyLimit: -1 },
    { dailyLimit: 1.5 },
    { cases: plan.cases.slice(1) },
    { cases: [...plan.cases, plan.cases[0]] },
    { cases: plan.cases.map((c) => ({ ...c, category: 'control' })) },
  ])
    expect(() => validatePlan({ ...plan, ...patch })).toThrow();
  for (const patch of [{ at: 'today' }, { status: 'ok' }, { verdict: 'pass' }, { step: ' ' }])
    expect(() => validateExperiment({ ...exp, ...patch })).toThrow();
  for (const patch of [
    { loops: -1 },
    { activeMs: 0.2 },
    { checks: [{ id: 'a', passed: 1 }] },
    { status: 'yes' },
  ])
    expect(() =>
      validateExperiment({ ...exp, pairs: [{ ...exp.pairs[0], current: { ...arm, ...patch } }] }),
    ).toThrow();
});

it('validates optional developer benchmark identities separately from prompt proposals', async () => {
  const { planErrors } = await import('../../shared/workflow-experiments.mjs');
  const challengerId = uuid();
  const input = { ...plan, challengerId };
  expect(validatePlan(input)).toEqual(input);
  expect(planErrors(input)).toEqual([]);
  for (const invalid of [null, undefined, '', plan.agentId]) {
    const bad = { ...plan, challengerId: invalid };
    expect(() => validatePlan(bad)).toThrow();
    expect(planErrors(bad)).toContainEqual(expect.objectContaining({ field: 'challengerId' }));
  }
  const benchmark = { ...exp, challengerId, proposalId: null, step: 'Developer' };
  expect(validateExperiment(benchmark)).toEqual(benchmark);
  for (const patch of [
    { challengerId: null },
    { challengerId: plan.agentId },
    { proposalId: uuid() },
    { step: 'Tester' },
  ]) {
    expect(() => validateExperiment({ ...benchmark, ...patch })).toThrow();
  }
});
