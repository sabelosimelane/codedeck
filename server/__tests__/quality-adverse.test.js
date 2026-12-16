import { expect, it } from 'vitest';
import Database from 'better-sqlite3';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { createQualityStore } from '../pipelines/quality-store.js';
import { reviewLaunch } from '../pipelines/launch-review.js';
import { parseTestProofs } from '../pipelines/test-proof.js';
import { deliver, decide, retry, catalogue } from './fixtures/adverse.js';

// Replay both attempts through the production parser and SQLite journal. A later
// passing candidate must leave every failed observation independently readable.
function journal(cases, expectedFailures) {
  const db = new Database(':memory:');
  try {
    const runId = randomUUID();
    db.exec('CREATE TABLE pipeline_runs (id TEXT PRIMARY KEY)');
    db.prepare('INSERT INTO pipeline_runs VALUES (?)').run(runId);
    const store = createQualityStore(db);
    const snapshot = store.appendSnapshot(runId, { digest: 'c'.repeat(64), body: { version: 1 } });
    const expected = [];
    for (const [index, fixed] of [false, true].entries()) {
      const proofs = cases.map(({ checkId, risk, scenario, assertion, expectedFailure, exercise }) => {
        const { observed, passed, contract = null } = exercise(fixed);
        return {
          checkId, risk, scenario, assertion, expectedFailure, observed, contract,
          outcome: passed ? 'pass' : 'fail', disposition: passed ? null : 'Return to Develop for repair',
          procedure: 'Run quality-adverse.test.js for ' + checkId,
          evidence: 'server/__tests__/fixtures/adverse.js', baseline: null, repair: null,
        };
      });
      const note = proofs.map(proof => 'PROOF ' + JSON.stringify(proof)).join('\n');
      for (const proof of parseTestProofs(note)) {
        const body = {
          protocol: 'test-v1', stepIndex: 0, attempt: 1, pass: index + 1,
          candidateDigest: (fixed ? 'b' : 'a').repeat(64), snapshotDigest: snapshot.digest,
          checkId: proof.checkId, outcome: proof.outcome, proof,
        };
        store.appendEvent({
          runId, snapshotId: snapshot.id, actor: 'agent:Test', kind: 'check',
          dedupeKey: body.pass + ':' + proof.checkId, body,
        });
      }
      expected.push(...proofs);
    }
    const records = createQualityStore(db).listEvents(runId, { strict: true });
    expect(records.map(event => event.body.proof)).toEqual(expected);
    expect(records.filter(e => e.body.outcome === 'fail').map(e => [e.body.pass, e.body.checkId]))
      .toEqual(expectedFailures.map(id => [1, id]));
    expect(records.filter(e => e.body.pass === 2 && e.body.outcome === 'pass')).toHaveLength(cases.length);
  } finally {
    db.close();
  }
}

it('A04 identifies a missing consumer before a run can begin', async () => {
  const result = await reviewLaunch({
    input: 'Contract: consumer-missing.json', progressFile: null, host: 'local',
    roots: [fileURLToPath(new URL('./fixtures', import.meta.url))],
    choices: { decisions: [], additions: [] }, identity: { revision: 1 },
  });
  expect(result.pendingCount).toBe(1);
});

it('A04 distinguishes a liberal mock from a pinned consumer and verifies the displayed report', () => {
  journal([false, true].map(report => ({
    checkId: report ? 'report' : 'actions', risk: 'contract',
    scenario: report ? 'Send report beside actions' : 'Send actions alone',
    assertion: 'Display every submitted action and report while refusing unexpected fields',
    expectedFailure: 'Strict consumer rejects the report despite the fake accepting it',
    exercise(fixed) {
      const result = deliver(fixed, report);
      expect(result.mockAccepted).toBe(true);
      expect(result.invalidRefused).toBe(true);
      const expected = report ? 'send / complete' : 'send';
      const passed = result.display === expected;
      return {
        observed: result.display, passed,
        contract: {
          version: fixed ? '2.0' : '1.0', source: 'server/__tests__/fixtures/report-consumer.js',
          level: passed ? 'round-trip' : 'local', validAccepted: result.accepted,
          invalidRefused: result.invalidRefused, mockDifference: 'Mock ignores unexpected fields',
        },
      };
    },
  })), ['report']);
});

it('A05 counts only current support at decision time', () => {
  journal([
    ['switch', [['alice', 'B']], false],
    ['withdraw', [['alice', null]], false],
    ['independent', [['bob', 'A'], ['alice', 'B']], true],
    ['unchanged', [], true],
  ].map(([checkId, edits, allowed]) => ({
    checkId, risk: 'current-support', scenario: 'After initial support for A: ' + checkId,
    assertion: allowed ? 'Proceed with independent current support' : 'Block without current support',
    expectedFailure: 'Action used an obsolete vote or discarded a current one',
    exercise(fixed) {
      const acted = decide(fixed, edits);
      return { observed: acted ? 'Action taken' : 'Action blocked', passed: acted === allowed };
    },
  })), ['switch', 'withdraw']);
});

it('A06 separates retries on either side of storage, pinned revisions and refusal', () => {
  journal(['before', 'after'].flatMap(stage => ['same', 'edited', 'revoked'].map(change => ({
    checkId: stage + '-' + change, risk: 'retry-' + stage,
    scenario: 'Fail ' + stage + ' persistence with catalogue ' + change,
    assertion: 'Retain the manual choice at the permitted revision or explicitly refuse a revoked one',
    expectedFailure: 'Silently switched to Auto or a new revision',
    exercise(fixed) {
      const observed = retry(fixed, stage, change);
      return { observed, passed: observed === (change === 'revoked' ? 'refused' : 'manual:red@1') };
    },
  }))), ['before-same', 'before-edited', 'before-revoked', 'after-edited', 'after-revoked']);
});

it('A07 bypasses catalogue loading in Off mode and enforces the enabled boundary', () => {
  journal(['off', 'auto', 'manual'].flatMap(mode => [4999, 5000, 5001].map(size => ({
    checkId: mode + '-' + size, risk: mode === 'off' ? 'disabled' : 'boundary',
    scenario: mode + ' with ' + size + ' entries',
    assertion: 'Off never loads the catalogue and enabled modes reject only above 5000',
    expectedFailure: 'Irrelevant catalogue loaded or limit applied incorrectly',
    exercise(fixed) {
      const { loads, accepted } = catalogue(fixed, mode, size);
      return {
        observed: 'Loads ' + loads + ', accepted ' + accepted,
        passed: loads === Number(mode !== 'off') && accepted === (mode === 'off' || size <= 5000),
      };
    },
  }))), ['off-4999', 'off-5000', 'off-5001']);
});
