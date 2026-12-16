import { describe, it, expect } from 'vitest';
import Database from 'better-sqlite3';
import { execFile as execFileCb } from 'node:child_process';
import { promisify } from 'node:util';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { createRunStore } from '../pipelines/run-store.js';
import { createQualityStore } from '../pipelines/quality-store.js';
import { extractRequirements } from '../pipelines/quality-requirements.js';
import { buildCandidateManifest } from '../pipelines/candidate-manifest.js';
import { captureGeneratedPlan, summarizeRunQuality } from '../pipelines/quality-service.js';

const execFile = promisify(execFileCb);

async function git(cwd, ...args) {
  const { stdout } = await execFile('git', ['-C', cwd, ...args], {
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Test',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'Test',
      GIT_COMMITTER_EMAIL: 'test@example.com',
    },
  });
  return stdout.trim();
}

async function initRepo(prefix, files = {}) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  await git(dir, 'init', '-b', 'main');
  for (const [rel, body] of Object.entries(files)) {
    const full = path.join(dir, rel);
    await fs.mkdir(path.dirname(full), { recursive: true });
    await fs.writeFile(full, body);
  }
  await git(dir, 'add', '.');
  await git(dir, 'commit', '-m', 'init');
  const baseCommit = await git(dir, 'rev-parse', 'HEAD');
  return { dir, baseCommit };
}

function createTestRun(runStore, { taskId, workflowRevision, teamName, worktreePath, baseCommit, snapshot }) {
  const id = randomUUID();
  return runStore.create({
    id,
    requestId: `req-${id.slice(0, 8)}`,
    workflowId: randomUUID(),
    project: 'multi-repo-app',
    host: 'local',
    input: 'docs/todos/export.md',
    status: 'running',
    stopReason: null,
    currentStepIndex: 0,
    error: null,
    definition: {
      workflowId: randomUUID(),
      workflowName: 'Feature build',
      workflowRevision,
      agentsDecide: true,
      progressFile: 'docs/todos/export.md',
      notesDir: '.codedeck/runs/abcd1234',
      inputMode: 'path',
      team: { name: teamName, changed: false },
      steps: [{
        kind: 'node',
        name: 'Plan',
        role: 'Planner',
        prompt: 'Write plan',
        repeat: { mode: 'once' },
        readOnly: false,
        approval: false,
        askOwner: false,
        agent: { id: randomUUID(), name: 'Agent', launchCommand: 'cmd', resetCommand: 'reset' },
      }],
    },
    steps: [{
      status: 'running', attempt: 1, iteration: 1, roundsCompleted: 0, detail: null,
      sessionId: null, priorSessionIds: [], startedAt: '2026-12-16T09:00:00.000Z', finishedAt: null, elapsedMs: 0,
    }],
    homePath: worktreePath,
    worktreePath,
    worktreeBranch: 'feature/export',
    baseCommit,
    worktreeState: 'present',
    worktreeDetail: null,
    inputRequest: null,
    taskId,
    attachments: [],
    finishedAt: null,
    qualitySnapshot: snapshot,
  });
}

describe('A02 integration: multi-repo run split, mid-run plan capture, rebase, invalidation & corrupt records', () => {
  it('carries stable check IDs and original bases across two runs/revisions/teams, catches omissions, new critical deps, stale proof and corrupt rows', async () => {
    const db = new Database(':memory:');
    let tick = 0;
    const now = () => `2026-12-16T09:${String(Math.floor(tick / 60)).padStart(2, '0')}:${String(tick++ % 60).padStart(2, '0')}.000Z`;
    const runStore = createRunStore(db, { now });
    const qualityStore = createQualityStore(db, { now });

    // Two local repositories: backend and consumer
    const repoBackend = await initRepo('a02-backend-', {
      'docs/todos/export.md': [
        '# Export task',
        '**Spec**: `docs/specifications/export.md`',
        '## Phase 1: Backend',
        '- [ ] Implement exporter in `src/export.js`',
      ].join('\n'),
      'docs/specifications/export.md': [
        '# Export spec',
        '## Acceptance Criteria',
        '- **AC-1**: Export endpoint returns valid UTF-8 CSV.',
        '- **AC-2**: Unauthorized callers receive 403.',
      ].join('\n'),
      'src/export.js': 'export function runExport() { return "a,b\\n"; }\n',
      'src/export.test.js': 'test("csv", () => {});\n',
    });
    const repoConsumer = await initRepo('a02-consumer-', {
      'consumer.js': 'export function parse(csv) { return csv.split(","); }\n',
    });

    const taskId = randomUUID();

    // Run 1 (workflow rev 1, Team Alpha)
    const initialReq = await extractRequirements({
      host: 'local',
      roots: [repoBackend.dir, repoConsumer.dir],
      input: 'docs/todos/export.md',
      progressFile: 'docs/todos/export.md',
    });
    expect(initialReq.requirements.map(r => r.id)).toEqual(['AC-1', 'AC-2']);
    // No filename becomes a criterion
    expect(initialReq.requirements.some(r => r.excerpt.includes('src/export.js'))).toBe(false);

    const run1 = createTestRun(runStore, {
      taskId,
      workflowRevision: 1,
      teamName: 'Team Alpha',
      worktreePath: repoBackend.dir,
      baseCommit: repoBackend.baseCommit,
      snapshot: {
        digest: '1'.repeat(64),
        body: {
          version: 1,
          lineage: {
            taskId,
            predecessorRunIds: [],
            originalBases: { backend: repoBackend.baseCommit, consumer: repoConsumer.baseCommit },
          },
          requirements: initialReq.requirements,
          coverage: initialReq.coverage,
          dependencies: [],
          decisions: [],
        },
      },
    });

    // Run 1 makes a change in backend + consumer and passes AC-1
    await fs.writeFile(path.join(repoBackend.dir, 'src/export.js'), 'export function runExport() { return "\\uFEFFa,b\\n"; }\n');
    await fs.writeFile(path.join(repoConsumer.dir, 'consumer.js'), 'export function parse(csv) { return csv.trim().split(","); }\n');

    const reposRun1 = [
      { repository: 'backend', worktreePath: repoBackend.dir, baseCommit: repoBackend.baseCommit, progressFile: 'docs/todos/export.md' },
      { repository: 'consumer', worktreePath: repoConsumer.dir, baseCommit: repoConsumer.baseCommit, progressFile: null },
    ];
    const manifestRun1 = await buildCandidateManifest({ repositories: reposRun1 });
    const snap1 = qualityStore.latestSnapshot(run1.id);

    qualityStore.appendEvent({
      runId: run1.id,
      snapshotId: snap1.id,
      kind: 'check',
      actor: 'agent:Tester',
      dedupeKey: 'run1:AC-1',
      body: {
        version: 1,
        checkId: 'AC-1',
        outcome: 'pass',
        source: 'observed_receipt',
        candidateDigest: manifestRun1.manifestDigest,
        snapshotDigest: snap1.digest,
        repositoryDigests: Object.fromEntries(manifestRun1.repositories.map(r => [r.repository, {
          baseCommit: r.baseCommit,
          sourceDigest: r.sourceDigest,
          testDigest: r.testDigest,
          contractDigest: r.contractDigest,
        }])),
      },
    });

    // Run 1 stops; Run 2 starts on same task with workflow rev 2 and Team Beta, inheriting uncommitted changes
    runStore.update(run1.id, { status: 'stopped', stopReason: 'user', finishedAt: now() });

    const run2 = createTestRun(runStore, {
      taskId,
      workflowRevision: 2,
      teamName: 'Team Beta',
      worktreePath: repoBackend.dir,
      baseCommit: repoBackend.baseCommit,
      snapshot: {
        digest: '1'.repeat(64),
        body: {
          version: 1,
          lineage: {
            taskId,
            predecessorRunIds: [run1.id],
            originalBases: { backend: repoBackend.baseCommit, consumer: repoConsumer.baseCommit },
          },
          requirements: initialReq.requirements,
          coverage: initialReq.coverage,
          dependencies: [],
          decisions: [],
        },
      },
    });

    // Mid-run Plan step writes plan.md that omits AC-2 and introduces a new critical dependency
    await fs.mkdir(path.join(repoBackend.dir, '.codedeck/runs/abcd1234'), { recursive: true });
    await fs.writeFile(path.join(repoBackend.dir, 'docs/specifications/export.md'), [
      '# Export spec (revised by Plan)',
      '## Acceptance Criteria',
      '- **AC-1**: Export endpoint returns valid UTF-8 CSV.',
      '## Dependencies',
      '- Critical dependency: downstream billing webhook schema',
    ].join('\n'));

    const captured = await captureGeneratedPlan({
      run: run2,
      qualityStore,
      roots: [repoBackend.dir, repoConsumer.dir],
      progressFile: 'docs/todos/export.md',
      repositories: reposRun1,
      stepIndex: 0,
      stepName: 'Plan',
    });

    expect(captured.snapshot.ordinal).toBe(2);
    expect(captured.diff.omissions.map(o => o.id)).toEqual(['AC-2']);
    expect(captured.newCriticalDependencies).toHaveLength(1);
    expect(captured.newCriticalDependencies[0].label).toContain('downstream billing webhook schema');

    // Before editing code, check AC-1 is still valid against snapshot? No, snapshot changed -> requirement_changed!
    // Now edit src/export.js in backend -> invalidates AC-1 proof with source_changed too!
    await fs.writeFile(path.join(repoBackend.dir, 'src/export.js'), 'export function runExport() { return "edited"; }\n');

    // Inject a malformed stored event directly into SQLite to prove A02 surfaces it visibly
    db.prepare(`INSERT INTO quality_events (id, run_id, snapshot_id, seq, kind, actor, dedupe_key, body, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
      randomUUID(), run2.id, captured.snapshot.id, 99, 'check', 'server', 'corrupt-row', '{bad json', now(),
    );

    const summary = await summarizeRunQuality({
      run: run2,
      allRuns: [run1, run2],
      qualityStore,
      repositories: reposRun1,
    });

    // Original bases & predecessor lineage survive across run split
    expect(summary.lineage.predecessorRunIds).toEqual([run1.id]);
    expect(summary.lineage.originalBases).toEqual({
      backend: repoBackend.baseCommit,
      consumer: repoConsumer.baseCommit,
    });
    expect(summary.lineage.inheritedUncommitted).toBe(true);

    // Omission, newly critical dependency, stale proof, and malformed stored record are all visible
    expect(summary.omissions.map(o => o.id)).toEqual(['AC-2']);
    expect(summary.blockers.pendingDependencies).toBe(1);
    expect(summary.blockers.staleChecks).toBe(1);
    expect(summary.blockers.corruptRecords).toBe(1);

    const ac1 = summary.requirements.find(r => r.id === 'AC-1');
    expect(ac1.status).toBe('stale');
    expect(ac1.staleReasons).toContain('source_changed');
  });

  it('invalidates proof after rebase, separates upstream commits, and never infers lineage from filename alone', async () => {
    const db = new Database(':memory:');
    let tick = 0;
    const now = () => `2026-12-16T10:${String(Math.floor(tick / 60)).padStart(2, '0')}:${String(tick++ % 60).padStart(2, '0')}.000Z`;
    const runStore = createRunStore(db, { now });
    const qualityStore = createQualityStore(db, { now });

    const repo = await initRepo('a02-rebase-', {
      'docs/specifications/export.md': '## Acceptance Criteria\n- **AC-1**: Works after rebase.\n',
      'app.js': 'export const x = 1;\n',
    });

    await git(repo.dir, 'checkout', '-b', 'feature/export');
    await fs.writeFile(path.join(repo.dir, 'app.js'), 'export const x = 2;\n');
    await git(repo.dir, 'add', 'app.js');
    await git(repo.dir, 'commit', '-m', 'feature commit');

    const taskId = randomUUID();
    const otherTaskId = randomUUID();
    const reqs = (await extractRequirements({
      host: 'local', roots: [repo.dir], input: 'docs/specifications/export.md', progressFile: null,
    })).requirements;

    const run1 = createTestRun(runStore, {
      taskId,
      workflowRevision: 1,
      teamName: 'Team A',
      worktreePath: repo.dir,
      baseCommit: repo.baseCommit,
      snapshot: {
        digest: '2'.repeat(64),
        body: { version: 1, lineage: { taskId, predecessorRunIds: [], originalBases: { app: repo.baseCommit } }, requirements: reqs, dependencies: [], decisions: [] },
      },
    });
    const unrelatedRun = createTestRun(runStore, {
      taskId: otherTaskId,
      workflowRevision: 1,
      teamName: 'Team Z',
      worktreePath: repo.dir,
      baseCommit: repo.baseCommit,
      snapshot: {
        digest: '2'.repeat(64),
        body: { version: 1, lineage: { taskId: otherTaskId, predecessorRunIds: [], originalBases: { app: repo.baseCommit } }, requirements: reqs, dependencies: [], decisions: [] },
      },
    });

    const m1 = await buildCandidateManifest({
      repositories: [{ repository: 'app', worktreePath: repo.dir, baseCommit: repo.baseCommit }],
    });
    const snap1 = qualityStore.latestSnapshot(run1.id);
    const ev = qualityStore.appendEvent({
      runId: run1.id, snapshotId: snap1.id, kind: 'check', actor: 'agent:Tester', dedupeKey: 'ac1-pass',
      body: {
        version: 1, checkId: 'AC-1', outcome: 'pass', snapshotDigest: snap1.digest,
        repositoryDigests: { app: { baseCommit: repo.baseCommit, sourceDigest: m1.repositories[0].sourceDigest, testDigest: m1.repositories[0].testDigest, contractDigest: m1.repositories[0].contractDigest } },
      },
    });
    // Idempotent duplicate write
    const dup = qualityStore.appendEvent({
      runId: run1.id, snapshotId: snap1.id, kind: 'check', actor: 'agent:Tester', dedupeKey: 'ac1-pass',
      body: ev.event.body,
    });
    expect(dup.replayed).toBe(true);

    // Rebase feature branch onto a new main commit
    await git(repo.dir, 'checkout', 'main');
    await fs.writeFile(path.join(repo.dir, 'upstream.js'), 'export const u = 1;\n');
    await git(repo.dir, 'add', 'upstream.js');
    await git(repo.dir, 'commit', '-m', 'upstream');
    const newBase = await git(repo.dir, 'rev-parse', 'HEAD');
    await git(repo.dir, 'checkout', 'feature/export');
    await git(repo.dir, 'rebase', 'main');

    const summary = await summarizeRunQuality({
      run: run1,
      allRuns: [run1, unrelatedRun],
      qualityStore,
      repositories: [{ repository: 'app', worktreePath: repo.dir, baseCommit: newBase }],
    });

    expect(summary.lineage.linkedRunIds).toEqual([run1.id]);
    expect(summary.lineage.originalBases.app).toBe(repo.baseCommit);
    expect(summary.lineage.baseChanged).toBe(true);
    expect(summary.candidate.repositories[0].upstreamOnlyCount).toBe(1);
    expect(summary.requirements[0].status).toBe('stale');
    expect(summary.requirements[0].staleReasons).toContain('base_rebased');
  });
});
