import { expect, it } from 'vitest';
import Database from 'better-sqlite3';
import { randomUUID } from 'node:crypto';
import { createQualityStore } from '../pipelines/quality-store.js';
import { createQualityLinks } from '../pipelines/quality-links.js';
import { inspectClosure } from '../pipelines/closure-protocol.js';
import { validateClosure } from '../../shared/closure-evidence.mjs';

async function deliver() {
  const db = new Database(':memory:');
  db.exec('CREATE TABLE pipeline_runs(id TEXT PRIMARY KEY)');
  const store = createQualityStore(db);
  const rows = [];
  for (let i = 1; i <= 2; i++) {
    const id = randomUUID();
    const run = {
      id,
      project: 'X',
      purpose: 'work',
      taskId: randomUUID(),
      input: 'New task',
      status: 'complete',
      finishedAt: '2026-11-0' + i + 'T00:00:00.000Z',
      currentStepIndex: 0,
      steps: [{ attempt: 1 }],
      definition: { closureCapability: 'delivery-v1', steps: [{ testCapability: 'test-v1' }] },
    };
    db.prepare('INSERT INTO pipeline_runs VALUES(?)').run(id);
    rows.push(run);
    const snapshot = store.appendSnapshot(id, {
      digest: 'a'.repeat(64),
      body: { requirements: [{ id: 'A', applicability: 'optional' }, { id: 'D' }], manifest: null },
    });
    store.appendEvent({
      runId: id,
      snapshotId: snapshot.id,
      actor: 'owner',
      trustedOwner: true,
      kind: 'disposition',
      dedupeKey: 'deferred',
      body: { action: 'defer', requirementId: 'D', reason: 'Await hardware' },
    });
    const manifest = {
      complete: true,
      manifestDigest: String(i).repeat(64),
      repositories: [
        {
          repository: 'private-name',
          baseCommit: String(i).repeat(40),
          headCommit: String(i + 1).repeat(40),
          complete: true,
          inheritedUncommitted: false,
          committedFiles: Array.from({ length: 1000 }, (_, n) => ({ path: 'private-name-' + n })),
        },
      ],
    };
    const proof = {
      checkId: 'A',
      outcome: 'pass',
      risk: 'boundary',
      scenario: 'test bounds',
      assertion: 'pass',
      expectedFailure: 'exceeds limit',
      observed: 'passed',
      procedure: 'test',
      evidence: 'report.json',
      disposition: null,
      contract: null,
      baseline: null,
      repair: null,
    };
    store.appendEvent({
      runId: id,
      snapshotId: snapshot.id,
      actor: 'agent:Tester',
      kind: 'check',
      dedupeKey: 'proof',
      body: {
        protocol: 'test-v1',
        stepIndex: 0,
        attempt: 1,
        pass: 1,
        checkId: 'A',
        outcome: 'pass',
        proof,
        snapshotDigest: snapshot.digest,
        candidateDigest: manifest.manifestDigest,
      },
    });
    const result = await inspectClosure({
      run,
      store,
      noteStore: { lastContent: () => 'VERDICT 1 PASS\nPROOF ' + JSON.stringify(proof) },
      buildManifest: () => manifest,
      readPlan: () => ({ status: 'absent' }),
      stage: 'completion',
    });
    expect(result.status).toBe('deferred');
  }
  const links = createQualityLinks({
    db,
    runs: { quality: store, list: () => rows, get: (id) => rows.find((r) => r.id === id) },
  });
  return { links, rows, body: store.readRunHistory(rows[0].id).events.at(-1).body };
}
it('uses completion evidence even with no manifest at preflight and stores bounded opaque identifiers', async () => {
  const { links, rows, body } = await deliver();
  expect(links.candidates(rows[1].id)).toEqual([
    {
      originRun: rows[0].id,
      candidateDigest: '1'.repeat(64),
      reason: expect.stringMatching(/overlap/),
      checks: ['A'],
    },
  ]);
  expect(JSON.stringify(body)).not.toContain('private-name');
  expect(JSON.stringify(body).length).toBeLessThan(40000);
});
it('validates every recorded ancestry field and preserves historical v1', async () => {
  const { body } = await deliver();
  expect(body.version).toBe(2);
  const { ancestry, ...old } = body;
  expect(() => validateClosure({ ...old, version: 1 })).not.toThrow();
  for (const bad of [
    null,
    [],
    [null],
    Array(33).fill(ancestry[0]),
    ...['repository', 'headCommit', 'baseCommit', 'files'].map((field) => [
      { ...ancestry[0], [field]: null },
    ]),
    [{ ...ancestry[0], files: ['secret'] }],
  ]) {
    expect(() => validateClosure({ ...body, ancestry: bad })).toThrow();
  }
});

function awaitingOwner(note, fields = {}) {
  const db = new Database(':memory:');
  db.exec('CREATE TABLE pipeline_runs(id TEXT PRIMARY KEY)');
  const store = createQualityStore(db);
  const id = randomUUID();
  db.prepare('INSERT INTO pipeline_runs VALUES(?)').run(id);
  const run = { id, purpose: 'work', currentStepIndex: 0, steps: [{ attempt: 1 }],
    definition: { closureCapability: 'delivery-v1', steps: [{ testCapability: 'test-v1' }] } };
  const snapshot = store.appendSnapshot(id, { digest: 'a'.repeat(64), body: { requirements: [{ id: 'D' }], manifest: null } });
  const manifest = { complete: true, manifestDigest: '7'.repeat(64),
    repositories: [{ repository: 'app', baseCommit: '1'.repeat(40), headCommit: '2'.repeat(40), complete: true, inheritedUncommitted: false, committedFiles: [] }] };
  const proof = { checkId: 'D', outcome: 'skip', risk: 'boundary', scenario: 'field trial', assertion: 'device answers',
    expectedFailure: 'no answer', observed: 'not run', procedure: 'none', evidence: 'report.json',
    disposition: 'Needs a device', contract: null, baseline: null, repair: null, ...fields };
  const claim = (body) => store.appendEvent({ runId: id, snapshotId: snapshot.id, actor: 'agent:Tester', kind: 'check', dedupeKey: 'claim:' + body.checkId,
    body: { protocol: 'test-v1', stepIndex: 0, attempt: 1, pass: 1, checkId: body.checkId, outcome: body.outcome, proof: body,
      snapshotDigest: snapshot.digest, candidateDigest: manifest.manifestDigest } });
  claim(proof);
  const inspect = () => inspectClosure({ run, store, noteStore: { lastContent: () => note(proof) },
    buildManifest: () => manifest, readPlan: () => ({ status: 'absent' }), stage: 'completion' });
  return { inspect, store, id, claim };
}
const alsoPasses = { checkId: 'list.order', outcome: 'pass', risk: 'boundary', scenario: 'two items', assertion: 'in order', expectedFailure: 'swapped',
  observed: 'in order', procedure: 'npm test', evidence: 'report.json', disposition: null, contract: null, baseline: null, repair: null };
const withPass = (note) => (proof) => note(proof) + '\nPROOF ' + JSON.stringify(alsoPasses);
it('closes over a check no agent could settle, stores it for the owner and refuses a malformed list', async () => {
  const { inspect, store, id, claim } = awaitingOwner(withPass((proof) => 'PROOF ' + JSON.stringify(proof)));
  claim(alsoPasses);
  const unverified = [{ id: 'D', outcome: 'skip', reason: 'Needs a device' }];
  expect(await inspect()).toMatchObject({ status: 'deferred', route: null, reasons: [], deferrals: [], unverified });
  const { body } = store.readRunHistory(id).events.at(-1);
  expect(body).toMatchObject({ status: 'deferred', deferrals: [], unverified });
  const item = unverified[0];
  for (const bad of [[], 'D', [{ id: 'D' }], [{ ...item, id: '' }], [{ ...item, reason: ' ' }], [{ ...item, outcome: 'pass' }], [{ ...item, extra: 1 }], [item, item]])
    expect(() => validateClosure({ ...body, unverified: bad })).toThrow(/unverified/);
  // Checks left open are never a verified or a blocked decision.
  expect(() => validateClosure({ ...body, status: 'verified' })).toThrow();
  expect(() => validateClosure({ ...body, version: 1, status: 'blocked', route: 'test', reasons: ['Open'] })).toThrow();
});
it('leaves a suite that also fails on the base to the owner, and one without that proof to the tester', async () => {
  const failure = '2 tests fail: export.retry, export.timeout';
  const known = { outcome: 'baseline', risk: 'suite', procedure: 'npm test', observed: failure,
    disposition: 'Both fail the same way on the base',
    baseline: { base: '1'.repeat(40), checkId: 'D', environment: 'local', failure } };
  const note = (command) => withPass((proof) => 'PROOF ' + JSON.stringify(proof) + '\nSUITE app | ' + command + ' | exit 1');
  const listed = awaitingOwner(note('npm test'), known);
  listed.claim(alsoPasses);
  expect(await listed.inspect()).toMatchObject({ status: 'deferred', unverified: [{ id: 'D', outcome: 'baseline' }] });
  const unproven = awaitingOwner(note('npm run e2e'), known);
  unproven.claim(alsoPasses);
  const other = await unproven.inspect();
  expect(other).toMatchObject({ status: 'blocked', route: 'test' });
  expect(other).not.toHaveProperty('unverified');
  expect(other.reasons.join(' ')).toMatch(/D \(latest claim: baseline\).*failing suite/);
});
it('stores and returns the failures a run did not cause, and refuses a malformed list', async () => {
  const failure = '2 tests fail: export.retry, export.timeout';
  const passing = { outcome: 'pass', observed: 'device answers', disposition: null };
  const known = { checkId: 'suite.app', outcome: 'baseline', risk: 'suite', scenario: 'full suite', assertion: 'every test passes', expectedFailure: 'one fails',
    observed: failure, procedure: 'npm test', evidence: 'report.json', disposition: 'Both fail the same way on the base', contract: null,
    baseline: { base: '1'.repeat(40), checkId: 'suite.app', environment: 'local', failure }, repair: null };
  const { inspect, store, id, claim } = awaitingOwner(
    (proof) => 'PROOF ' + JSON.stringify(proof) + '\nPROOF ' + JSON.stringify(known) + '\nSUITE app | npm test | exit 1', passing);
  claim(known);
  const knownFailures = [{ id: 'suite.app', observed: failure }];
  expect(await inspect()).toMatchObject({ status: 'verified', knownFailures });
  const { body } = store.readRunHistory(id).events.at(-1);
  expect(body).toMatchObject({ status: 'verified', knownFailures });
  for (const bad of [[], 'suite.app', [{ id: 'suite.app' }], [{ id: '', observed: failure }], [{ id: 'suite.app', observed: failure, extra: 1 }]])
    expect(() => validateClosure({ ...body, knownFailures: bad })).toThrow(/knownFailures/);
});
it('leaves nothing to the owner while the verification note itself is in doubt', async () => {
  const { inspect } = awaitingOwner(() => null);
  const result = await inspect();
  expect(result.status).toBe('blocked');
  expect(result).not.toHaveProperty('unverified');
});

// One run, one required check that is never proved. Each attempt has another candidate
// fingerprint, as when a note is added to the tracked plan between attempts.
function unproved(plan = { status: 'absent' }) {
  const db = new Database(':memory:');
  db.exec('CREATE TABLE pipeline_runs(id TEXT PRIMARY KEY)');
  const store = createQualityStore(db);
  const id = randomUUID();
  db.prepare('INSERT INTO pipeline_runs VALUES(?)').run(id);
  const snapshot = body => store.appendSnapshot(id, { digest: 'a'.repeat(64), body: { requirements: [{ id: 'A' }], manifest: null, ...body } });
  snapshot();
  let attempt = 0;
  const closures = () => store.readRunHistory(id).events.filter(e => e.kind === 'closure').map(e => e.body);
  async function attemptAt(stage, { fingerprint = attempt + 1, phases = plan } = {}) {
    if (stage !== 'limit' || attempt === 0) attempt++;
    const run = { id, purpose: 'work', currentStepIndex: 0, steps: [{ attempt }],
      definition: { closureCapability: 'delivery-v1', steps: [{ testCapability: 'test-v1' }] } };
    return inspectClosure({ run, store, stage, noteStore: { lastContent: () => 'VERDICT ' + attempt + ' PASS' },
      buildManifest: () => ({ complete: true, manifestDigest: String(fingerprint % 10).repeat(64), repositories: [{ baseCommit: '1'.repeat(40) }] }),
      readPlan: () => phases });
  }
  return { attemptAt, closures, snapshot };
}

it('sees the same open items on another fingerprint as a repeat', async () => {
  const { attemptAt, closures } = unproved();
  const results = [];
  for (let i = 0; i < 4; i++) results.push(await attemptAt('test'));
  expect(results.map(r => r.repeated)).toEqual([false, true, true, true]);
  expect(new Set(closures().map(c => c.candidateDigest)).size).toBe(4);
  expect(results.every(r => r.status === 'blocked' && r.route === 'test')).toBe(true);
  expect(results[0].reasons).toContain('Provide current passing proof for A');
});

it('does not let a limit decision hide or stand in for the previous attempt', async () => {
  const { attemptAt } = unproved();
  expect((await attemptAt('test')).repeated).toBe(false);
  const limit = await attemptAt('limit');
  expect(limit).toMatchObject({ status: 'blocked', repeated: false });
  expect(limit.reasons).toContain('Round limit reached with work still open.');
  expect((await attemptAt('test')).repeated).toBe(true);
});

it('counts a limit decision as no attempt at all', async () => {
  const { attemptAt } = unproved();
  expect((await attemptAt('limit')).repeated).toBe(false);
  expect((await attemptAt('test', { fingerprint: 1 })).repeated).toBe(false);
});

it('treats a closed item, fewer open tasks or new requirements as progress', async () => {
  const phased = (done) => ({ status: 'phased', phases: [{ done, total: 4 }, { done: 0, total: 1 }] });
  const { attemptAt, snapshot } = unproved();
  const reasons = async done => {
    const result = await attemptAt('test', { phases: phased(done) });
    return [result.repeated, result.route, result.reasons[0]];
  };
  expect(await reasons(1)).toEqual([false, 'repair', 'Complete the remaining implementation tasks (4 open).']);
  expect(await reasons(3)).toEqual([false, 'repair', 'Complete the remaining implementation tasks (2 open).']);
  expect(await reasons(3)).toEqual([true, 'repair', 'Complete the remaining implementation tasks (2 open).']);
  expect((await attemptAt('test', { phases: { status: 'phased', phases: [{ done: 4, total: 4 }, { done: 1, total: 1 }] } })))
    .toMatchObject({ repeated: false, route: 'test' });
  expect((await attemptAt('test', { phases: { status: 'absent' } })).repeated).toBe(true);
  snapshot({ requirements: [{ id: 'A' }, { id: 'B' }] });
  expect((await attemptAt('test', { phases: { status: 'absent' } })).repeated).toBe(false);
});

it('surfaces missing tasks for private journalling without changing the closure audit contract', async () => {
  const {attemptAt,closures} = unproved({status:'phased',phases:[{done:0,total:3}]});
  expect((await attemptAt('test')).repairs).toEqual([
    {checkId:'@remaining-tasks', classification:'missing', reason:expect.stringContaining('3 open')},
  ]);
  expect(closures()[0]).not.toHaveProperty('repairs');
});
