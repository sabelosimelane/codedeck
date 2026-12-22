import { expect, it } from 'vitest';
import Database from 'better-sqlite3';
import { randomUUID } from 'node:crypto';
import { createQualityStore } from '../pipelines/quality-store.js';
import { deferralCandidates } from '../pipelines/closure-decision.js';
import { recordOwnerDeferral } from '../pipelines/owner-deferrals.js';

const base = 'd'.repeat(40);

function openRun() {
  const db = new Database(':memory:');
  db.exec('CREATE TABLE pipeline_runs(id TEXT PRIMARY KEY)');
  const store = createQualityStore(db);
  const runId = randomUUID();
  db.prepare('INSERT INTO pipeline_runs VALUES(?)').run(runId);
  const snapshot = store.appendSnapshot(runId, { digest: 'a'.repeat(64), body: { requirements: [{ id: 'suite.app' }], manifest: null } });
  let attempt = 0;
  function claim(observed) {
    attempt += 1;
    const proof = { checkId: 'suite.app', outcome: 'baseline', risk: 'suite', scenario: 'Run the suite', assertion: 'Every test passes',
      expectedFailure: 'A test fails', observed, procedure: 'npm test', evidence: 'report.json', disposition: 'Fails on the base too',
      contract: null, baseline: { base, checkId: 'suite.app', environment: 'local', failure: observed }, repair: null };
    store.appendEvent({ runId, snapshotId: snapshot.id, actor: 'agent:Tester', kind: 'check', dedupeKey: 'claim-' + attempt,
      body: { protocol: 'test-v1', stepIndex: 0, attempt, pass: 1, checkId: 'suite.app', outcome: 'baseline', proof,
        snapshotDigest: snapshot.digest, candidateDigest: '7'.repeat(64) } });
  }
  const defer = () => recordOwnerDeferral({ qualityStore: store, runId, checkId: 'suite.app', reason: 'Known before this change' });
  const deferred = () => deferralCandidates(snapshot, store.readRunHistory(runId).events).find(item => item.id === 'suite.app').deferred;
  return { claim, defer, deferred };
}

it('records a second deferral with the same reason once the failure it covers has changed', () => {
  const { claim, defer, deferred } = openRun();
  claim('2 tests fail');
  expect(defer()).toMatchObject({ replayed: false, data: { checkId: 'suite.app', action: 'defer' } });
  expect(defer()).toMatchObject({ replayed: true });
  expect(deferred()).toBe(true);
  claim('2 tests fail');
  expect(deferred()).toBe(true);
  claim('3 tests fail');
  expect(deferred()).toBe(false);
  expect(defer()).toMatchObject({ replayed: false });
  expect(deferred()).toBe(true);
});
