// @vitest-environment node
import { expect, it } from 'vitest';
import { qualificationFor, qualificationWords } from '../evalQualification';

it.each([
  ['qualified', 'Qualified · 48m'],
  ['failed', 'Failed 1 of 3'],
  ['incomplete', 'Incomplete'],
  ['not_evaluated', 'Not evaluated'],
  ['evaluating', 'Evaluating'],
  ['stale', 'Out of date'],
  ['too_few_cases', 'Too few cases'],
])('words a %s qualification', (qualification, words) => {
  expect(qualificationWords({ qualification, casesPassed: 2, casesTotal: 3, totalMedianActiveMs: 2_880_000 }))
    .toBe(words);
});

it('matches role, agent and effort and leaves an unmeasured effort unqualified', () => {
  const row = { role: 'Developer', agentId: 'agent', effort: 'high', qualification: 'qualified' };
  expect(qualificationFor([row], 'Developer', 'agent', 'high')).toBe(row);
  expect(qualificationFor([row], 'Developer', 'agent', null)).toBeUndefined();
  expect(qualificationFor([row], 'Reviewer', 'agent', 'high')).toBeUndefined();
  expect(qualificationFor([row], 'Developer', 'fallback', 'high')).toBeUndefined();
});

it('shows a role-wide case shortage even at an effort with no result', () => {
  const row = { role: 'Developer', agentId: 'agent', effort: null, qualification: 'too_few_cases' };
  expect(qualificationWords(qualificationFor([row], 'Developer', 'agent', 'high'))).toBe('Too few cases');
  expect(qualificationFor([row], 'Tester', 'agent', 'high')).toBeUndefined();
  expect(qualificationFor([row], 'Developer', 'fallback', 'high')).toBeUndefined();
});
