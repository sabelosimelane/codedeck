/** What Verify reused and what it had to do again, in the quality journal of an adaptive run (Phase 4, note P4-5). */
import { afterEach, describe, expect, it } from 'vitest';
import Database from 'better-sqlite3';
import { createHash, randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { obligationsFile } from '../../shared/adaptive-workflow.mjs';
import { OBJECTIVE_KINDS, validateObjectiveRecord } from '../../shared/objective-records.mjs';
import { compareProofs } from '../pipelines/proof-reuse.js';
import { assessChecks, decideClosure } from '../pipelines/closure-decision.js';
import { NOT_OBJECTIVE } from '../pipelines/objective-journal.js';
import { createObjectiveProjection } from '../pipelines/objective-projection.js';
import { createRunStore } from '../pipelines/run-store.js';
import { prepareTest } from '../pipelines/test-protocol.js';
import { createLocalManifest } from '../pipelines/review-protocol.js';

const NOTES = '.codedeck/runs/abcdef12';
const OLD = 'a'.repeat(64);
const NEW = 'b'.repeat(64);
const SNAP = 'd'.repeat(64);
const BASE = '1'.repeat(40);
const START = '2026-03-01T10:00:00.000Z';
const cleanup = [];
afterEach(() => { cleanup.splice(0).reverse().forEach(fn => fn()); });
const sha = text => createHash('sha256').update(text).digest('hex');

const proofOf = (checkId, extra = {}) => ({
  checkId, risk: 'recovery', scenario: 'Recovery probe', assertion: 'Rejects invalid input', expectedFailure: 'Missing validation', observed: 'Refused',
  outcome: 'pass', procedure: 'Run the probe', evidence: 'app.test.js', disposition: null, contract: null, baseline: null, repair: null, ...extra,
});
const requirement = id => ({ id, excerpt: 'Shows the total', applicability: 'required', critical: false });

describe('adaptive-reuse host: comparing proofs', () => {
  const files = { 'app.js': '1', 'app.test.js': '2', 'contracts/total.json': '3' };
  const inputs = (changes = {}, baseCommit = BASE) => [{
    repository: 'app', baseCommit, files: Object.entries({ ...files, ...changes }).filter(([, digest]) => digest !== null)
      .map(([file, digest]) => [file, digest.length === 1 ? digest.repeat(64) : digest]),
  }];
  const candidateOf = (changes, baseCommit) => ({
    manifestDigest: NEW, repositories: inputs(changes, baseCommit).map(repo => ({ ...repo, inputFiles: repo.files.map(([file, digest]) => ({ path: file, digest })) })),
  });
  const same = { ...candidateOf(), manifestDigest: OLD };
  const snapshotOf = body => ({ id: 'snap', digest: SNAP, body: { requirements: [requirement('R1')], dependencies: [], decisions: [], ...body } });
  const scope = { id: 'scope-1', kind: 'scope', actor: 'server', snapshotId: 'snap', body: { stepIndex: 1, attempt: 1, candidateDigest: OLD, inputs: inputs() } };
  const check = (body = {}, extra = {}) => {
    const proof = proofOf('R1', body.proof);
    return { id: 'check-1', kind: 'check', actor: 'agent:Verify', snapshotId: 'snap',
      body: { protocol: 'test-v1', stepIndex: 1, attempt: 1, pass: 1, candidateDigest: OLD, snapshotDigest: SNAP, checkId: 'R1', outcome: proof.outcome, ...body, proof }, ...extra };
  };
  const compare = (given = {}) => compareProofs({ snapshot: snapshotOf(), events: [scope, check()], candidate: same, testIndex: 1, ...given });
  const only = (decision, reasons, eventId = 'check-1') => [{ checkId: 'R1', eventId, decision, reasons }];

  it('reuses the passing check of an identical candidate', () => {
    expect(compare()).toEqual(only('reused', []));
  });

  it.each([
    ['source', { candidate: candidateOf({ 'app.js': '9' }) }],
    ['source', { candidate: candidateOf({ 'app.js': null }) }],
    ['test', { candidate: candidateOf({ 'app.test.js': '9' }) }],
    ['contract', { candidate: candidateOf({ 'contracts/total.json': '9' }) }],
    ['base', { candidate: candidateOf({}, '2'.repeat(40)) }],
    ['requirement', { events: [scope, check({ snapshotDigest: 'e'.repeat(64) }, { snapshotId: 'older' })] }],
    ['risk', { snapshot: snapshotOf({ requiredSuites: ['R1'] }) }],
    ['evidence', { changedEvidence: new Set(['R1']) }],
    ['finding', { events: [scope, check(), { id: 'finding-1', kind: 'finding', actor: 'agent:Verify', snapshotId: 'snap', body: { findingKey: 'R1', severity: 'high' } }] }],
  ])('names %s as what invalidated a pass', (reason, given) => {
    expect(compare(given)).toEqual(only('invalidated', [reason]));
  });

  it('names a listed source as a contract, and a contract the proof did not use', () => {
    const listed = snapshotOf({ sources: [{ path: 'app.js' }] });
    expect(compare({ snapshot: listed, candidate: candidateOf({ 'app.js': '9' }) })).toEqual(only('invalidated', ['contract']));
    const pinned = snapshotOf({ requirements: [], dependencies: [{ id: 'R1', critical: true, available: true, label: 'contracts/total.json', check: 'Compare the consumer contract with the actual payload' }] });
    const other = { risk: 'contract', contract: { version: '1', source: 'contracts/other.json', level: 'local', validAccepted: true, invalidRefused: true, mockDifference: 'none' } };
    expect(compare({ snapshot: pinned, events: [scope, check({ proof: other })] })).toEqual(only('invalidated', ['contract']));
  });

  it('names every dimension that changed, once', () => {
    expect(compare({ candidate: candidateOf({ 'app.js': '9', 'lib.js': '8', 'app.test.js': '7' }) })).toEqual(only('invalidated', ['source', 'test']));
  });

  it('does not take a file that is absent from the changes over another base for a changed file', () => {
    expect(compare({ candidate: candidateOf({ 'app.js': null }, '2'.repeat(40)) })).toEqual(only('invalidated', ['base']));
    expect(compare({ candidate: candidateOf({ 'app.js': '9' }, '2'.repeat(40)) })).toEqual(only('invalidated', ['base', 'source']));
  });

  it('says that it does not know when nothing was recorded to compare with', () => {
    expect(compare({ candidate: candidateOf(), events: [check()] })).toEqual(only('invalidated', ['missing']));
    expect(compare({ candidate: candidateOf() })).toEqual(only('invalidated', ['missing']));
    const uncompared = [{ ...inputs()[0], files: [['config/x', 'UNCOMPARED']] }];
    expect(compare({ candidate: { manifestDigest: NEW, repositories: [{ repository: 'app', baseCommit: BASE, inputFiles: [{ path: 'config/x', digest: 'UNCOMPARED' }] }] },
      events: [{ ...scope, body: { ...scope.body, inputs: uncompared } }, check()] })).toEqual(only('invalidated', ['missing']));
  });

  it('gives no credit for a check that did not pass, or was never recorded', () => {
    expect(compare({ events: [scope] })).toEqual(only('no_credit', ['missing'], null));
    for (const outcome of ['fail', 'skip', 'flaky'])
      expect(compare({ events: [scope, check({ outcome, proof: { outcome, disposition: 'Seen' } })] })).toEqual(only('no_credit', ['outcome']));
    // An earlier pass does not come back once a later result of the same check failed.
    const failed = { ...check({ outcome: 'fail', proof: { outcome: 'fail', disposition: 'Seen' } }), id: 'check-2' };
    expect(compare({ events: [scope, check(), failed] })).toEqual(only('no_credit', ['outcome'], 'check-2'));
  });

  it('does not count a passing receipt of the developing members as the proof of Verify', () => {
    const receipt = { id: 'receipt-1', kind: 'check', actor: 'server', snapshotId: 'snap',
      body: { checkId: 'R1', outcome: 'pass', result: 'pass', stable: true, candidateDigest: OLD, snapshotDigest: SNAP, stepIndex: 1, attempt: 1 } };
    const anotherStep = check({ stepIndex: 0 });
    for (const event of [receipt, anotherStep]) {
      expect(compare({ events: [scope, event] })).toEqual(only('no_credit', ['purpose'], event.id));
      expect(decideClosure({ snapshot: snapshotOf(), events: [scope, event], candidateDigest: OLD, reviewIndex: null, testIndex: 1, tasksComplete: true, baseCommits: [BASE] }).status).toBe('blocked');
    }
    expect(compare({ events: [scope, { ...receipt, kind: 'check_result' }] })).toEqual(only('no_credit', ['missing'], null));
  });

  it('never credits more than the closing decision does', () => {
    for (const events of [[scope], [scope, check()], [scope, check({ stepIndex: 0 })], [scope, check({ snapshotDigest: 'e'.repeat(64) })]])
      for (const candidate of [same, candidateOf(), candidateOf({ 'app.js': '9' })]) {
        const { reusable } = assessChecks({ snapshot: snapshotOf(), events, candidateDigest: candidate.manifestDigest, testIndex: 1 });
        const credited = compare({ events, candidate }).filter(entry => entry.decision === 'reused').map(entry => entry.checkId);
        expect(credited).toEqual([...reusable]);
      }
  });
});

const agent = () => ({ id: 'c410a1b2-3456-4789-8abc-def012345678', name: 'Builders', launchCommand: 'builders run', resetCommand: '/clear' });
const node = (name, role, repeat, extra = {}) => ({ kind: 'node', name, role, askOwner: false, readOnly: false, approval: false, prompt: 'Do the ' + name, repeat, agent: agent(), ...extra });
const pending = () => ({ status: 'pending', sessionId: null, priorSessionIds: [], attempt: 0, iteration: 0, roundsCompleted: 0, detail: null, startedAt: null, finishedAt: null, elapsedMs: 0 });
const obligations = [{ id: 'O1', source: { path: 'request', digest: sha('x'), line: 1, section: null }, occurrence: 1, text: 'Show the total', phase: null }];
const adaptiveBlock = {
  policy: 'adaptive-v1', intent: 'deliver', obligations, obligationsDigest: sha(obligationsFile({ intent: 'deliver', progressFile: null, obligations })),
  profile: { name: 'builders', revision: sha('profile'), limits: { active: 1, total: 1, minutes: 60, turnMinutes: 30, turnsPerPiece: 8, tokens: null } },
};

/** A real repository, run store and Verify protocol; only the agent is played by the test. */
function stage({ adaptive = true, objective = true, readOnly = false } = {}) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'adaptive-reuse-host-'));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8' }).trim();
  const write = (file, text) => { mkdirSync(path.dirname(path.join(dir, file)), { recursive: true }); writeFileSync(path.join(dir, file), text); };
  git('init', '-q', '-b', 'main');
  git('config', 'user.email', 'ops@example.test');
  git('config', 'user.name', 'ops');
  write('.gitignore', '.codedeck/\n');
  write('app.js', 'export const total = 1;\n');
  git('add', '.');
  git('commit', '-q', '-m', 'start');
  const baseCommit = git('rev-parse', 'HEAD');
  write('app.js', 'export const total = 2;\n');
  write('app.test.js', 'test total\n');

  const db = new Database(':memory:');
  cleanup.push(() => db.close());
  const runs = createRunStore(db, { now: () => START, interruptOnStart: false });
  const steps = [node('Develop', 'Developer', { mode: 'once' }),
    node('Verify', 'Tester', { mode: 'loop_back', toStepIndex: 0, max: 3 }, { readOnly, testCapability: 'test-v1', reviewCapability: 'combined' })];
  const run = runs.create({
    requestId: 'req-' + randomUUID().slice(0, 8), workflowId: 'a2d0b1c2-3456-4789-8abc-def012345678', project: 'Demo', host: 'local', input: 'show the total',
    status: 'pending', stopReason: null, currentStepIndex: 0, error: null,
    definition: { workflowId: 'a2d0b1c2-3456-4789-8abc-def012345678', workflowName: 'Adaptive', workflowRevision: 1, agentsDecide: true, progressFile: null, notesDir: NOTES,
      closureCapability: 'delivery-v1', steps, ...(adaptive && { adaptive: adaptiveBlock }) },
    steps: steps.map(pending), homePath: '/srv/app', worktreePath: dir, worktreeBranch: 'feature/x', baseCommit, worktreeState: 'present', worktreeDetail: null,
    inputRequest: null, taskId: null, finishedAt: null,
    qualitySnapshot: { digest: SNAP, body: { version: 1, requirements: [requirement('R1'), requirement('R2')], dependencies: [], decisions: [] } },
    ...(objective && { objective: { version: 'objective-v1', continuesRunId: null } }),
  });
  const store = runs.quality;
  const buildManifest = createLocalManifest({ qualityStore: store, listRunPlaces: async () => ({ worktrees: [{ repository: 'app', path: dir, baseCommit }] }) });
  const coverage = ['NO TRACE state | pure', 'NO TRACE handoff | none', 'NO TRACE recovery | none', 'NO BOUNDARIES | none', 'NO RETRY local | none', 'NO RETRY service | none',
    'NO RETRY resume | none', 'NO SUPPORT withdrawn | none', 'NO SUPPORT superseded | none', 'NO SUPPORT invalidated | none'];
  const lines = proofs => proofs.map(proof => 'PROOF ' + JSON.stringify(proof));
  let finalNote = null;

  async function attempt(number) {
    const manifest = await buildManifest(run);
    store.appendEvent({ runId: run.id, snapshotId: store.latestSnapshot(run.id).id, kind: 'scope', actor: 'server', dedupeKey: 'scope:' + randomUUID(), body: {
      version: 1, stepIndex: 1, stepName: 'Verify', attempt: number, capability: 'combined', scope: 'whole_change', reason: 'unphased', completionBlocked: false, phase: null, openPhases: 0,
      candidateDigest: manifest.manifestDigest, context: 'fresh', independent: true,
      inputs: manifest.repositories.map(repo => ({ repository: repo.repository, baseCommit: repo.baseCommit, files: repo.inputFiles.map(file => [file.path, file.digest]) })) } });
    const test = await prepareTest({ run, stepIndex: 1, attempt: number, store, buildManifest, readPlan: async () => ({ status: 'absent', required: false, phases: [] }),
      readStepNote: async () => ({ status: 'present', content: finalNote }) });
    return { test, digest: manifest.manifestDigest,
      initial: proofs => write(NOTES + '/01-verify.initial.md', [test.header, ...coverage, ...lines(proofs)].join('\n')),
      unreconciled: () => { finalNote = [test.header, ...lines([proofOf('again')])].join('\n'); },
      final: (proofs, extra = []) => { finalNote = [test.header, 'RECONCILED ' + number, ...lines(proofs), ...extra].join('\n'); } };
  }
  const recorded = () => store.objectives.reuse(run.id).map(record => record.body);
  const count = () => db.prepare('SELECT COUNT(*) FROM quality_events').pluck().get();
  return { db, dir, git, write, runs, run, store, attempt, recorded, count, baseCommit };
}

/** One full attempt of Verify in which the probe and R1 passed. */
async function verified(s, number = 1) {
  const round = await s.attempt(number);
  const probe = proofOf('probe');
  round.initial([probe]);
  expect(await round.test.capture(1)).toMatchObject({ recorded: true });
  round.final([probe, proofOf('R1')]);
  expect(await round.test.confirm(1, 'CONTINUE')).toBeNull();
  return round;
}
/** The first judgement of a later attempt, after which CodeDeck says what is still to be proven. */
async function reconciling(s, number) {
  const round = await s.attempt(number);
  round.initial([proofOf('again')]);
  const answer = await round.test.capture(1);
  expect(answer).toMatchObject({ recorded: true });
  return { ...round, brief: answer.correction };
}
const byCheck = body => Object.fromEntries(body.entries.map(({ checkId, decision, reasons }) => [checkId, [decision, ...reasons]]));

describe('adaptive-reuse host: Verify records its decisions', () => {
  it('reuses a pass on the identical candidate and records it once, however often it is asked', async () => {
    const s = stage();
    const { digest } = await verified(s);
    const before = s.recorded().length;
    const second = await reconciling(s, 2);
    expect(second.digest).toBe(digest);
    expect(second.brief).toContain('Required check IDs: R2');
    second.unreconciled();
    for (let i = 0; i < 3; i += 1) expect(await second.test.confirm(1, 'CONTINUE')).toMatchObject({ correction: second.brief });
    const own = s.recorded().filter(body => body.attempt === 2);
    expect(s.recorded()).toHaveLength(before + 1);
    expect(own).toHaveLength(1);
    expect(own[0]).toMatchObject({ version: 1, objectiveId: s.run.id, stepIndex: 1, attempt: 2, candidateDigest: digest, snapshotDigest: SNAP, previousCandidateDigest: null });
    expect(byCheck(own[0])).toEqual({ probe: ['reused'], R1: ['reused'], R2: ['no_credit', 'missing'] });
    const passed = s.store.listEvents(s.run.id).find(event => event.kind === 'check' && event.body.checkId === 'R1');
    expect(own[0].entries.find(entry => entry.checkId === 'R1').eventId).toBe(passed.id);
    // The same attempt is prepared again after a restart of the backend.
    const again = await s.attempt(2);
    again.unreconciled();
    expect(await again.test.confirm(1, 'CONTINUE')).toMatchObject({ correction: second.brief });
    expect(s.recorded().filter(body => body.attempt === 2)).toHaveLength(1);
  });

  it('writes nothing when a signal is only tried or the instructions are only read', async () => {
    const s = stage();
    await verified(s);
    const second = await s.attempt(2);
    const size = s.count();
    second.initial([proofOf('again')]);
    await second.test.capture(1, { dryRun: true });
    await second.test.reconcile();
    expect(s.count()).toBe(size);
    await second.test.capture(1);
    s.db.exec("DROP TRIGGER quality_events_no_delete; DROP TRIGGER quality_events_no_update");
    s.db.prepare("UPDATE quality_events SET body = json_set(body, '$.attempt', 9) WHERE kind = 'reuse'").run();
    const after = s.count();
    second.unreconciled();
    await second.test.confirm(1, 'CONTINUE', { dryRun: true });
    second.final([proofOf('again')], ['VERDICT 2 PASS']);
    expect(await second.test.confirm(1, 'COMPLETE', { dryRun: true })).toMatchObject({ ok: false });
    expect(s.count()).toBe(after);
  });

  it('names what changed when the next attempt looks at another candidate', async () => {
    const s = stage();
    const { digest } = await verified(s);
    s.write('app.js', 'export const total = 3;\n');
    const second = await reconciling(s, 2);
    expect(second.brief).toMatch(/Required check IDs: .*R1/);
    const own = s.recorded().find(body => body.attempt === 2);
    expect(own).toMatchObject({ candidateDigest: second.digest, previousCandidateDigest: digest });
    expect(byCheck(own)).toMatchObject({ probe: ['invalidated', 'source'], R1: ['invalidated', 'source'] });
  });

  it('invalidates a pass whose recorded evidence was changed', async () => {
    const s = stage();
    const evidence = NOTES + '/evidence/probe.log';
    s.write(evidence, 'refused');
    const first = await s.attempt(1);
    const probe = proofOf('probe', { evidence });
    first.initial([probe]);
    expect(await first.test.capture(1)).toMatchObject({ recorded: true });
    first.final([probe]);
    expect(await first.test.confirm(1, 'CONTINUE')).toBeNull();
    s.write(evidence, 'accepted');
    await reconciling(s, 2);
    expect(byCheck(s.recorded().find(body => body.attempt === 2)).probe).toEqual(['invalidated', 'evidence']);
  });

  it('records a verdict that arrives for an older candidate and never closes on it', async () => {
    const s = stage();
    const round = await s.attempt(1);
    const probe = proofOf('probe');
    round.initial([probe]);
    await round.test.capture(1);
    round.final([probe, proofOf('R1'), proofOf('R2')], ['VERDICT 1 PASS']);
    s.write('app.js', 'export const total = 4;\n');
    const checks = () => s.store.listEvents(s.run.id).filter(event => event.kind === 'check');
    const size = s.count();
    expect(await round.test.confirm(1, 'COMPLETE', { dryRun: true })).toMatchObject({ ok: false });
    expect(s.count()).toBe(size);
    expect(await round.test.confirm(1, 'COMPLETE')).toMatchObject({ ok: false, action: 'blocked' });
    expect(await round.test.confirm(1, 'COMPLETE')).toMatchObject({ ok: false, action: 'blocked' });
    expect(checks()).toEqual([]);
    const late = s.recorded().filter(body => body.previousCandidateDigest === round.digest);
    expect(late).toHaveLength(1);
    expect(late[0].candidateDigest).not.toBe(round.digest);
    expect(byCheck(late[0])).toEqual({ probe: ['invalidated', 'source'], R1: ['invalidated', 'source'], R2: ['invalidated', 'source'] });
    const snapshot = s.store.latestSnapshot(s.run.id);
    const events = s.store.listEvents(s.run.id);
    for (const candidateDigest of [round.digest, late[0].candidateDigest])
      expect(decideClosure({ snapshot, events, candidateDigest, reviewIndex: null, testIndex: 1, tasksComplete: true, baseCommits: [s.baseCommit] }).status).toBe('blocked');
  });

  it('records a first judgement that arrives for an older candidate, and one for older requirements', async () => {
    const s = stage();
    const first = await s.attempt(1);
    first.initial([proofOf('probe')]);
    s.write('app.test.js', 'test another total\n');
    expect(await first.test.capture(1)).toMatchObject({ ok: false, action: 'blocked' });
    expect(byCheck(s.recorded().at(-1))).toEqual({ probe: ['invalidated', 'test'] });
    const second = await s.attempt(2);
    second.initial([proofOf('probe')]);
    s.store.appendSnapshot(s.run.id, { digest: 'e'.repeat(64), body: { version: 1, requirements: [requirement('R9')], dependencies: [], decisions: [] } });
    expect(await second.test.capture(1)).toMatchObject({ ok: false, action: 'blocked', reason: 'Requirements changed during Test' });
    expect(s.recorded().at(-1)).toMatchObject({ snapshotDigest: 'e'.repeat(64), previousCandidateDigest: null });
    expect(byCheck(s.recorded().at(-1))).toEqual({ probe: ['invalidated', 'requirement'] });
  });

  it('does not call a check reused that this very note proves', async () => {
    const s = stage();
    const round = await s.attempt(1);
    const probe = proofOf('probe');
    round.initial([probe]);
    await round.test.capture(1);
    round.final([probe, proofOf('R1')]);
    await round.test.confirm(1, 'COMPLETE');
    expect(s.recorded().flatMap(body => body.entries).filter(entry => entry.decision === 'reused')).toEqual([]);
  });

  it.each([['is not adaptive', { adaptive: false }], ['has no objective', { objective: false }]])('writes nothing for a run that %s and answers it the same', async (_, options) => {
    const s = stage(options);
    const usual = stage();
    const normal = async one => {
      await verified(one);
      const { brief, digest } = await reconciling(one, 2);
      // Only an adaptive run is told where to correct tests, and without a plan that a correction starts a fresh attempt.
      return brief.replace(/^Correct tests only in the copy [^]*?^Never edit the checkout itself.*\n/m, '').replace(/^This overrides earlier instructions about test edits\..*\n/m, '').replaceAll(digest, 'DIGEST').replaceAll(one.baseCommit, 'BASE');
    };
    expect(await normal(s)).toBe(await normal(usual));
    expect(s.recorded()).toEqual([]);
    expect(s.db.prepare("SELECT COUNT(*) FROM quality_events WHERE kind = 'reuse'").pluck().get()).toBe(0);
  });
});

describe('adaptive-reuse host: the journal kind', () => {
  const entry = { checkId: 'R1', eventId: null, decision: 'no_credit', reasons: ['missing'] };
  const valid = { version: 1, objectiveId: randomUUID(), stepIndex: 1, attempt: 1, candidateDigest: NEW, snapshotDigest: SNAP, previousCandidateDigest: OLD, entries: [entry] };
  const wrong = { version: 2, objectiveId: 'x', stepIndex: 33, attempt: 0, candidateDigest: 'x', snapshotDigest: null, previousCandidateDigest: 'x', entries: [] };

  it('is strict in every field and leaves the three kinds of an objective as they were', () => {
    expect(OBJECTIVE_KINDS).toEqual(['objective', 'measurement', 'acceptance']);
    expect(validateObjectiveRecord('reuse', valid)).toEqual(valid);
    for (const field of Object.keys(valid)) {
      const { [field]: _, ...without } = valid;
      expect(() => validateObjectiveRecord('reuse', without)).toThrow(field);
      expect(() => validateObjectiveRecord('reuse', { ...valid, [field]: wrong[field] })).toThrow(field);
    }
    expect(() => validateObjectiveRecord('reuse', { ...valid, note: 'text' })).toThrow('note');
    expect(() => validateObjectiveRecord('reuse', { ...valid, previousCandidateDigest: NEW })).toThrow('previousCandidateDigest');
  });
  it.each([
    ['checkId', { checkId: ' ' }], ['eventId', { eventId: 'x' }], ['decision', { decision: 'credited' }], ['reasons', { reasons: ['because'] }],
    ['reasons', { reasons: [] }], ['reasons', { reasons: ['missing', 'missing'] }], ['reasons', { decision: 'reused', eventId: randomUUID(), reasons: ['missing'] }],
    ['eventId', { decision: 'reused', eventId: null, reasons: [] }], ['extra', { extra: 1 }],
  ])('refuses an entry with a wrong %s', (field, change) => {
    expect(() => validateObjectiveRecord('reuse', { ...valid, entries: [{ ...entry, ...change }] })).toThrow(field);
  });
  it('refuses the same check twice', () => {
    expect(() => validateObjectiveRecord('reuse', { ...valid, entries: [entry, entry] })).toThrow('entries');
  });

  it('refuses a record that names another objective, scope, step or check', async () => {
    const s = stage();
    await verified(s);
    const { objectives } = s.store;
    const passed = s.store.listEvents(s.run.id).find(event => event.kind === 'check' && event.body.checkId === 'R1');
    const body = { ...valid, objectiveId: s.run.id, attempt: 7, entries: [{ checkId: 'R1', eventId: passed.id, decision: 'invalidated', reasons: ['source'] }] };
    const refused = change => { try { objectives.appendReuse(s.run.id, { ...body, ...change }); } catch (error) { return error.field; } return null; };
    expect(refused({ objectiveId: randomUUID() })).toBe('objectiveId');
    expect(refused({ snapshotDigest: 'c'.repeat(64) })).toBe('snapshotDigest');
    expect(refused({ stepIndex: 2 })).toBe('stepIndex');
    expect(refused({ entries: [{ ...body.entries[0], eventId: randomUUID() }] })).toBe('entries');
    expect(refused({ entries: [{ ...body.entries[0], checkId: 'R2' }] })).toBe('entries');
    expect(refused({ entries: [{ checkId: 'R1', eventId: passed.id, decision: 'reused', reasons: [] }] })).toBe('entries');
    expect(refused({ attempt: 0 })).toBe('body');
    expect(objectives.appendReuse(s.run.id, body).replayed).toBe(false);
    expect(objectives.appendReuse(s.run.id, body).replayed).toBe(true);
    expect(() => objectives.appendReuse(randomUUID(), body)).toThrow('objective');
  });

  it('refuses a stored record that was damaged', async () => {
    const s = stage();
    await verified(s);
    s.db.exec('DROP TRIGGER quality_events_no_update');
    s.db.prepare("UPDATE quality_events SET body = json_set(body, '$.attempt', 0) WHERE kind = 'reuse'").run();
    expect(() => s.store.objectives.reuse(s.run.id)).toThrow(/quality_events row .* body.*attempt/);
  });

  it('stays out of the history, the objective, its revision and its records', async () => {
    const s = stage();
    await verified(s);
    const { objectives } = s.store;
    const projection = createObjectiveProjection({ runStore: s.runs, requestStore: { listObjectiveIntake: () => [] }, links: { active: () => [] }, readRunClock: () => [], now: () => START });
    const seen = () => JSON.stringify([s.store.readRunHistory(s.run.id), objectives.read(s.run.id), projection.view(s.run.id), projection.records(s.run.id)]);
    const before = seen();
    objectives.appendReuse(s.run.id, { ...valid, objectiveId: s.run.id, attempt: 7 });
    expect(seen()).toBe(before);
    expect(s.store.readRunHistory(s.run.id).corruptRecords).toEqual([]);
    expect(before).not.toContain('no_credit');
    // The team assessment takes its signature from the events this leaves.
    expect(s.db.prepare(`SELECT COUNT(*) FROM quality_events e WHERE e.kind = 'reuse' AND ${NOT_OBJECTIVE}`).pluck().get()).toBe(0);
  });
});
