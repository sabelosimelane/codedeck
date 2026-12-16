import { it, expect, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import Database from 'better-sqlite3';
import { createTeamObservations } from '../pipelines/team-observations.js';
import { createNoteStore } from '../pipelines/note-store.js';
import { createAnswerStore } from '../pipelines/answer-store.js';
import { createReviewStore } from '../pipelines/review-store.js';
import { createQualityStore } from '../pipelines/quality-store.js';
import express from 'express';
import request from 'supertest';
import { mountTeamScoring } from '../routes/team-scoring.js';
import { teamScoreResponse } from '../../shared/team-score-responses.mjs';
import { createDecisionStore } from '../pipelines/decision-store.js';
const stamp = '2026-11-20T09:05:00.000Z';
function fixture() {
  const db = new Database(':memory:');
  const run = {
    id: randomUUID(),
    workflowId: randomUUID(),
    project: 'Demo',
    status: 'complete',
    input: 'Rotate the image',
    createdAt: '2026-11-20T09:00:00.000Z',
    updatedAt: stamp,
    finishedAt: stamp,
    definition: { workflowRevision: 2, workflowName: 'Repair', steps: [{ role: 'Fix' }] },
  };
  const agentId = randomUUID(),
    teamId = randomUUID();
  const origin = {
    teamId,
    teamName: 'Builders',
    teamRevision: 2,
    mixed: false,
    trialId: null,
    workload: 'key',
    configuration: [
      {
        stepIndex: 0,
        stepName: 'Fix',
        role: 'Fix',
        source: 'team',
        teamId,
        teamRevision: 2,
        provider: null,
        model: null,
        effort: null,
        agentId,
        agentRevision: 3,
      },
    ],
    attempts: [],
  };
  const outcome = {
    id: run.id,
    status: 'complete',
    at: stamp,
    activeMs: 1200,
    elapsedMs: 2000,
    steps: [{ activeMs: 1200 }],
  };
  const store = { attributedIds: () => [run.id], attribution: () => origin, get: () => run };
  const notes = createNoteStore(db),
    answers = createAnswerStore(db),
    reviews = createReviewStore(db);
  const note = notes.add({
    runId: run.id,
    stepIndex: 0,
    attempt: 1,
    pass: 1,
    stepName: 'Verify',
    summary: 'Device rotation',
    content: 'Observed 90 degrees on phone.',
    status: 'written',
  });
  const deps = {
    db,
    runs: store,
    teams: { list: () => [{ id: teamId, name: 'Builders', revision: 2 }] },
    notes,
    answers,
    reviews,
    improvements: {
      reviewerRevision: () => 1,
      outcomes: () => [outcome],
      reviewDelivery: vi.fn(async (id, rev, packet, accept) => {
        expect(packet.sources.some((s) => s.text.includes('90 degrees'))).toBe(true);
        accept({
          complete: true,
          criteria: [
            {
              text: run.input,
              source: 'request',
              verdict: 'met',
              proof: [
                {
                  source: 'note:' + note.id,
                  check: 'Device rotation',
                  quote: 'Observed 90 degrees on phone.',
                },
              ],
            },
          ],
        });
        return true;
      }),
    },
  };
  return { service: createTeamObservations(deps), deps, run, origin };
}
it('shows speed before verification, assesses once, and updates scores from a cited owner correction', async () => {
  const { service, deps, run } = fixture();
  expect(service.cards()[0].score.metrics.accuracy.value).toBe(null);
  await service.assessNext();
  await service.assessNext();
  expect(deps.improvements.reviewDelivery).toHaveBeenCalledTimes(1);
  const detail = service.detail(run.id);
  expect(detail).toMatchObject({ verdict: 'met', request: run.input, activeMs: 1200, revision: 1 });
  expect(service.cards()[0].score.metrics.accuracy.value).toBe(1);
  expect(service.cards()[0].score.metrics.elapsedMs.value).toBe(300000);
  service.correct(run.id, detail.signature, {
    revision: 1,
    text: run.input,
    verdict: 'missed',
    reason: 'On my phone the image remained upright.',
  });
  expect(service.cards()[0].score.metrics.accuracy.value).toBe(0);
  expect(service.cards()[0].asAssessed).toEqual({ met: 1, missed: 0, unverified: 0 });
  expect(service.history(run.id)).toHaveLength(2);
  expect(() => service.correct(run.id, 'stale', {})).toThrow(/changed/);
});
it('accounts for mixed and unfinished runs and shows empty teams without inheriting historical scores', async () => {
  const { service, run, origin, deps } = fixture();
  origin.mixed = true;
  expect(service.cards()[0].score.mixed).toBe(1);
  expect(service.runs()[0].mixed).toBe(true);
  origin.mixed = false;
  run.status = 'running';
  expect(service.cards()[0].score.unfinished).toBe(1);
  await service.assessNext();
  expect(deps.improvements.reviewDelivery).not.toHaveBeenCalled();
  deps.runs.attributedIds = () => [];
  expect(service.cards()[0].score.total).toBe(0);
});
it('identifies each scorecard configuration and counts only attributable attempt timing on mixed runs', () => {
  const { service, origin } = fixture();
  Object.assign(origin, {
    mixed: true,
    attempts: [
      { teamId: origin.teamId, teamRevision: 2, role: 'Fix', activeMs: 555 },
      { teamId: randomUUID(), role: 'Fix', activeMs: 9000 },
    ],
  });
  const [card] = service.cards();
  expect(card.configuration).toEqual(origin.configuration);
  expect(card.score.roles[0].activeMs).toBe(555);
  expect(service.detail(service.runs()[0].id).attempts).toHaveLength(2);
});
it('redacts credentials from evidence before reviewing, returning, or persisting packets', async () => {
  const { service, deps, run } = fixture();
  run.input = 'Rotate the image. api_key=example-test-value';
  expect(service.detail(run.id).request).not.toContain('example-test-value');
  deps.improvements.reviewDelivery = vi.fn(async (_id, _rev, packet, accept) => {
    expect(JSON.stringify(packet)).not.toContain('example-test-value');
    accept({ complete: false, criteria: [] });
    return true;
  });
  await service.assessNext();
  expect(JSON.stringify(service.history(run.id))).not.toContain('example-test-value');
});

function writeNote(deps, run, content, status = 'written') {
  return deps.notes.add({
    runId: run.id,
    stepIndex: 0,
    attempt: 1,
    pass: 2,
    stepName: 'Verify',
    status,
    summary: status === 'written' ? 'Verified' : null,
    content,
  });
}
it('rejects a review and a stale owner decision when final notes arrive during assessment', async () => {
  const { service, deps, run } = fixture();
  const original = service.detail(run.id);
  deps.improvements.reviewDelivery.mockImplementationOnce(async (_id, _rev, _packet, accept) => {
    writeNote(deps, run, 'Final device check found no rotation.');
    accept({ complete: false, criteria: [] });
  });
  await expect(service.assessNext()).rejects.toThrow(/changed/);
  expect(service.history(run.id)).toEqual([]);
  expect(() =>
    service.correct(run.id, original.signature, {
      revision: 0,
      text: run.input,
      verdict: 'met',
      reason: 'Observed rotation.',
    }),
  ).toThrow(/changed/);
  expect(service.detail(run.id).signature).not.toBe(original.signature);
  await service.assessNext();
  expect(service.history(run.id)).toHaveLength(1);
});
it('keeps owner corrections and reassesses other criteria after new evidence on the same delivery', async () => {
  const { service, deps, run } = fixture();
  run.input = 'Rotate the image and save the result';
  const saved = writeNote(deps, run, 'Reopened saved copy. File persisted on disk.');
  const met = (text) => ({
    text,
    source: 'request',
    verdict: 'met',
    proof: [
      text === 'save the result'
        ? { source: 'note:' + saved.id, check: 'Reopened saved copy', quote: 'File persisted on disk.' }
        : { source: 'note:1', check: 'Device rotation', quote: 'Observed 90 degrees on phone.' },
    ],
  });
  const model = vi.fn(async (_id, _rev, _packet, accept) =>
    accept({ complete: true, criteria: [met('Rotate the image'), met('save the result')] }),
  );
  deps.improvements.reviewDelivery = model;
  await service.assessNext();
  const before = service.detail(run.id);
  const oldDelivery = service.observations()[0].deliverySignature;
  service.correct(run.id, before.signature, {
    revision: 1,
    text: 'Rotate the image',
    verdict: 'missed',
    reason: 'On my phone the image remained upright.',
  });
  writeNote(deps, run, 'Additional verification now available.');
  const fresh = service.detail(run.id);
  expect(fresh.signature).not.toBe(before.signature);
  expect(service.observations()[0].deliverySignature).toBe(oldDelivery);
  expect(fresh.criteria.map((c) => c.verdict)).toEqual(['missed', 'unverified']);
  expect(fresh.sources.some((s) => s.text.includes('Additional verification'))).toBe(true);
  await service.assessNext();
  expect(model).toHaveBeenCalledTimes(2);
  expect(service.detail(run.id).criteria.map((c) => c.verdict)).toEqual(['missed', 'met']);
  expect(service.history(run.id).map((r) => r.author)).toEqual(['reviewer', 'owner', 'reviewer']);
  run.finishedAt = '2026-11-20T09:10:00.000Z';
  expect(service.observations()[0].deliverySignature).not.toBe(oldDelivery);
  await service.assessNext();
  expect(service.detail(run.id).criteria.map((c) => c.verdict)).toEqual(['met', 'met']);
});
it('keeps written proof past unchanged pass records and identifies the question separately from the answer', () => {
  const { service, deps, run } = fixture();
  for (let i = 0; i < 12; i++) writeNote(deps, run, null, 'unchanged');
  deps.answers.add({
    runId: run.id,
    stepIndex: 0,
    stepName: 'Clarify',
    pass: 2,
    questions: 'Should a missing tag prompt?',
    answer: 'Yes.',
  });
  const sources = service.detail(run.id).sources;
  expect(sources).toContainEqual({ id: 'answer:1', text: 'Yes.' });
  expect(sources.find((s) => s.id === 'question:1')?.text).toMatch(/Clarify.*2[\s\S]*missing tag prompt/);
  expect(sources.some((s) => s.text.includes('Observed 90 degrees'))).toBe(true);
});

function journalFixture() {
  const f = fixture();
  const { run, deps } = f;
  run.input = 'docs/specifications/save.md';
  deps.db.exec('CREATE TABLE pipeline_runs(id TEXT PRIMARY KEY)');
  deps.db.prepare('INSERT INTO pipeline_runs VALUES(?)').run(run.id);
  const quality = (deps.runs.quality = createQualityStore(deps.db));
  const snapshot = quality.appendSnapshot(run.id, {
    digest: 'a'.repeat(64),
    body: {
      requirements: [{ id: 'AC1', excerpt: 'Save once', applicability: 'required' }],
      coverage: { status: 'complete' },
    },
  });
  const candidateDigest = 'b'.repeat(64);
  const append = (kind, body) =>
    quality.appendEvent({
      runId: run.id,
      snapshotId: snapshot.id,
      kind,
      body,
      actor: kind === 'check' ? 'agent:Test' : 'server',
      dedupeKey: randomUUID(),
    });
  const check = (outcome = 'pass') =>
    append('check', {
      protocol: 'test-v1',
      stepIndex: 0,
      attempt: 1,
      pass: 1,
      candidateDigest,
      snapshotDigest: snapshot.digest,
      checkId: 'AC1',
      outcome,
      proof: {
        checkId: 'AC1',
        risk: 'duplicates',
        scenario: 'Save twice',
        assertion: 'Single row',
        expectedFailure: 'Duplicate',
        observed: outcome === 'pass' ? 'Single record persisted' : 'Two records persisted',
        outcome,
        procedure: 'Save twice',
        evidence: 'app.js',
        disposition: outcome === 'pass' ? null : 'fix duplicates',
        contract: null,
        baseline: null,
        repair: null,
      },
    });
  const close = () =>
    append('closure', {
      version: 1,
      stepIndex: 0,
      attempt: 1,
      status: 'verified',
      stage: 'completion',
      candidateDigest,
      route: null,
      reasons: [],
      deferrals: [],
    });
  deps.improvements.reviewDelivery = vi.fn(async (_id, _rev, packet, accept) => {
    const req = packet.sources.find((s) => s.id === 'requirement:1');
    const proof = packet.sources.find(
      (s) => s.id.startsWith('event:') && s.text.includes('Single record persisted'),
    );
    accept({
      complete: true,
      criteria:
        req && proof
          ? [
              {
                source: req.id,
                text: req.text,
                verdict: 'met',
                proof: [{ source: proof.id, quote: 'Single record persisted' }],
              },
            ]
          : [],
    });
    return true;
  });
  return { ...f, check, close };
}
it('A11 serves the actual verified requirement over HTTP and invalidates a stale assessment', async () => {
  const { service, run, check, close, deps } = journalFixture();
  check();
  close();
  await service.assessNext();
  const app = express();
  mountTeamScoring({ router: app, service: { ...service, trials: { list: () => [] } }, route: (fn) => fn });
  const res = await request(app)
    .get('/api/pipelines/improvements/teams/runs/' + run.id)
    .expect(200);
  teamScoreResponse.detail(res.body);
  teamScoreResponse.scorecards(service.cards());
  teamScoreResponse.history(service.history(run.id));
  expect(res.body).toMatchObject({
    verdict: 'met',
    assessment: { coverageComplete: true, status: 'assessed', policyVersion: 2 },
    criteria: [{ text: 'Save once' }],
  });
  expect(service.cards()[0].score.requirements).toMatchObject({ total: 1, met: 1 });
  check('fail');
  expect(service.detail(run.id).verdict).toBe('unverified');
  deps.improvements.reviewDelivery = async (_id, _rev, _packet, accept) =>
    accept({ complete: true, criteria: [] });
  await service.assessNext();
  expect(service.detail(run.id)).toMatchObject({ verdict: 'missed', assessment: { originalVerdict: 'met' } });
  expect(service.history(run.id)).toHaveLength(2);
});
it('A11 checkpoints bounded chunks and preserves the middle note across restart', async () => {
  const { service, run, deps, check, close } = journalFixture();
  writeNote(deps, run, 'x'.repeat(95000) + '\nNEEDS FIXES middle\n' + 'z'.repeat(95000) + 'tail result');
  for (let i = 0; i < 5; i++) writeNote(deps, run, 'later retry ' + i);
  check();
  close();
  await service.assessNext();
  expect(service.detail(run.id)).toMatchObject({
    verdict: 'unverified',
    assessment: { chunksComplete: 1, status: 'incomplete' },
  });
  deps.improvements.reviewerRevision = () => 2;
  const restarted = createTeamObservations(deps);
  for (let i = 0; i < 6; i++) await restarted.assessNext();
  const packets = deps.improvements.reviewDelivery.mock.calls.map((c) => c[2]);
  expect(new Set(deps.improvements.reviewDelivery.mock.calls.map((c) => c[4]))).toEqual(new Set([1]));
  expect(new Set(packets.map((p) => p.manifest.id)).size).toBe(packets.length);
  expect(JSON.stringify(packets)).toContain('NEEDS FIXES middle');
  expect(JSON.stringify(packets)).toContain('tail result');
  expect(restarted.detail(run.id).verdict).toBe('met');
  expect(restarted.history(run.id)).toHaveLength(1);
});
it('reports absent source coverage, reviewer outages and deferred budget without fabricating criteria', async () => {
  const { service, run, deps } = fixture();
  run.input = 'docs/todos/missing.md';
  deps.improvements.reviewDelivery = async () => false;
  await service.assessNext();
  expect(service.detail(run.id)).toMatchObject({
    criteria: [],
    assessment: { status: 'deferred', coverageComplete: false },
  });
  expect(service.detail(run.id).assessment.assessmentReason).toMatch(/requirement/i);
  writeNote(deps, run, 'new input');
  deps.improvements.reviewDelivery = async () => {
    throw new Error('private error');
  };
  await expect(service.assessNext()).rejects.toThrow('private error');
  expect(service.detail(run.id).assessment.status).toBe('failed');
  expect(JSON.stringify(service.detail(run.id))).not.toContain('private error');
});
it('excludes benchmark evidence and mixed work of a different revision', () => {
  const { service, run, origin } = fixture();
  origin.mixed = true;
  origin.attempts = [{ teamId: origin.teamId, teamRevision: 1, role: 'Fix', activeMs: 400 }];
  expect(service.observations()[0].steps).toEqual([]);
  run.purpose = 'benchmark';
  expect(service.observations()).toEqual([]);
  expect(() => service.detail(run.id)).toThrow(/not found/);
});
it('resolves authoritative linked runs while excluding unrelated projects, benchmarks and later deliveries', async () => {
  const { deps, run, service } = fixture();
  run.taskId = randomUUID();
  const earlier = {
    ...run,
    id: randomUUID(),
    status: 'stopped',
    createdAt: '2026-11-19T08:30:00.000Z',
    input: 'Preserve manual selection',
  };
  const later = {
    ...earlier,
    id: randomUUID(),
    createdAt: '2026-11-21T09:00:00.000Z',
    input: 'future detail',
  };
  deps.runs.list = () => [
    run,
    earlier,
    later,
    { ...earlier, id: randomUUID(), project: 'Other', input: 'wrong project' },
    { ...earlier, id: randomUUID(), purpose: 'benchmark', input: 'wrong measurement' },
  ];
  const first = service.detail(run.id);
  expect(JSON.stringify(first.sources)).toContain('Preserve manual selection');
  expect(JSON.stringify(first.sources)).not.toMatch(/wrong|future/);
  writeNote(deps, earlier, 'Earlier mid-task rejection');
  expect(service.detail(run.id).signature).not.toBe(first.signature);
});
it('shows missing model and known unverified requirements independently', async () => {
  const { service, deps, run } = journalFixture();
  deps.improvements.status = () => ({ configured: false });
  deps.improvements.reviewDelivery = async () => false;
  await service.assessNext();
  const detail = service.detail(run.id);
  expect(detail.assessment.assessmentReason).toMatch(/No review model/);
  expect(detail.criteria).toMatchObject([{ text: 'Save once', verdict: 'unverified' }]);
  expect(service.cards()[0].score.requirements).toMatchObject({ total: 1, unverified: 1 });
});

it('includes redacted agent decisions as context without presenting them as owner approval', () => {
  const { deps, run, service } = fixture();
  const before = service.detail(run.id);
  const store = createDecisionStore(deps.db);
  store.add({
    runId: run.id,
    stepIndex: 0,
    stepName: 'Verify',
    pass: 1,
    questions: 'Skip browser?',
    truncated: false,
    answer: 'Agent chose local only. api_key=example-test-value',
  });
  const next = service.detail(run.id);
  expect(next.signature).not.toBe(before.signature);
  expect(next.sources.find((s) => s.id.startsWith('decision:'))?.text).toMatch(/Agent decision.*local only/s);
  expect(JSON.stringify(next)).not.toContain('example-test-value');
});
it.each([
  ['rubric_revision', 0],
  ['manifest', 'broken'],
  ['completed', -1],
  ['total', 0],
  ['status', 'unknown'],
  ['reason', ''],
])('rejects corrupt %s in assessment progress', async (field, value) => {
  const { service, run, deps } = fixture();
  await service.assessNext();
  deps.db.prepare('UPDATE team_assessment_progress SET ' + field + '=?').run(value);
  expect(() => service.detail(run.id)).toThrow(/assessment progress/);
});
it('rejects corrupt chunk identity on restart without accepting the remaining chunks', async () => {
  const { service, run, deps, check, close } = journalFixture();
  writeNote(deps, run, 'q'.repeat(98000));
  check();
  close();
  await service.assessNext();
  deps.db.prepare('UPDATE team_assessment_chunks SET chunk_id=?').run('bad');
  await expect(createTeamObservations(deps).assessNext()).rejects.toThrow(/chunk/);
  expect(service.history(run.id)).toHaveLength(0);
});

it('bounds failed reviewer calls per evidence revision without charging unavailable slots', async () => {
  const { run, deps } = fixture();
  let time = Date.parse(stamp);
  const service = createTeamObservations({ ...deps, now: () => new Date(time).toISOString() });
  const review = (deps.improvements.reviewDelivery = vi.fn(async () => false));
  const advance = () => {
    time += 86400000;
  };
  for (let i = 0; i < 3; i++) {
    await service.assessNext();
    advance();
  }
  review.mockImplementation(async () => {
    throw new Error('bad citation');
  });
  for (let i = 0; i < 3; i++) {
    await expect(service.assessNext()).rejects.toThrow('bad citation');
    advance();
  }
  await service.assessNext();
  expect(review).toHaveBeenCalledTimes(6);
  expect(service.detail(run.id).assessment.assessmentReason).toMatch(/3 attempts/);
  writeNote(deps, run, 'Fresh check');
  await expect(service.assessNext()).rejects.toThrow('bad citation');
  expect(review).toHaveBeenCalledTimes(7);
});
it.each([
  ['token', 'bad'],
  ['attempts', -1],
  ['next_at', 'not a date'],
  ['signature', 'bad'],
])('guards persisted reviewer job %s before dispatch', async (field, value) => {
  const { service, deps } = fixture();
  deps.improvements.reviewDelivery = vi.fn(async () => false);
  await service.assessNext();
  deps.db.prepare('UPDATE team_assessment_jobs SET ' + field + '=?').run(value);
  await expect(service.assessNext()).rejects.toThrow(/reviewer job/);
  expect(deps.improvements.reviewDelivery).toHaveBeenCalledTimes(1);
});

it('fails closed if a saved chunk manifest changes without an evidence revision', async () => {
  const { service, deps, run, check, close } = journalFixture();
  writeNote(deps, run, 'x'.repeat(95000));
  check();
  close();
  await service.assessNext();
  deps.db.prepare('UPDATE team_assessment_progress SET manifest=?').run('f'.repeat(64));
  await expect(createTeamObservations(deps).assessNext()).rejects.toThrow(/manifest/);
  expect(service.history(run.id)).toHaveLength(0);
});
it('detects a reviewer returning no result instead of recording apparent success', async () => {
  const { service, deps, run } = fixture();
  deps.improvements.reviewDelivery = async () => true;
  await expect(service.assessNext()).rejects.toThrow(/result/);
  expect(service.detail(run.id).assessment.status).toBe('failed');
});

it('keeps a deferred team attempt eligible exactly at the team budget reset', async () => {
  const { deps, run } = fixture();
  let time = stamp;
  const service = createTeamObservations({ ...deps, now: () => time });
  const reset = '2026-11-21T00:00:00.000Z';
  deps.improvements.teamBudgetReset = () => reset;
  const call = (deps.improvements.reviewDelivery = vi.fn(async () => false));
  await service.assessNext();
  expect(service.detail(run.id).assessment.assessmentReason).toContain(reset);
  time = '2026-11-20T23:59:59.000Z';
  await service.assessNext();
  expect(call).toHaveBeenCalledTimes(1);
  time = reset;
  deps.improvements.teamBudgetReset = () => null;
  await service.assessNext();
  expect(call).toHaveBeenCalledTimes(2);
});

it('A12 appends an owner-confirmed escape once and restores the latest owner correction on retraction', async () => {
  const { deps, run, check, close } = journalFixture();
  check();
  close();
  let active = [];
  const service = createTeamObservations({ ...deps, links: { active: () => active } });
  await service.assessNext();
  const original = service.detail(run.id);
  expect(original.verdict).toBe('met');
  const op = randomUUID();
  const record = {
    id: op,
    originRun: run.id,
    sourceRun: randomUUID(),
    action: 'confirm',
    status: 'confirmed',
    checkId: 'AC1',
    candidateDigest: 'b'.repeat(64),
    findingKey: 'dup',
    proof: 'Duplicate on original candidate',
    failure: 'Saved twice',
    createdAt: stamp,
    phase: null,
    cause: null,
    risk: null,
    prevention: null,
    severity: 'high',
    reason: 'Reproduced',
    revision: 2,
    expectedRevision: 1,
    operationId: op,
  };
  const change = (next, decision = record) => {
    const before = active;
    active = next;
    service.linkChanged({ originRun: run.id, before, after: active, record: decision });
  };
  change([record]);
  const linked = service.detail(run.id);
  teamScoreResponse.detail(linked);
  expect(linked).toMatchObject({
    revision: 2,
    verdict: 'missed',
    assessment: { originalVerdict: 'met' },
    criteria: [{ text: 'Save once', verdict: 'missed' }],
  });
  expect(service.cards()[0].score.metrics.accuracy.value).toBe(0);
  const second = randomUUID();
  change([record], { ...record, id: second, operationId: second, sourceRun: randomUUID() });
  expect(service.history(run.id)).toHaveLength(2);
  service.correct(run.id, linked.signature, {
    revision: 2,
    text: 'Save once',
    verdict: 'unverified',
    reason: 'Later owner correction',
  });
  expect(service.detail(run.id).verdict).toBe('missed');
  change([], { ...record, status: 'retracted', action: 'retract' });
  expect(service.detail(run.id)).toMatchObject({
    verdict: 'unverified',
    assessment: { originalVerdict: 'met' },
  });
  const history = service.history(run.id);
  teamScoreResponse.history(history);
  expect(history.map((r) => r.criteria[0].verdict)).toEqual(['met', 'missed', 'unverified', 'unverified']);
  expect(history[1].assessmentReason).toContain('dup');
  expect(deps.improvements.reviewDelivery).toHaveBeenCalledTimes(1);
});
it('rejects malformed link callbacks before changing the delivery', () => {
  const { service, run } = fixture();
  for (const change of [
    { originRun: null },
    { originRun: run.id, before: null },
    { originRun: run.id, before: [], after: null },
    { originRun: run.id, before: [], after: [], record: null },
  ]) {
    expect(() => service.linkChanged(change)).toThrow(/Invalid .*link/);
  }
  expect(service.history(run.id)).toEqual([]);
});

it('allows a confirmed miss before initial review without inventing an original assessment or exposing the proof in aggregate rows', async () => {
  const { deps, run, check, close } = journalFixture();
  check();
  close();
  const id = randomUUID();
  const record = {
    id,
    operationId: id,
    originRun: run.id,
    sourceRun: randomUUID(),
    action: 'confirm',
    status: 'confirmed',
    checkId: 'AC1',
    candidateDigest: 'b'.repeat(64),
    findingKey: 'dup',
    proof: 'Distinct owner proof',
    failure: 'Saved twice',
    createdAt: stamp,
    phase: null,
    cause: null,
    risk: null,
    prevention: null,
    severity: 'high',
    reason: 'Reproduced',
    revision: 2,
    expectedRevision: 1,
  };
  const service = createTeamObservations({ ...deps, links: { active: () => [record] } });
  service.linkChanged({ originRun: run.id, before: [], after: [record], record });
  const row = service.detail(run.id);
  expect(row).toMatchObject({ revision: 1, verdict: 'missed', assessment: { originalVerdict: null } });
  teamScoreResponse.detail(row);
  expect(JSON.stringify(service.cards())).not.toContain('Distinct owner proof');
  expect(JSON.stringify(service.runs())).not.toContain('Distinct owner proof');
  await service.assessNext();
  expect(service.detail(run.id)).toMatchObject({
    revision: 2,
    verdict: 'missed',
    assessment: { originalVerdict: 'met' },
  });
  expect(service.history(run.id).map((entry) => entry.criteria[0].verdict)).toEqual(['missed', 'met']);
});

it('A12 persists two sources through the actual quality journal, scores once and restores after last retraction', async () => {
  const { createQualityLinks } = await import('../pipelines/quality-links.js');
  const { deps, run, check, close } = journalFixture();
  run.definition.closureCapability = 'delivery-v1';
  run.purpose = 'work';
  const later = ['report-v1', 'delivery-v1'].map((closureCapability) => ({
    ...run,
    id: randomUUID(),
    input: 'Inspect ' + run.id,
    finishedAt: '2026-11-21T00:00:00.000Z',
    definition: { ...run.definition, closureCapability },
  }));
  for (const source of later) deps.db.prepare('INSERT INTO pipeline_runs VALUES(?)').run(source.id);
  deps.runs.list = () => [run, ...later];
  deps.runs.get = (id) => deps.runs.list().find((r) => r.id === id);
  check();
  close();
  const links = createQualityLinks({
    db: deps.db,
    runs: deps.runs,
    onChange: (event) => team.linkChanged(event),
  });
  const team = createTeamObservations({ ...deps, links });
  const body = {
    originRun: run.id,
    findingKey: 'x'.repeat(96),
    candidateDigest: 'b'.repeat(64),
    checkId: 'AC1',
    reason: 'later review',
    proof: 'Reproduced twice',
    severity: 'high',
    failure: 'Double save',
    phase: null,
    risk: null,
    cause: null,
    prevention: null,
  };
  const decide = (index, action, expectedRevision) =>
    links.write({ ...body, sourceRun: later[index].id, operationId: randomUUID(), action, expectedRevision });
  for (const i of [0, 1]) {
    decide(i, 'propose', 0);
    decide(i, 'confirm', 1);
  }
  expect(team.detail(run.id).verdict).toBe('missed');
  expect(team.history(run.id)).toHaveLength(1);
  await team.assessNext();
  expect(team.detail(run.id)).toMatchObject({ verdict: 'missed', assessment: { originalVerdict: 'met' } });
  decide(0, 'retract', 2);
  expect(team.detail(run.id).verdict).toBe('missed');
  decide(1, 'retract', 2);
  expect(team.history(run.id)).toHaveLength(3);
  expect(team.detail(run.id).verdict).toBe('met');
  expect(links.history()).toHaveLength(6);
});
