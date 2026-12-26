import { expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { componentScores } from '../pipelines/component-performance.js';

const teamId = randomUUID();
const first = { id: randomUUID(), name: 'Builder', launchCommand: 'node /tool/codedeck-crew.mjs run --profile demo', assignment: { agentRevision: 3 } };
const second = { id: randomUUID(), name: 'Verifier', launchCommand: 'codex', assignment: { agentRevision: 2 } };
const stamp = n => new Date(Date.UTC(2026, 0, 1, 10, 0, n)).toISOString();
const boundary = (step, attempt, status, n) => ({ step, attempt, status, first: Number(n === 0), at: stamp(n) });
const assignment = (agent, stepIndex, attempt, teamRevision = 1) => ({
  agentId: agent.id, agentRevision: agent.assignment.agentRevision, stepIndex, attempt, teamId, teamRevision,
});
function instance() {
  return {
    outcome: { id: randomUUID(), status: 'complete', stopReason: null, quality: 'verified', reportDelivered: false, activeMs: 10000, waitMs: 3000 },
    steps: [{ name: 'Build', agent: first }, { name: 'Verify', agent: second }],
    history: { teamId, teamRevision: 1, teamName: 'Delivery', attempts: [
      assignment(first, 0, 1), assignment(first, 0, 2), assignment(second, 1, 1),
    ] },
    events: [
      boundary(0, 1, 'running', 0), boundary(0, 1, 'needs_input', 2), boundary(0, 1, 'running', 5),
      boundary(0, 2, 'running', 6), boundary(1, 1, 'running', 10), boundary(1, 1, 'complete', 13),
    ],
  };
}
const scores = (...records) => componentScores('Delivery workflow', records);
it('counts a workflow once per participant across steps and attempts, separating delivery from local errors', () => {
  const one = instance();
  const two = instance();
  two.outcome = { ...two.outcome, status: 'error', quality: 'open', activeMs: 5000, waitMs: 0 };
  two.events = [boundary(0, 1, 'running', 0), boundary(0, 1, 'error', 5)];
  two.history.attempts = [assignment(first, 0, 1)];
  const rows = scores(one, two);
  const by = kind => rows.filter(row => row.kind === kind);
  const both = { settled: 2, completed: 1, verified: 1, risks: 0, unknown: 0, errors: 1, repeated: 1,
    timed: 2, medianWaitMs: 1500, runIds: [one.outcome.id, two.outcome.id] };
  expect(by('workflow')).toMatchObject([{ ...both, medianActiveMs: 7500 }]);
  expect(by('team')).toMatchObject([{ ...both, medianActiveMs: 7500, name: expect.stringContaining('Delivery') }]);
  expect(by('crew')).toMatchObject([{ ...both, medianActiveMs: 6000, name: expect.stringContaining('Builder') }]);
  expect(by('agent')).toMatchObject([{ settled: 1, errors: 0, repeated: 0, medianActiveMs: 3000 }]);
  expect(by('run')).toHaveLength(2);
  expect(by('step')).toMatchObject([{ ...both, medianActiveMs: 6000 }, { settled: 1, verified: 1 }]);
  expect(JSON.stringify(rows)).not.toContain('launchCommand');
});

it('keeps a replaced executor, team revisions and recovered errors distinct from a later assignment', () => {
  const record = instance();
  record.history.attempts[0] = assignment({ ...first, assignment: { agentRevision: 1 } }, 0, 1, 2);
  record.events.splice(1, 0, boundary(0, 1, 'error', 1));
  record.outcome.quality = 'risk';
  const rows = scores(record);
  const by = kind => rows.filter(row => row.kind === kind);
  expect(by('executor')).toMatchObject([{ errors: 1, repeated: 0, medianActiveMs: 2000 }]);
  expect(by('crew')).toMatchObject([{ errors: 0, repeated: 1, medianActiveMs: 4000, risks: 1 }]);
  expect(by('team')).toHaveLength(2);
  expect(by('team')[0].id).not.toBe(by('team')[1].id);
});

it('includes assignments without a team and leaves missing attempt identity unattributed', () => {
  const record = instance();
  record.history = { teamId: null, teamRevision: null, teamName: null, attempts: [
    { ...assignment(second, 1, 1), teamId: null, teamRevision: null },
  ] };
  record.outcome.quality = 'unknown';
  const rows = scores(record);
  expect(rows.some(row => ['team', 'crew'].includes(row.kind))).toBe(false);
  expect(rows.find(row => row.kind === 'unattributed')).toMatchObject({ unknown: 1, medianActiveMs: 7000 });
  expect(rows.find(row => row.kind === 'agent')).toMatchObject({ medianActiveMs: 3000 });
});

it('retains evidence without clocks, and treats terminal stops separately from user stops', () => {
  const record = instance();
  record.events = [];
  record.outcome = { ...record.outcome, status: 'stopped', stopReason: 'terminal', quality: 'open', activeMs: null, waitMs: null };
  const rows = scores(record);
  expect(rows.find(row => row.kind === 'workflow')).toMatchObject({ errors: 1, timed: 0 });
  expect(rows.find(row => row.kind === 'team')).toMatchObject({ timed: 0, medianActiveMs: null, medianWaitMs: null });
  const replay = instance();
  replay.events.at(-1).status = 'stopped';
  Object.assign(replay.outcome, { status: 'stopped', stopReason: 'user', reportDelivered: true });
  expect(scores(replay).every(row => row.errors === 0)).toBe(true);
});

it('refuses a clock or assignment referencing a step outside the pinned definition', () => {
  const record = instance();
  record.events[1].step = 7;
  expect(() => scores(record)).toThrow(/step/);
  const another = instance();
  another.history.attempts[0].stepIndex = 7;
  expect(() => scores(another)).toThrow(/step/);
});
