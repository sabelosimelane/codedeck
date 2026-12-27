import { expect, it } from 'vitest';
import { stalledVerification } from '../pipelines/verification-progress.js';
import Database from 'better-sqlite3';
import { createRunAudit } from '../pipelines/run-audit.js';

const check = (attempt, checkId, outcome = 'fail', procedure = 'pytest test_switch', risk = 'state') => ({
  kind: 'check',
  body: {
    stepIndex: 2,
    attempt,
    checkId,
    outcome,
    protocol: 'test-v1',
    candidateDigest: String(attempt).repeat(64),
    proof: { checkId, outcome, procedure, risk },
  },
});
const stalled = (events, attempts = [2, 4], threshold = 2) =>
  stalledVerification({ events, attempts, threshold, stepIndex: 2 });
it('does not mistake renaming, changed source, initial judgements or interrupted attempts for progress', () => {
  expect(
    stalled([
      check(2, 'old'),
      check(3, 'old', 'pass'),
      { ...check(4, 'old', 'pass'), kind: 'initial_test' },
      check(4, 'renamed'),
    ]),
  ).toBe(true);
  expect(stalled([check(2, 'old'), check(4, 'old', 'pass', 'pytest test_switch', 'other')])).toBe(true);
  expect(stalled([check(2, 'old'), check(4, 'old', 'pass'), check(4, 'old')])).toBe(true);
});
it('resets when prior failure passes or a distinct failing scenario is demonstrated', () => {
  expect(stalled([check(2, 'old'), check(4, 'old', 'pass'), check(4, 'lag', 'fail', 'pytest test_lag')])).toBe(false);
  expect(stalled([check(2, 'old'), check(4, 'old'), check(4, 'lag', 'fail', 'pytest test_lag')])).toBe(false);
  expect(stalled([check(2, 'old'), check(4, 'old', 'fail', 'new description')])).toBe(true);
});
it('honours the configured consecutive threshold including across nonconsecutive attempts', () => {
  expect(stalled([], [2, 4], 3)).toBe(false);
  expect(stalled([], [2, 4, 6], 3)).toBe(true);
  expect(stalled([check(2, 'old'), check(4, 'old', 'pass'), check(4, 'new'), check(6, 'new')], [2, 4, 6], 3)).toBe(
    false,
  );
});

it('counts only accepted attempts after the last stop, excluding a controller retry of changed progress', () => {
  const db = new Database(':memory:');
  try {
    const audit = createRunAudit(db);
    const id = '12345678-1234-4234-8234-123456789abc';
    const append = (attempt, kind, detail = null) =>
      audit.append(
        {
          id,
          currentStepIndex: 0,
          host: 'local',
          worktreePath: '/project',
          definition: { steps: [{ agent: { name: 'agent', launchCommand: 'codex' } }] },
          steps: [{ attempt, iteration: 1, sessionId: null }],
        },
        { kind, detail },
        '2026-12-20T12:00:00Z',
      );
    append(1, 'loop_back');
    append(2, 'stop');
    append(3, 'limit_reached');
    append(4, 'loop_back', 'Test progress retry 5 ' + 'a'.repeat(64) + ' ' + 'b'.repeat(64));
    append(5, 'loop_back');
    append(6, 'loop_back', 'Test correction retry 7 ' + 'c'.repeat(64) + ' ' + 'd'.repeat(64));
    append(7, 'limit_reached', 'Test correction retry 8 ' + 'd'.repeat(64) + ' ' + 'e'.repeat(64));
    expect(audit.verificationAttempts(id, 0, 2)).toEqual([3, 5]);
    expect(audit.verificationAttempts(id, 0, 5)).toEqual([3, 5]);
    expect(() => audit.verificationAttempts('', 0, 2)).toThrow(/runId/);
    expect(() => audit.verificationAttempts(id, -1, 2)).toThrow(/stepIndex/);
    expect(() => audit.verificationAttempts(id, 0, 0)).toThrow(/limit/);
  } finally {
    db.close();
  }
});
