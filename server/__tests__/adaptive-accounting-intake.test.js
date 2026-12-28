import { afterEach, describe, expect, it, vi } from 'vitest';
import Database from 'better-sqlite3';
import express from 'express';
import supertest from 'supertest';
import { randomUUID } from 'node:crypto';
import { createPipelinesRouter } from '../routes/pipelines.js';
import { createPhaseRoundStore } from '../pipelines/phase-round-store.js';
import { createRunStore } from '../pipelines/run-store.js';
import { createAgentStore } from '../pipelines/agent-store.js';
import { createWorkflowStore } from '../pipelines/workflow-store.js';
import { createSettingsStore } from '../pipelines/settings-store.js';
import { createDecisionStore } from '../pipelines/decision-store.js';
import { createNoteStore } from '../pipelines/note-store.js';
import { createReviewStore } from '../pipelines/review-store.js';
import { createAnswerStore } from '../pipelines/answer-store.js';
import { createRequestStore, serializeStartParams } from '../pipelines/request-store.js';
import { createRoleStore, createStepPresetStore, createTeamStore, createTemplateStore } from '../pipelines/library-store.js';
import { createTaskStore } from '../tasks/task-store.js';

const RUNS = '/api/pipelines/runs';
const PATHS = ['/srv/worktrees/one', '/srv/worktrees/two', '/srv/worktrees/three'];
const objective = { version: 'objective-v1', continuesRunId: null };
const cleanup = [];
afterEach(() => { cleanup.splice(0).forEach(fn => fn()); });

function setup(requestOptions) {
  const db = new Database(':memory:');
  cleanup.push(() => db.close());
  const agentStore = createAgentStore(db);
  const workflowStore = createWorkflowStore(db);
  const settingsStore = createSettingsStore(db);
  const runStore = createRunStore(db);
  const requestStore = createRequestStore(db, requestOptions);
  const teamStore = createTeamStore(db);
  const roleStore = createRoleStore(db);
  roleStore.ensureRole('Developer', 'Builds');
  const projects = ['Demo', 'Other'].map(name => ({ name, path: '/srv/' + name.toLowerCase(), host: 'local', repositories: [] }));
  const listWorktrees = vi.fn(async () => PATHS.map((path, index) => ({ path, head: 'a'.repeat(40), branch: 'feature/' + index, missing: false })));
  const app = express();
  app.use(createPipelinesRouter({
    db, agentStore, workflowStore, settingsStore, runStore, requestStore, teamStore, roleStore, phaseRoundStore: createPhaseRoundStore(db),
    decisionStore: createDecisionStore(db), noteStore: createNoteStore(db), reviewStore: createReviewStore(db), answerStore: createAnswerStore(db),
    templateStore: createTemplateStore(db), stepPresetStore: createStepPresetStore(db), taskStore: createTaskStore(db),
    taskService: { plan: vi.fn(), createPlanned: vi.fn() }, closeRunTerminals: async () => ({ closed: [], notClosed: [] }),
    findProject: name => projects.find(one => one.name === name) ?? null,
    preflight: async () => ({ eligible: true, reasons: [], branch: 'main', head: 'a'.repeat(40), dirty: false }),
    sourceIdentity: async () => ({ head: 'a'.repeat(40), changes: 'b'.repeat(64) }),
    dependencyFs: {
      async lstat() { throw Object.assign(new Error('Missing'), { code: 'ENOENT' }); },
      async realpath(file) { return file; },
      async readFile() { throw Object.assign(new Error('Missing'), { code: 'ENOENT' }); },
    },
    resolveHomeRepoPath: async ({ projectPath }) => projectPath,
    listWorktrees, readWorktreeChanges: async () => ({ readable: true, dirty: false }), realpath: async value => value, execFile: 'exec-file-stub',
    scheduleStart: () => {},
  }));
  const agent = agentStore.create({ name: 'Builder', launchCommand: 'codex --model gpt-5', resetCommand: '/clear' });
  const team = teamStore.create({ name: 'Builders', members: [{ role: 'Developer', agentId: agent.id }] });
  const workflow = workflowStore.create({ name: 'Build', agentsDecide: false, nodes: [{ name: 'Develop', role: 'Developer', prompt: 'Implement {input}', repeat: { mode: 'once' } }] });
  const body = (requestId, place = 0, extra = {}) => ({ requestId, workflowId: workflow.id, teamId: team.id, project: 'Demo', input: 'Show the total', worktreePath: PATHS[place], skipSync: true, ...extra });
  const start = sent => supertest(app).post(RUNS).send(sent);
  const events = () => db.prepare('SELECT * FROM quality_events ORDER BY rowid').all();
  return { app, db, runStore, requestStore, body, start, events };
}

describe('adaptive-accounting intake', () => {
  it('opens one objective for a started run, however often the start is sent', async () => {
    const { app, body, start, events, runStore, db } = setup();
    const sent = body('one', 0, { objective });
    const first = await start(sent);
    expect(first.status, JSON.stringify(first.body)).toBe(201);
    expect(first.body.objectiveId).toBe(first.body.id);
    const replays = await Promise.all([start(sent), start(sent)]);
    expect(replays.map(one => [one.status, one.body.id])).toEqual([[200, first.body.id], [200, first.body.id]]);
    expect(events()).toHaveLength(1);
    expect(runStore.quality.objectives.read(first.body.id).objectiveId).toBe(first.body.id);
    expect((await supertest(app).get(`${RUNS}/${first.body.id}`)).body.objectiveId).toBe(first.body.id);
    expect((await start(body('one'))).status).toBe(409);
    expect(createRequestStore(db).get('one').params).toContain('"objective":{"version":"objective-v1","continuesRunId":null}');
  });
  it('leaves an ordinary start, its record and its answers as they were', async () => {
    const { app, body, start, events, requestStore } = setup();
    const sent = body('plain');
    const run = await start(sent);
    expect(run.status, JSON.stringify(run.body)).toBe(201);
    expect(run.body).not.toHaveProperty('objectiveId');
    expect(events()).toEqual([]);
    expect(requestStore.get('plain').params).not.toContain('objective');
    expect(requestStore.get('plain').params).toBe(serializeStartParams({ ...sent, objective: undefined }));
    const records = await supertest(app).get(`${RUNS}/${run.body.id}/quality/records`);
    expect(records.body).toMatchObject({ data: [], corruptRecords: [] });
  });
  it('continues the objective of an earlier run', async () => {
    const { body, start } = setup();
    const first = (await start(body('one', 0, { objective }))).body;
    const second = await start(body('two', 1, { objective: { ...objective, continuesRunId: first.id } }));
    expect(second.status, JSON.stringify(second.body)).toBe(201);
    expect(second.body.objectiveId).toBe(first.id);
    const third = await start(body('three', 2, { objective: { ...objective, continuesRunId: second.body.id } }));
    expect(third.body.objectiveId).toBe(first.id);
  });
  it('refuses a predecessor that is unknown, has no objective or is in another project, before anything is kept', async () => {
    const { body, start, runStore, requestStore } = setup();
    const plain = (await start(body('plain'))).body;
    const other = (await start(body('one', 1, { objective }))).body;
    for (const [continuesRunId, extra] of [[randomUUID(), {}], [plain.id, {}], [other.id, { project: 'Other' }]]) {
      const refused = await start(body('refused', 2, { objective: { ...objective, continuesRunId }, ...extra }));
      expect(refused.status).toBe(400);
      expect(refused.body).toMatchObject({ traceId: expect.any(String), errors: [{ field: 'objective.continuesRunId' }] });
      expect(requestStore.get('refused')).toBeNull();
    }
    expect(runStore.list()).toHaveLength(2);
  });
  it.each([
    ['objective', null], ['objective', []], ['objective', 'objective-v1'], ['objective.version', { continuesRunId: null }],
    ['objective.version', { version: 'objective-v2', continuesRunId: null }], ['objective.continuesRunId', { version: 'objective-v1' }],
    ['objective.continuesRunId', { version: 'objective-v1', continuesRunId: "' OR 1=1 --" }], ['objective.owner', { ...objective, owner: true }],
  ])('names %s when the start field is not valid', async (field, value) => {
    const { body, start, requestStore } = setup();
    const refused = await start(body('bad', 0, { objective: value }));
    expect(refused.status).toBe(400);
    expect(refused.body.errors.map(one => one.field)).toEqual([field]);
    expect(requestStore.get('bad')).toBeNull();
  });
  it('lists the intake that never became a run, and only where accounting was asked for', () => {
    let second = 0;
    const { requestStore, body } = setup({ now: () => `2026-01-01T00:00:0${second}.000Z` });
    const reserve = (id, extra, steps) => {
      requestStore.reserve(id, serializeStartParams(body(id, 0, extra)));
      let from = 'reserved';
      for (const to of steps) { requestStore.transition(id, { from, to }); from = to; }
    };
    reserve('failed', { objective }, ['failed']);
    reserve('closed', { objective }, ['failed', 'closed']);
    reserve('waiting', { objective }, []);
    reserve('published', { objective }, ['published']);
    reserve('ordinary', {}, ['failed']);
    second = 1;
    reserve('abandoned', { objective }, ['failed']);
    const runId = randomUUID();
    requestStore.assignRunId('closed', runId);
    const listed = requestStore.listObjectiveIntake();
    // By creation time, and by request ID where that is the same: 'abandoned' came a second after the others.
    expect(listed.map(one => [one.requestId, one.state, one.runId]))
      .toEqual([['closed', 'closed', runId], ['failed', 'failed', null], ['abandoned', 'failed', null]]);
    expect(listed[0]).toEqual({ requestId: 'closed', runId, project: 'Demo', workflowId: body('x').workflowId, state: 'closed', createdAt: '2026-01-01T00:00:00.000Z' });
  });
});
