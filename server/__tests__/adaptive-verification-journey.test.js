import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';
import {
  checkVerifierEligibility,
  classifyVerificationFailure,
  evaluateAdaptiveAcceptance,
  validateTestOnlyPatch,
} from '../pipelines/adaptive-verification.js';
import { assessClosure } from '../pipelines/closure-decision.js';
import { createRunStore } from '../pipelines/run-store.js';
import { validateTestChanges } from '../pipelines/test-protocol.js';

const sha256 = text => createHash('sha256').update(text).digest('hex');

const tempDirs = [];
const databases = [];

afterEach(() => {
  databases.splice(0).forEach(db => db.close());
  tempDirs.splice(0).forEach(dir => rmSync(dir, { recursive: true, force: true }));
});

function makeTempRepo() {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'codedeck-verify-'));
  tempDirs.push(dir);
  const git = (...args) => execFileSync('git', args, { cwd: dir, encoding: 'utf8' }).trim();
  git('init');
  git('config', 'user.email', 'test@example.local');
  git('config', 'user.name', 'Test User');
  mkdirSync(path.join(dir, 'server', '__tests__'), { recursive: true });
  writeFileSync(path.join(dir, 'server', 'delivery.js'), 'export const deliver = () => true;\n');
  writeFileSync(path.join(dir, 'server', '__tests__', 'delivery.test.js'), 'import { test, expect } from "vitest";\ntest("ok", () => expect(true).toBe(true));\n');
  git('add', '.');
  git('commit', '-m', 'base');
  const baseCommit = git('rev-parse', 'HEAD');
  return { dir, baseCommit, git };
}

function makeRunStore() {
  const db = new Database(':memory:');
  databases.push(db);
  return createRunStore(db, { now: () => '2026-12-27T12:00:00.000Z', interruptOnStart: false });
}

describe('adaptive-verification journeys (A11–A13)', () => {
  it('A11: enforces verifier independence, a first judgement and the last-page obligation', () => {
    const repo = makeTempRepo();
    const candidateDigest = sha256('candidate-v1');
    const store = makeRunStore();
    const snapshotBody = {
      version: 1,
      requirements: [
        { id: 'OB-1', excerpt: 'First page requirement' },
        { id: 'OB-2', excerpt: 'Last page requirement' },
      ],
      dependencies: [],
      decisions: [],
      requiredSuites: [],
    };
    const snapshotDigest = sha256(JSON.stringify(snapshotBody));
    const workflowId = randomUUID();
    const devAgentId = randomUUID();
    const verAgentId = randomUUID();
    const run = store.create({
      requestId: 'req-a11',
      workflowId,
      project: 'demo',
      host: 'local',
      input: 'Verify contradictory handoff with last-page report',
      status: 'running',
      stopReason: null,
      currentStepIndex: 1,
      error: null,
      definition: {
        workflowId,
        workflowName: 'Adaptive',
        workflowRevision: 1,
        agentsDecide: true,
        progressFile: null,
        notesDir: '.codedeck/runs/a1100001',
        inputMode: 'descriptive',
        team: null,
        closureCapability: 'delivery-v1',
        steps: [
          {
            kind: 'node', name: 'Develop', role: 'Developer', prompt: 'Fix', repeat: { mode: 'once' },
            readOnly: false, approval: false, askOwner: false,
            agent: { id: devAgentId, name: 'Dev', launchCommand: 'dev', resetCommand: 'dev' },
          },
          {
            kind: 'node', name: 'Verify', role: 'Tester', prompt: 'Verify', repeat: { mode: 'loop_back', toStepIndex: 0, max: 5 },
            readOnly: false, approval: false, askOwner: false, testCapability: 'test-v1',
            agent: { id: verAgentId, name: 'Ver', launchCommand: 'ver', resetCommand: 'ver' },
          },
        ],
      },
      steps: [
        { status: 'complete', attempt: 1, iteration: 1, roundsCompleted: 0, detail: null, sessionId: 'demo-1', priorSessionIds: [], startedAt: null, finishedAt: null, elapsedMs: 0 },
        { status: 'running', attempt: 1, iteration: 1, roundsCompleted: 0, detail: null, sessionId: 'demo-2', priorSessionIds: [], startedAt: null, finishedAt: null, elapsedMs: 0 },
      ],
      homePath: repo.dir,
      worktreePath: repo.dir,
      worktreeBranch: 'feature/a11',
      baseCommit: repo.baseCommit,
      worktreeState: 'present',
      worktreeDetail: null,
      inputRequest: null,
      taskId: null,
      attachments: [],
      finishedAt: null,
      qualitySnapshot: { digest: snapshotDigest, body: snapshotBody },
      objective: { version: 'objective-v1', continuesRunId: null },
    });

    // Self-verification is denied.
    expect(checkVerifierEligibility({
      verifierAgentId: devAgentId,
      verifierSessionId: 'demo-2',
      authors: [devAgentId],
      developerSessionIds: ['demo-1'],
    }).eligible).toBe(false);

    // A verdict without a first judgement, or without the last-page obligation, is not accepted.
    const accepted = { obligationIds: ['OB-1', 'OB-2'], settledIds: ['OB-1', 'OB-2'], judgedFirst: true, verifierEligible: true, openQuestions: 0 };
    expect(evaluateAdaptiveAcceptance(accepted)).toEqual([]);
    expect(evaluateAdaptiveAcceptance({ ...accepted, judgedFirst: false })).toHaveLength(1);
    expect(evaluateAdaptiveAcceptance({ ...accepted, settledIds: ['OB-1'] })[0].reason).toContain('OB-2');

    // Existing closure engine agrees that missing OB-2 blocks closure on real SQLite history.
    const history = store.quality.readRunHistory(run.id);
    const closed = assessClosure({
      snapshot: history.snapshots.at(-1),
      events: history.events,
      candidateDigest,
      reviewIndex: null,
      testIndex: 1,
      tasksComplete: true,
      baseCommits: [repo.baseCommit],
    });
    expect(closed.decision.status).toBe('blocked');
    expect(closed.decision.reasons.join(' ')).toContain('OB-2');
  });

  it('A12: rejects product edits, weakening and links atomically while accepting a regression test', () => {
    const repo = makeTempRepo();
    const file = 'server/__tests__/delivery.test.js';
    const works = 'test("ok", () => expect(true).toBe(true));\n';
    const gap = { path: 'server/__tests__/gap.test.js', before: null, after: works };
    const weakened = validateTestOnlyPatch({ uncompared: [], changes: [gap, { path: file, before: works, after: works.replace('test(', 'test.skip(') }] });
    expect(weakened.ok).toBe(false);
    expect(weakened.violations.map(item => item.code)).toEqual(['test_weakened']);
    const linked = validateTestOnlyPatch({ uncompared: ['server/__tests__/escape.test.js'], changes: [gap] });
    expect(linked.ok).toBe(false);
    expect(linked.violations.map(item => item.code)).toEqual(['uncompared_path']);

    // Existing test-protocol guard also rejects a product edit during verification.
    const beforeRepo = [{
      repository: 'demo',
      headCommit: repo.baseCommit,
      baseCommit: repo.baseCommit,
      committedFiles: [{ path: 'server/delivery.js', digest: sha256('old') }],
      stagedFiles: [], unstagedFiles: [], untrackedFiles: [],
    }];
    const afterRepo = [{
      repository: 'demo',
      headCommit: repo.baseCommit,
      baseCommit: repo.baseCommit,
      committedFiles: [{ path: 'server/delivery.js', digest: sha256('new') }],
      stagedFiles: [], unstagedFiles: [], untrackedFiles: [],
    }];
    expect(() => validateTestChanges(beforeRepo, afterRepo, [], false)).toThrow(/documented test repairs/i);

    expect(validateTestOnlyPatch({ uncompared: [], changes: [gap] }).ok).toBe(true);
  });

  it('A13: classifies mock disagreement, genuine lost delivery, missing env and baseline failure separately', () => {
    const owner = input => classifyVerificationFailure({ impact: null, cause: null, reproduced: true, ...input }).owner;
    // A brittle mock that rejects a legitimate extra write is Verify's to correct.
    expect(owner({ impact: 'test' })).toBe('verify');
    expect(owner({ impact: 'product' })).toBe('develop');
    expect(owner({ impact: 'product', reproduced: false })).toBe('diagnose');
    expect(owner({ cause: 'infrastructure' })).toBe('develop');
    expect(owner({ cause: 'baseline' })).toBe('verify');
  });
});
