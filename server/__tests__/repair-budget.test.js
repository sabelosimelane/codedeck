import { expect, it } from 'vitest';
import Database from 'better-sqlite3';
import { createRunStore } from '../pipelines/run-store.js';
import { createRunAudit } from '../pipelines/run-audit.js';
import { repairBudget, REPAIR_BUDGET_STOP } from '../pipelines/repair-budget.js';

const minute = 60_000;
const at = minutes => new Date(Date.UTC(2026, 0, 1) + minutes * minute).toISOString();
const event = (kind, minutes, stepIndex = 1, detail = null) => ({ kind, stepIndex, createdAt: at(minutes), detail });
const runId = 'eeef5a41-419a-451e-9609-a8fc28f960a4';
const otherRun = '17f342dc-5b4d-48e8-b213-372dafa84994';

it('counts the running verifier and repairs across phases but excludes initial development and pending dispatch', () => {
  const history = [
    event('start', 0, 0), event('step_complete', 240, 0), event('start', 241),
    event('step_running', 242), event('loop_back', 261),
    event('start', 270, 0), event('step_complete', 300, 0),
    event('start', 301), event('loop_back', 311),
    event('start', 312, 0), event('step_complete', 322, 0),
    event('start', 325), event('step_running', 326),
  ];
  expect(repairBudget(history, 1, at(434))).toEqual({ spentMs: 179 * minute, budgetMs: 180 * minute, exceeded: false });
  expect(repairBudget(history, 1, at(435))).toEqual({ spentMs: 180 * minute, budgetMs: 180 * minute, exceeded: true });
  expect(repairBudget(history, 1, at(440))).toEqual({ spentMs: 185 * minute, budgetMs: 180 * minute, exceeded: true });
});

it('excludes planned phase development after a clean verification and includes repairs after reported findings', () => {
  const hash = 'b'.repeat(64);
  const history = [
    event('start', 0), event('loop_back', 5, 1, hash), event('start', 6, 0),
    event('step_complete', 246, 0), event('start', 250), event('limit_reached', 255, 1, hash),
    event('continue', 266), event('start', 267, 0), event('step_complete', 567, 0),
    event('start', 570), event('loop_back', 575, 1, hash + '\nrepair'),
    event('start', 576, 0), event('step_complete', 591, 0), event('start', 595),
  ];
  expect(repairBudget(history, 1, at(600)).spentMs).toBe(35 * minute);
});

it('charges retries once and excludes waits, stops, approval, pauses and downtime before controller recovery', () => {
  const history = [
    event('start', 0), event('needs_input', 5), event('input_received', 100),
    event('agent_restarted', 101), event('agent_switched', 102), event('quota_takeover', 103),
    event('work_observed', 105), event('interrupted', 300), event('resume', 400),
    event('error', 405), event('resume', 500), event('limit_reached', 505),
    event('continue', 600), event('start', 620, 0), event('approval_requested', 625, 0),
    event('send_back', 700, 0), event('approval_requested', 705, 0), event('approve', 800, 0),
    event('start', 900), event('stop', 905, 1, 'terminal'), event('terminal_reopened', 950),
    event('stop', 955, 1, 'Design review required'), event('resume', 990),
  ];
  expect(repairBudget(history, 1, at(995)).spentMs).toBe(45 * minute);
});

it('grants a fresh block only on an owner resume after the budget stop on the repair target', () => {
  const history = [
    event('start', 0), event('loop_back', 185),
    event('stop', 185, 0, REPAIR_BUDGET_STOP + '. Resume to grant another block.'),
  ];
  expect(repairBudget(history, 1, at(200)).exceeded).toBe(true);
  history.push(event('resume', 200, 0), event('step_complete', 250, 0), event('start', 260));
  expect(repairBudget(history, 1, at(389)).spentMs).toBe(179 * minute);
  expect(repairBudget(history, 1, at(390)).exceeded).toBe(true);
});

it('keeps distinct verifier loops separate and stops charging on successful completion', () => {
  const history = [
    event('start', 0), event('step_complete', 100), event('start', 101, 2),
    event('step_complete', 250, 2), event('start', 251, 3),
  ];
  expect(repairBudget(history, 1, at(255)).spentMs).toBe(100 * minute);
  expect(repairBudget(history, 3, at(255)).spentMs).toBe(4 * minute);
});

it('rejects invalid budget inputs and malformed audit fields', () => {
  expect(() => repairBudget(null, 1, at(0))).toThrow(/events/);
  expect(() => repairBudget([], -1, at(0))).toThrow(/verifierIndex/);
  expect(() => repairBudget([], 1, 'unknown')).toThrow(/at/);
  expect(() => repairBudget([null], 1, at(0))).toThrow(/event/);
  for (const [field, value] of [['kind', 'bogus'], ['stepIndex', 33], ['createdAt', 'invalid'], ['detail', undefined]]) {
    expect(() => repairBudget([{ ...event('start', 0), [field]: value }], 1, at(0))).toThrow(field);
  }
});

it('replays persisted transitions by run and retains accepted verification attempts across stops', () => {
  const db = new Database(':memory:');
  try {
    const audit = createRunAudit(db);
    const append = (kind, time, attempt, stepIndex = 1, detail = null, id = runId) => audit.append({
      id, currentStepIndex: stepIndex, host: 'local', worktreePath: '/project',
      definition: { steps: [0, 1].map(() => ({ agent: { name: 'worker', launchCommand: 'codex' } })) },
      steps: [0, 1].map(() => ({ attempt, iteration: 1, sessionId: null })),
    }, { kind, detail }, at(time));
    append('start', 0, 1);
    append('loop_back', 20, 1);
    append('start', 25, 2);
    append('limit_reached', 35, 2);
    append('stop', 36, 2);
    append('resume', 90, 3);
    append('loop_back', 95, 3, 1, 'Test progress retry 4 ' + 'a'.repeat(64));
    append('start', 96, 4);
    append('loop_back', 130, 4);
    append('loop_back', 131, 7, 0);
    append('start', 132, 5);
    append('loop_back', 133, 6, 1, null, otherRun);
    const store = createRunStore(db, { interruptOnStart: false });
    expect(store.repairBudget(runId, 1, at(153)).spentMs).toBe(90 * minute);
    expect(store.acceptedVerificationAttempts(runId, 1)).toEqual([1, 2, 4]);
    expect(store.verificationAttempts(runId, 1, 3)).toEqual([4]);
    expect(() => store.acceptedVerificationAttempts('bad', 1)).toThrow(/runId/);
    expect(() => store.acceptedVerificationAttempts(runId, 33)).toThrow(/stepIndex/);
    expect(() => store.repairBudget(null, 1, at(150))).toThrow(/runId/);
    db.prepare("UPDATE pipeline_run_audit SET createdAt = 'invalid' WHERE runId = ? AND kind='start'").run(runId);
    expect(() => store.repairBudget(runId, 1, at(153))).toThrow(/createdAt/);
  } finally {
    db.close();
  }
});

it('starts again after a passed check, and not after one that failed or covered nothing', () => {
  const upTo = kind => [event('start', 0), event('loop_back', 170, 1, 'x'), event(kind, 170), event('start', 171), event('step_running', 172)];
  expect(repairBudget(upTo('check_passed'), 1, at(181))).toMatchObject({ spentMs: 10 * minute, exceeded: false });
  for (const kind of ['check_repairs', 'check_empty']) expect(repairBudget(upTo(kind), 1, at(181))).toMatchObject({ spentMs: 180 * minute, exceeded: true });
});

it('grants bounded convergence grace when defects strictly decrease or fresh non-repeating findings appear, and stops on repeat', () => {
  const history = [
    event('start', 0), event('loop_back', 100, 1, 'r1'),
    event('start', 101, 0), event('step_complete', 150, 0),
    event('start', 151), event('step_running', 152),
  ];
  // At minute 190: spent = 100 + 49 + 39 = 188 min (> 180 min default)
  expect(repairBudget(history, 1, at(190)).exceeded).toBe(true);
  // Strictly shrinking [14, 3] with no repeated rule -> +30 min grace (210 min) -> not exceeded at 188 min
  expect(repairBudget(history, 1, at(190), { defectCounts: [14, 3], repeatedRule: false })).toMatchObject({
    spentMs: 188 * minute, budgetMs: 210 * minute, exceeded: false,
  });
  // Fresh non-repeating findings on a new phase [1, 5] -> +30 min grace (210 min) -> not exceeded at 188 min
  expect(repairBudget(history, 1, at(190), { defectCounts: [1, 5], repeatedRule: false })).toMatchObject({
    spentMs: 188 * minute, budgetMs: 210 * minute, exceeded: false,
  });
  // Repeated rule -> no grace -> exceeded at 188 min
  expect(repairBudget(history, 1, at(190), { defectCounts: [14, 3], repeatedRule: true }).exceeded).toBe(true);
  // Capped at 240 min even with 3+ strictly shrinking passes [14, 5, 2, 1]
  expect(repairBudget(history, 1, at(245), { defectCounts: [14, 5, 2, 1], repeatedRule: false })).toMatchObject({
    budgetMs: 240 * minute, exceeded: true,
  });
});

it('excludes the time a resumed verifier waits for its slot, also when it is stopped while it waits', () => {
  const history = [
    event('start', 0), event('stop', 10), event('resume', 20), event('verifier_queued', 20),
    event('stop', 80), event('resume', 100), event('verifier_queued', 100),
  ];
  expect(repairBudget(history, 1, at(200)).spentMs).toBe(10 * minute);
  history.push(event('verifier_ready', 200), event('step_running', 201), event('loop_back', 205));
  expect(repairBudget(history, 1, at(300)).spentMs).toBe(15 * minute);
});
