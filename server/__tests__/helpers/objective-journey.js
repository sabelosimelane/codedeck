/**
 * The stage of the adaptive-accounting journeys: a SQLite file, the real run store, journal, run clock,
 * collector, projection and routes on a local port, a controlled clock and scripted member activity.
 */
import Database from 'better-sqlite3';
import express from 'express';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createObjectiveCollector } from '../../pipelines/objective-collector.js';
import { createObjectiveProjection } from '../../pipelines/objective-projection.js';
import { createQualityLinks } from '../../pipelines/quality-links.js';
import { createRequestStore } from '../../pipelines/request-store.js';
import { createRunClock } from '../../pipelines/run-clock.js';
import { createRunStore } from '../../pipelines/run-store.js';
import { createObjectivesRouter } from '../../routes/objectives.js';

export const PROJECT = 'Demo';
export const DAY = '2026-03-01T00:00:00.000Z';
export const MINUTE = 60_000;
const BOARD = '771de605-479e-4f8c-a836-392495423999';
const CANDIDATE = 'c'.repeat(64);
const PAGE = 2;
const GROUP_COMMAND = 'group-runner --profile p';

export const at = (minute, day = DAY) => new Date(Date.parse(day) + minute * MINUTE).toISOString();

function idle() {
  return { status: 'pending', attempt: 0, iteration: 0, roundsCompleted: 0, detail: null, sessionId: null,
    priorSessionIds: [], startedAt: null, finishedAt: null, elapsedMs: 0 };
}

const step = (name, role, launchCommand) => ({ kind: 'node', name, role, prompt: name, repeat: { mode: 'once' }, readOnly: false,
  approval: false, askOwner: false, agent: { id: randomUUID(), name: 'Agent', launchCommand, resetCommand: 'reset' } });

/** Members build in the first step, one agent verifies in the second. */
const STEPS = () => [step('Develop', 'Developer', GROUP_COMMAND), { ...step('Verify', 'Tester', 'solo-agent'), testCapability: 'test-v1' }];

function boot(stage) {
  const db = new Database(stage.file);
  const now = () => stage.time;
  const runStore = createRunStore(db, { now, interruptOnStart: false });
  const requestStore = createRequestStore(db);
  const readRunClock = createRunClock(db);
  const links = createQualityLinks({ db, runs: runStore, now, onChange: () => {} });
  const projection = createObjectiveProjection({ runStore, requestStore, links, readRunClock });
  const collector = createObjectiveCollector({ runStore, readRunClock, memberActivity: query => serve(stage, query),
    isContainerAgent: command => command === GROUP_COMMAND, now, warn: message => stage.warnings.push(message) });
  const app = express();
  // No connection is kept, so none outlives a restart on the same port.
  app.use((req, res, next) => { res.set('Connection', 'close'); next(); });
  app.use(createObjectivesRouter({ runStore, projection }));
  Object.assign(stage, { db, runStore, links, collector, app });
}

async function listen(stage) {
  stage.server = await new Promise(resolve => {
    const server = stage.app.listen(stage.port, '127.0.0.1', () => resolve(server));
  });
  stage.port = stage.server.address().port;
  stage.url = `http://127.0.0.1:${stage.port}`;
}

async function halt(stage) {
  stage.collector.stop();
  stage.server.closeAllConnections();
  await new Promise(resolve => stage.server.close(resolve));
  stage.db.close();
}

export async function startStage() {
  const directory = mkdtempSync(path.join(os.tmpdir(), 'objective-journey-'));
  const stage = { directory, file: path.join(directory, 'journey.db'), time: DAY, port: 0, turns: [], warnings: [], failAfter: null };
  boot(stage);
  await listen(stage);
  return stage;
}

export async function close(stage) {
  await halt(stage);
  rmSync(stage.directory, { recursive: true, force: true });
}

/** The backend again, over the same file and on the same port. */
export async function restart(stage) {
  await halt(stage);
  boot(stage);
  await listen(stage);
}

// What the member program would answer: the run's rows after afterSeq, a small page at a time.
async function serve(stage, { workflowRunId, afterSeq }) {
  if (stage.failAfter !== null && afterSeq >= stage.failAfter) {
    stage.failAfter = null;
    throw new Error('the member program went away');
  }
  const later = stage.turns.filter(row => row.workflowRunId === workflowRunId && row.seq > afterSeq);
  const data = later.slice(0, PAGE);
  return { asOf: stage.time, afterSeq, throughSeq: data.at(-1)?.seq ?? afterSeq, hasMore: later.length > PAGE, data };
}

/**
 * Scripts member turns of the first step. Each: {member, from, to|null, day?, input?, output?, work?};
 * to null leaves the turn open.
 */
export function scriptTurns(stage, runId, turns) {
  for (const { member, from, to, day = DAY, input = 100, output = 20, work = 'piece', turn = 1 } of turns) {
    const opened = { phase: 'opened', boardId: BOARD, workflowRunId: runId, stepIndex: 0, attempt: 1, round: 1, memberId: member,
      turn, provider: 'claude', model: 'opus', effort: null, work, sessionKey: null, startedAt: at(from, day), endedAt: null,
      outcome: null, inputTokens: null, outputTokens: null, costUsd: null, shared: 'none' };
    stage.turns.push({ ...opened, seq: stage.turns.length + 1 });
    if (to === null) continue;
    stage.turns.push({ ...opened, seq: stage.turns.length + 1, phase: 'closed', endedAt: at(to, day), outcome: 'ok',
      sessionKey: createHash('sha256').update(`${runId}${member}`).digest('hex'), inputTokens: input, outputTokens: output, costUsd: null });
  }
}

export function startRun(stage, { minute = 0, day = DAY, purpose = 'work', input = 'Invented request' } = {}) {
  stage.time = at(minute, day);
  const workflowId = randomUUID();
  const steps = STEPS();
  return stage.runStore.create({
    requestId: 'req-' + randomUUID().slice(0, 8), workflowId, project: PROJECT, host: 'local', input, purpose,
    status: 'pending', stopReason: null, currentStepIndex: 0, error: null,
    definition: { workflowId, workflowName: 'Build', workflowRevision: 1, agentsDecide: false, progressFile: null, notesDir: null,
      inputMode: 'descriptive', team: null, closureCapability: 'delivery-v1', steps },
    steps: steps.map(idle), homePath: '/srv/app', worktreePath: '/srv/worktrees/app', worktreeBranch: 'feature/x',
    baseCommit: '1'.repeat(40), worktreeState: 'present', worktreeDetail: null, inputRequest: null, taskId: null,
    attachments: [], finishedAt: null,
    qualitySnapshot: { digest: 'a'.repeat(64), body: { version: 1, dependencies: [], decisions: [],
      requirements: [{ id: 'R1', excerpt: 'Shows the total', applicability: 'required', critical: false }] } },
    objective: { version: 'objective-v1', continuesRunId: null },
  }).id;
}

/** Puts a step to work. Step 1 ends step 0. */
export function runStep(stage, runId, index, minute, day = DAY) {
  stage.time = at(minute, day);
  const run = stage.runStore.get(runId);
  const steps = run.steps.map((one, i) => {
    if (i < index) return { ...one, status: 'complete' };
    return i === index ? { ...one, status: 'running', attempt: 1, startedAt: stage.time } : one;
  });
  stage.runStore.update(runId, { status: 'running', currentStepIndex: index, steps });
}

/** The run waits for its owner: nobody works. */
export function waitForOwner(stage, runId, minute, day = DAY) {
  stage.time = at(minute, day);
  const run = stage.runStore.get(runId);
  const steps = run.steps.map((one, i) => i === run.currentStepIndex ? { ...one, status: 'needs_input' } : one);
  stage.runStore.update(runId, { status: 'needs_input', steps,
    inputRequest: { questions: '1. Which total?\nRecommended: the sum', truncated: false } });
}

/** Ends the run: with a completion closure of that status, or failed when status is null. */
export function finishRun(stage, runId, minute, { status = 'verified', day = DAY } = {}) {
  stage.time = at(minute, day);
  const run = stage.runStore.get(runId);
  if (status !== null) {
    stage.runStore.quality.appendEvent({ runId, snapshotId: stage.runStore.quality.latestSnapshot(runId).id, kind: 'closure',
      actor: 'server', dedupeKey: 'closure:' + randomUUID(),
      body: { version: 1, stepIndex: run.currentStepIndex, attempt: 1, stage: 'completion', status, candidateDigest: CANDIDATE,
        route: null, reasons: [], deferrals: [],
        // A result that is not verified here is one whose only check was skipped.
        ...(status === 'deferred' && { unverified: [{ id: 'R1', reason: 'No browser on this machine', outcome: 'skipped' }] }) } });
  }
  const done = status !== null;
  const steps = run.steps.map((one, i) => i === run.currentStepIndex
    ? { ...one, status: done ? 'complete' : 'failed', finishedAt: stage.time } : one);
  stage.runStore.update(runId, { status: done ? 'complete' : 'error', error: done ? null : 'The step failed', inputRequest: null,
    steps, finishedAt: stage.time });
}

/** A confirmed (or retracted) finding that the later run corrected what the origin run delivered. */
export function linkFinding(stage, originRun, sourceRun, action, expectedRevision, minute, day = DAY) {
  stage.time = at(minute, day);
  return stage.links.write({ operationId: randomUUID(), originRun, sourceRun, findingKey: 'total-wrong', candidateDigest: CANDIDATE,
    checkId: 'R1', action, expectedRevision, reason: 'The total was wrong', proof: 'A later run corrected it', failure: 'Wrong total',
    severity: 'high', phase: null, risk: null, cause: null, prevention: null });
}
