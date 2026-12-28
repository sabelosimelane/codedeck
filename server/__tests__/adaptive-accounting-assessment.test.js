import { afterEach, describe, expect, it, vi } from 'vitest';
import Database from 'better-sqlite3';
import { randomUUID } from 'node:crypto';
import { createAnswerStore } from '../pipelines/answer-store.js';
import { createNoteStore } from '../pipelines/note-store.js';
import { createReviewStore } from '../pipelines/review-store.js';
import { createRunStore } from '../pipelines/run-store.js';
import { createTeamObservations } from '../pipelines/team-observations.js';

const START = '2026-03-01T10:00:00.000Z';
const END = '2026-03-01T10:06:00.000Z';
const CANDIDATE = 'c'.repeat(64);
const databases = [];
afterEach(() => { databases.splice(0).forEach(db => db.close()); });

/** A finished, verified and measured run whose delivery has been assessed once. */
async function assessedRun() {
  const db = new Database(':memory:');
  databases.push(db);
  const runs = createRunStore(db, { now: () => START });
  const workflowId = randomUUID();
  const agent = { id: randomUUID(), name: 'Agent', launchCommand: 'cmd', resetCommand: 'reset' };
  const run = runs.create({
    requestId: 'req-1', workflowId, project: 'Demo', host: 'local', input: 'Show the total', status: 'complete', stopReason: null, currentStepIndex: 0, error: null,
    definition: { workflowId, workflowName: 'Build', workflowRevision: 1, agentsDecide: false, progressFile: null, notesDir: null, inputMode: 'descriptive', team: null,
      steps: [{ kind: 'node', name: 'Develop', role: 'Developer', prompt: 'Build', repeat: { mode: 'once' }, readOnly: false, approval: false, askOwner: false, agent }] },
    steps: [{ status: 'complete', attempt: 1, iteration: 1, roundsCompleted: 0, detail: null, sessionId: null, priorSessionIds: [], startedAt: START, finishedAt: END, elapsedMs: 360000 }],
    homePath: '/srv/app', worktreePath: '/srv/worktrees/app', worktreeBranch: 'feature/x', baseCommit: '1'.repeat(40), worktreeState: 'present', worktreeDetail: null,
    inputRequest: null, taskId: null, attachments: [], finishedAt: END,
    qualitySnapshot: { digest: 'a'.repeat(64), body: { version: 1, requirements: [], dependencies: [], decisions: [] } },
    objective: { version: 'objective-v1', continuesRunId: null },
  });
  const { quality } = runs;
  const snapshotId = quality.latestSnapshot(run.id).id;
  const { event: closure } = quality.appendEvent({ runId: run.id, snapshotId, kind: 'closure', actor: 'server', dedupeKey: 'closure', body: {
    version: 1, stepIndex: 0, attempt: 1, stage: 'completion', status: 'verified', candidateDigest: CANDIDATE, route: null, reasons: [], deferrals: [] } });
  const teamId = randomUUID();
  const origin = { teamId, teamName: 'Builders', teamRevision: 1, mixed: false, trialId: null, workload: 'key', attempts: [], configuration: [{
    stepIndex: 0, stepName: 'Develop', role: 'Developer', source: 'team', teamId, teamRevision: 1, provider: null, model: null, effort: null, agentId: agent.id, agentRevision: 1 }] };
  const reviewDelivery = vi.fn(async (_id, _revision, _packet, accept) => {
    accept({ complete: false, criteria: [] });
    return true;
  });
  const service = createTeamObservations({
    db, runs: { ...runs, attributedIds: () => [run.id], attribution: () => origin }, teams: { list: () => [{ id: teamId, name: 'Builders', revision: 1 }] },
    notes: createNoteStore(db), answers: createAnswerStore(db), reviews: createReviewStore(db),
    improvements: { reviewerRevision: () => 1, reviewDelivery,
      outcomes: () => [{ id: run.id, status: 'complete', at: END, activeMs: 360000, elapsedMs: 360000, steps: [{ activeMs: 360000 }] }] },
  });
  await service.assessNext();
  expect(reviewDelivery).toHaveBeenCalledTimes(1);
  return { run, quality, snapshotId, closure, service, reviewDelivery, signature: service.detail(run.id).signature };
}

const lateReceipt = ({ run }) => ({
  version: 1, objectiveId: run.id, sourceId: 'turn-1', sourceSeq: 1, source: 'member', phase: 'closed', container: false, role: 'implementation', stepIndex: 0, attempt: 1,
  boardId: 'board-1', round: 1, memberId: 'm1', turn: 1, sessionKey: null, startedAt: START, endedAt: END, outcome: 'completed', usage: null, cost: null,
  missing: [{ field: 'usage', reason: 'not_reported' }, { field: 'cost', reason: 'not_reported' }], supersedes: null,
});
const acceptance = ({ run, quality, closure }) => ({
  version: 1, objectiveId: run.id, operationId: randomUUID(), verificationId: closure.id, candidateDigest: CANDIDATE,
  revision: quality.objectives.read(run.id).revision, decision: 'accepted', reason: null,
});

describe('adaptive-accounting team assessment', () => {
  it.each([
    ['a late receipt', ctx => ctx.quality.objectives.appendReceipt(ctx.run.id, lateReceipt(ctx))],
    ['an owner acceptance', ctx => ctx.quality.objectives.appendAcceptance(ctx.run.id, acceptance(ctx))],
  ])('is not paid for again after %s', async (_, record) => {
    const ctx = await assessedRun();
    expect(record(ctx).replayed).toBe(false);
    expect(ctx.service.detail(ctx.run.id).signature).toBe(ctx.signature);
    await ctx.service.assessNext();
    expect(ctx.reviewDelivery).toHaveBeenCalledTimes(1);
  });
  it('is made again after a new check', async () => {
    const ctx = await assessedRun();
    ctx.quality.appendEvent({ runId: ctx.run.id, snapshotId: ctx.snapshotId, kind: 'check', actor: 'agent:Tester', dedupeKey: 'check-1', body: { version: 1, checkId: 'R1', outcome: 'fail' } });
    expect(ctx.service.detail(ctx.run.id).signature).not.toBe(ctx.signature);
    await ctx.service.assessNext();
    expect(ctx.reviewDelivery).toHaveBeenCalledTimes(2);
  });
});
