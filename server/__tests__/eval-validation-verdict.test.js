import { describe, expect, it } from 'vitest';
import { computeValidationVerdict } from '../../shared/eval-cases.mjs';

const check = (overrides = {}) => ({
  id: 'c1',
  label: 'check one',
  command: 'exit 0',
  patch: false,
  expect: 'pass',
  before: 'fail',
  required: true,
  timeoutSec: 60,
  ...overrides,
});

const outcome = (checkId, observed) => ({ checkId, observed });

describe('computeValidationVerdict', () => {
  it('passes a sound developer case with before and after', () => {
    const verdict = computeValidationVerdict({
      kind: 'developer',
      checks: [check()],
      before: [outcome('c1', 'fail')],
      after: [outcome('c1', 'pass')],
      hasSolution: true,
    });
    expect(verdict).toEqual({ passed: true, problems: [] });
  });

  it('passes a tester case with no solution and no after outcomes', () => {
    const verdict = computeValidationVerdict({
      kind: 'tester',
      checks: [check({ before: 'fail' })],
      before: [outcome('c1', 'fail')],
      after: null,
      hasSolution: false,
    });
    expect(verdict.passed).toBe(true);
  });

  it('fails when a before outcome differs, naming the check', () => {
    const verdict = computeValidationVerdict({
      kind: 'developer',
      checks: [check()],
      before: [outcome('c1', 'pass')],
      after: [outcome('c1', 'pass')],
      hasSolution: true,
    });
    expect(verdict.passed).toBe(false);
    expect(verdict.problems.join(' ')).toMatch(/c1/);
    expect(verdict.problems.join(' ')).toMatch(/before/);
  });

  it('fails when an after outcome differs from expect, naming the check', () => {
    const verdict = computeValidationVerdict({
      kind: 'developer',
      checks: [check()],
      before: [outcome('c1', 'fail')],
      after: [outcome('c1', 'fail')],
      hasSolution: true,
    });
    expect(verdict.passed).toBe(false);
    expect(verdict.problems.join(' ')).toMatch(/c1/);
  });

  it('fails when no required check can fail', () => {
    const verdict = computeValidationVerdict({
      kind: 'tester',
      checks: [check({ before: 'pass', expect: 'pass' })],
      before: [outcome('c1', 'pass')],
      after: null,
      hasSolution: false,
    });
    expect(verdict.passed).toBe(false);
    expect(verdict.problems.join(' ')).toMatch(/cannot fail/i);
  });

  it('a non-required check that differs does not satisfy the cannot-fail rule', () => {
    const verdict = computeValidationVerdict({
      kind: 'tester',
      checks: [
        check({ id: 'guard', before: 'pass', expect: 'pass', required: false }),
        check({ id: 'main', before: 'fail', expect: 'pass', required: true }),
      ],
      before: [outcome('guard', 'pass'), outcome('main', 'fail')],
      after: null,
      hasSolution: false,
    });
    expect(verdict.passed).toBe(true);
  });

  it('fails a developer case without a solution, in words', () => {
    for (const kind of ['developer', 'reviewer']) {
      const verdict = computeValidationVerdict({
        kind,
        checks: [check()],
        before: [outcome('c1', 'fail')],
        after: null,
        hasSolution: false,
      });
      expect(verdict.passed).toBe(false);
      expect(verdict.problems.join(' ')).toMatch(/solution/);
    }
  });

  it('fails when a check has no observed outcome', () => {
    const verdict = computeValidationVerdict({
      kind: 'developer',
      checks: [check(), check({ id: 'c2' })],
      before: [outcome('c1', 'fail')],
      after: [outcome('c1', 'pass'), outcome('c2', 'pass')],
      hasSolution: true,
    });
    expect(verdict.passed).toBe(false);
    expect(verdict.problems.join(' ')).toMatch(/c2/);
  });

  it('fails when after is missing although the case has a solution', () => {
    const verdict = computeValidationVerdict({
      kind: 'developer',
      checks: [check()],
      before: [outcome('c1', 'fail')],
      after: null,
      hasSolution: true,
    });
    expect(verdict.passed).toBe(false);
  });

  it('checks the before outcome against every combination of before and observed', () => {
    for (const before of ['pass', 'fail']) {
      for (const observed of ['pass', 'fail']) {
        const verdict = computeValidationVerdict({
          kind: 'tester',
          checks: [
            check({ id: 'm', before: 'fail', expect: 'pass' }),
            check({ id: 't', before, expect: 'pass' }),
          ],
          before: [outcome('m', 'fail'), outcome('t', observed)],
          after: null,
          hasSolution: false,
        });
        expect(verdict.passed).toBe(observed === before);
      }
    }
  });

  it('checks the after outcome against every combination of expect and observed', () => {
    for (const wanted of ['pass', 'fail']) {
      for (const observed of ['pass', 'fail']) {
        const verdict = computeValidationVerdict({
          kind: 'developer',
          checks: [
            check({ id: 'm', before: 'fail', expect: 'pass' }),
            check({ id: 't', before: 'fail', expect: wanted }),
          ],
          before: [outcome('m', 'fail'), outcome('t', 'fail')],
          after: [outcome('m', 'pass'), outcome('t', observed)],
          hasSolution: true,
        });
        expect(verdict.passed).toBe(observed === wanted);
      }
    }
  });
});
