import { afterEach, expect, it } from 'vitest';
import Database from 'better-sqlite3';
import express from 'express';
import request from 'supertest';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createEvalCaseStore } from '../evals/case-store.js';
import { buildCaseDraft } from '../evals/case-draft.js';
import { createNoteStore } from '../pipelines/note-store.js';
import { createRunClock } from '../pipelines/run-clock.js';
import { createRunStore } from '../pipelines/run-store.js';
import { createEvalsRouter } from '../routes/evals.js';

const id = '11111111-1111-4111-8111-111111111111';
const commit = 'a'.repeat(40);
const roles = ['Developer', 'Reviewer', 'Tester', 'Architect'];
const stamp = ms => new Date(Date.UTC(2026, 10, 28) + ms).toISOString();
const agent = { id, name: 'Codex', launchCommand: 'codex', resetCommand: '/new' };
const definition = {
  workflowId: id, workflowName: 'Build', workflowRevision: 1, agentsDecide: false,
  progressFile: 'docs/todo.md', notesDir: '.codedeck/runs/11111111',
  steps: roles.map((role, index) => ({
    kind: 'node', name: ['Develop', 'Review', 'Test', 'Plan'][index], role, prompt: `${role}: build $& {input}`,
    askOwner: false, readOnly: index === 1, approval: false, repeat: { mode: 'once' }, agent,
  })),
};
const leaf = { status: 'pending', sessionId: null, priorSessionIds: [], attempt: 0, iteration: 0,
  roundsCompleted: 0, detail: null, startedAt: null, finishedAt: null, elapsedMs: 0 };
const finished = { id, purpose: 'work', status: 'complete', finishedAt: stamp(999_999), project: 'fixture',
  host: 'local', homePath: '/checkout/api', worktreePath: '/checkout/worktree', baseCommit: commit, definition,
  steps: roles.map(() => ({ ...leaf, attempt: 2 })) };
const bounds = [
  [0, 1, 'running', 0], [1, 1, 'running', 1000], [2, 1, 'running', 2000],
  [0, 2, 'pending', 3000], [0, 2, 'running', 4000], [1, 2, 'running', 5601],
  [1, 2, 'needs_input', 6501], [1, 2, 'running', 65_501], [2, 2, 'running', 66_001],
  [3, 2, 'running', 426_002], [3, 2, 'complete', 428_002],
].map(([step, attempt, status, at]) => ({ step, attempt, status, at: stamp(at) }));
const note = (stepIndex, at, content) => ({ stepIndex, createdAt: stamp(at), status: 'written', content });
const notes = [note(0, 500, 'Previous round'), note(0, 5500, 'Current develop'),
  note(1, 65_701, 'Current review'), note(2, 66_002, 'Selected step'), note(0, 500_000, 'Later note')];
const expectedNotes = [
  [],
  [{ name: '00-develop.md', content: 'Current develop' }],
  [{ name: '00-develop.md', content: 'Current develop' }, { name: '01-review.md', content: 'Current review' }],
];

it.each([[0, 2, 600], [1, 2, 600], [2, 361, 722]])('builds all fields for role %i including only earlier same-round notes', (stepIndex, referenceSec, timeLimitSec) => {
  const role = roles[stepIndex];
  expect(buildCaseDraft({ run: finished, stepIndex, attempt: 2, boundaries: bounds, notes, repository: 'api' })).toEqual({
    role, kind: role.toLowerCase(), project: 'fixture', repository: 'api', prompt: `${role}: build $& {input}`,
    readOnly: stepIndex === 1, progressFile: 'docs/todo.md', referenceSec, timeLimitSec,
    sourceCommit: commit, notes: expectedNotes[stepIndex], setup: true,
  });
});

it('uses the requested historical attempt rather than adding previous rounds to its active time', () => {
  const draft = buildCaseDraft({ run: finished, stepIndex: 1, attempt: 1, boundaries: bounds, notes, repository: 'api' });
  expect(draft.referenceSec).toBe(1);
  expect(draft.notes).toEqual([{ name: '00-develop.md', content: 'Previous round' }]);
});

it('excludes the time between looping to a completed attempt and launching the next one', () => {
  const boundaries = bounds.map((row, index) => index === 3 ? { ...row, status: 'running', attempt: 1 } : row);
  const draft = buildCaseDraft({ run: finished, stepIndex: 0, attempt: 1, boundaries, notes, repository: 'api' });
  expect(draft.referenceSec).toBe(1);
  expect(draft.notes).toEqual([]);
});

const cleanups = [];
afterEach(() => cleanups.splice(0).reverse().forEach(cleanup => cleanup()));

function setup() {
  // Git reports resolved paths (macOS /var is /private/var), as a real run's homePath is.
  const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'eval-drafts-')));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const homePath = path.join(root, 'checkout-api');
  const primary = path.join(root, 'primary');
  for (const repo of [primary, homePath]) execFileSync('git', ['init', '--quiet', '-b', 'main', repo]);
  execFileSync('git', ['-C', homePath, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test',
    'commit', '--quiet', '--allow-empty', '-m', 'Draft fixture']);
  const baseCommit = execFileSync('git', ['-C', homePath, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
  const db = new Database(':memory:');
  cleanups.push(() => db.close());
  let at = stamp(0);
  const runs = createRunStore(db, { now: () => at });
  const readClock = createRunClock(db);
  const notes = createNoteStore(db, { now: () => at });
  const cases = createEvalCaseStore(db);
  const run = runs.create({ ...finished, requestId: 'draft-1', workflowId: id, taskId: null,
    input: 'release accounts', status: 'pending', stopReason: null, currentStepIndex: 0, error: null,
    homePath, baseCommit, worktreePath: path.join(root, 'worktree-removed'), worktreeBranch: 'fixture',
    worktreeState: 'external', worktreeDetail: null, inputRequest: null, finishedAt: null,
    steps: roles.map(() => ({ ...leaf })),
    definition: { ...definition, steps: definition.steps.map(step => ({ ...step, prompt: `${step.role}: release accounts` })) },
  });
  const app = express().use(createEvalsRouter({
    caseStore: cases, pipelineRunStore: runs, readRunClock: readClock, noteStore: notes,
    loadProjects: () => [{ name: 'fixture', path: primary, repositories: [{ name: 'api', path: homePath }] }],
  }));
  const finish = () => {
    for (let i = 0; i < roles.length; i += 1) {
      at = stamp(1000 + i * 10_000);
      const current = runs.get(run.id);
      const steps = current.steps.map((step, index) => index === i ? {
        ...step, attempt: 1, status: 'running', startedAt: at,
      } : index === i - 1 ? { ...step, status: 'complete', finishedAt: at, elapsedMs: 10_000 } : step);
      runs.update(run.id, { status: 'running', currentStepIndex: i, steps });
      at = stamp(1500 + i * 10_000);
      notes.add({ runId: run.id, stepIndex: i, stepName: definition.steps[i].name, attempt: 1, pass: 1,
        status: 'written', summary: 'Fixture', content: `Note ${i}` });
    }
    at = stamp(41_000);
    const current = runs.get(run.id);
    current.steps[3] = { ...current.steps[3], status: 'complete', finishedAt: at, elapsedMs: 10_000 };
    runs.update(run.id, { status: 'complete', finishedAt: at, steps: current.steps });
  };
  return { app, run, cases, finish };
}

it.each([0, 1, 2])('POST drafts role %i from a real run with no case writes', async stepIndex => {
  const { app, run, cases, finish } = setup();
  finish();
  const { body } = await request(app).post('/api/evals/case-drafts').send({ runId: run.id, stepIndex, attempt: 1 }).expect(200);
  const role = roles[stepIndex];
  expect(body).toEqual({
    role, kind: role.toLowerCase(), project: 'fixture', repository: 'api', prompt: `${role}: release accounts`,
    readOnly: stepIndex === 1, progressFile: 'docs/todo.md', referenceSec: 10, timeLimitSec: 600,
    sourceCommit: run.baseCommit, notes: definition.steps.slice(0, stepIndex).map((step, i) => ({
      name: `0${i}-${step.name.toLowerCase()}.md`, content: `Note ${i}`,
    })), setup: true,
  });
  expect(cases.list()).toEqual([]);
});

it('refuses an unknown run, an unfinished run, an unsupported role and an unknown attempt', async () => {
  const { app, run, finish } = setup();
  const post = (body, status) => request(app).post('/api/evals/case-drafts')
    .send({ runId: run.id, stepIndex: 0, attempt: 1, ...body }).expect(status).expect('Content-Type', /problem\+json/);
  await post({ runId: '22222222-2222-4222-8222-222222222222' }, 404);
  await post({}, 409);
  finish();
  await post({ stepIndex: 3 }, 409);
  await post({ attempt: 2 }, 409);
});

it('returns all invalid request fields and a trace id in a 400 problem', async () => {
  const { app } = setup();
  const { body, headers } = await request(app).post('/api/evals/case-drafts')
    .send({ runId: 'bad', stepIndex: -1, attempt: 0, extra: true }).expect(400).expect('Content-Type', /problem\+json/);
  expect(body.errors.map(error => error.field).sort()).toEqual(['attempt', 'extra', 'runId', 'stepIndex']);
  expect(body.traceId).toBe(headers['x-trace-id']);
});
