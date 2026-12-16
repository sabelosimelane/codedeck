import { it, expect } from 'vitest';
import Database from 'better-sqlite3';
import { randomUUID } from 'node:crypto';
import { createEvidence } from '../pipelines/improvement-evidence.js';

const at = '2026-12-16T00:00:00.000Z';
const candidate = 'f'.repeat(64);
function setup(contents = [], events = [], answers = []) {
  const db = new Database(':memory:');
  db.exec(
    `CREATE TABLE pipeline_runs(id TEXT PRIMARY KEY,status TEXT,updated_at TEXT,current_step_index INTEGER, steps TEXT DEFAULT '[{"attempt":1}]',purpose TEXT DEFAULT 'work', project TEXT, task_id TEXT, created_at TEXT)`,
  );
  const run = {
    id: randomUUID(),
    workflowId: randomUUID(),
    taskId: randomUUID(),
    project: 'demo',
    status: 'complete',
    createdAt: at,
    updatedAt: at,
    finishedAt: at,
    input: 'Check flight',
    definition: { workflowName: 'Deliver', workflowRevision: 2, steps: [{ name: 'Verify', prompt: 'Test' }] },
    steps: [{ elapsedMs: 0, priorSessionIds: [], roundsCompleted: contents.length }],
  };
  const records = new Map();
  function add(r) {
    records.set(r.id, r);
    db.prepare(
      'INSERT INTO pipeline_runs(id,status,updated_at,current_step_index,project,task_id,created_at) VALUES (?,?,?,0,?,?,?)',
    ).run(r.id, r.status, at, r.project, r.taskId, r.createdAt);
  }
  add(run);
  const empty = { list: () => [] };
  const service = createEvidence({
    db,
    runs: {
      get: (id) => records.get(id),
      quality: { readRunHistory: () => ({ snapshots: [], events, corruptRecords: [] }) },
    },
    notes: {
      list: () =>
        contents.map((content, i) => ({
          id: i + 1,
          status: 'written',
          stepIndex: 0,
          summary: 'Run',
          content,
        })),
    },
    tasks: { get: () => null },
    reviews: empty,
    answers: { list: () => answers },
    decisions: empty,
    now: () => at,
  });
  return { run, add, service };
}

it('captures a stopped prior revision as soon as the same task completes and excludes unrelated stops', () => {
  const { run, add, service } = setup();
  const prior = {
    ...run,
    status: 'stopped',
    id: randomUUID(),
    createdAt: '2026-12-15T00:00:00.000Z',
    definition: { ...run.definition, workflowRevision: 1 },
  };
  add(prior);
  add({ ...prior, id: randomUUID(), taskId: randomUUID() });
  expect(service.refresh()).toBe(2);
  expect(service.outcome(prior.id)).toMatchObject({ revision: 1, learning: { taskId: run.taskId } });
});

it('keeps decisive middle evidence, contradictory tail and owner answer without leaking private values', () => {
  const pad = 'a'.repeat(30000);
  const { service, run } = setup(
    [
      'started',
      pad + '\nCaught regression in dispatch\n' + pad,
      'repaired',
      pad + '\npassword=fixture /Users/private/demo\nVERDICT 4 NEEDS_FIXES',
    ],
    [],
    [{ stepName: 'Verify', questions: null, answer: pad + '\nConfirmed escaped defect in dispatch' }],
  );
  service.refresh();
  const outcome = service.outcome(run.id);
  expect(outcome.learning.urgent).toEqual(
    expect.arrayContaining(['contradictedCompletion', 'escapedDefect']),
  );
  expect(outcome.flags).toContain('productiveLoop');
  const packet = JSON.stringify(service.packet(run.id));
  for (const phrase of ['Caught regression in dispatch', 'VERDICT 4 NEEDS_FIXES', 'Confirmed escaped defect'])
    expect(packet).toContain(phrase);
  expect(packet).not.toMatch(/fixture|\/Users\/private/);
  expect(packet.length).toBeLessThan(20000);
});

it('counts unchanged repeats separately and avoids promoting repaired issues', () => {
  const { service, run } = setup([
    'VERDICT 1 NEEDS_FIXES\nCaught regression A',
    'Caught regression B',
    'Caught regression B',
    'VERDICT 4 PASS',
  ]);
  service.refresh();
  expect(service.outcome(run.id)).toMatchObject({
    learning: { repeated: 1, urgent: [] },
    flags: ['productiveLoop'],
  });
});

it('keeps structured closure, open risk, missed review and accepted open work', () => {
  const { service, run } = setup(
    [],
    [
      { id: 'e1', kind: 'finding', body: { severity: 'high', checkId: 'S1' } },
      {
        id: 'e2',
        kind: 'closure',
        body: {
          stage: 'limit',
          status: 'blocked',
          candidateDigest: candidate,
          reasons: ['Missing final suite'],
          route: 'review',
        },
      },
    ],
  );
  run.steps[0].status = 'limit_accepted';
  run.definition.steps[0].reviewCapability = 'independent';
  service.refresh();
  expect(service.outcome(run.id).learning).toMatchObject({
    candidate,
    urgent: expect.arrayContaining(['highRisk', 'missedReview', 'proofGap', 'acceptedLimit']),
  });
  expect(JSON.stringify(service.packet(run.id).quality)).toContain('Missing final suite');
});

it('preserves the legacy packet shape with redacted step names and no quality records', () => {
  const { service, run } = setup(['Phone check pending']);
  run.definition.steps[0].name = 'Verify /home/private/demo';
  const packet = service.packet(run.id);
  expect(JSON.stringify(packet)).not.toContain('/home/private/demo');
  expect(packet).not.toHaveProperty('quality');
});
it('retains critical proof gaps on stopped attempts and distinguishes them from final scoring', () => {
  const { service, run, add } = setup(['Phone check pending']);
  const prior = { ...run, status: 'stopped', id: randomUUID(), createdAt: '2026-12-15T00:00:00.000Z' };
  add(prior);
  service.refresh();
  expect(service.outcome(prior.id).learning.urgent).toContain('proofGap');
  expect(service.outcome(prior.id).flags).toEqual([]);
});
it('flags an unresolved limit in an older workflow even without structured evidence', () => {
  const { service, run } = setup(['Round limit reached with work still open.']);
  run.steps[0].status = 'limit_accepted';
  service.refresh();
  expect(service.outcome(run.id).learning.urgent).toContain('acceptedLimit');
});

it('bundles paged evidence with full owner answer and contradictory tail for the workflow model', () => {
  const { service, run } = setup(
    ['x'.repeat(190000) + '\nVERDICT 3 NEEDS_FIXES'],
    [],
    [{ id: 1, stepName: 'Verify', pass: 3, questions: 'Which?', answer: 'Check it again' }],
  );
  const packet = service.bundle(run.id);
  expect(packet.chunks.length).toBeGreaterThan(2);
  expect(packet.contrary).toBe(true);
  expect(packet.sources.find((s) => s.id === 'answer:1').text).toBe('Check it again');
  expect(packet.sources.find((s) => s.id === 'note:1').text).toContain('VERDICT 3 NEEDS_FIXES');
  expect(JSON.stringify(packet.sources)).not.toContain('undefined');
  expect(() => service.bundle(randomUUID())).toThrow(/no longer exists/);
});
