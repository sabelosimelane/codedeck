import { describe, it, expect } from 'vitest';
import express from 'express';
import request from 'supertest';
import Database from 'better-sqlite3';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { execFile as execFileCb } from 'node:child_process';
import { promisify } from 'node:util';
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
import { runNeedsOwner } from '../mobile-integration.js';
import { createRequestStore } from '../pipelines/request-store.js';
import { createLocalManifest } from '../pipelines/review-protocol.js';
import { buildCandidateManifest } from '../pipelines/candidate-manifest.js';

const execFile = promisify(execFileCb);
const BASE = '/api/pipelines';

async function initRepo() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'quality-api-'));
  const git = (...args) => execFile('git', ['-C', dir, ...args], {
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Test',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'Test',
      GIT_COMMITTER_EMAIL: 'test@example.com',
    },
  });
  await git('init', '-b', 'main');
  await fs.mkdir(path.join(dir, 'docs/specifications'), { recursive: true });
  await fs.writeFile(path.join(dir, 'docs/specifications/feat.md'), [
    '# Feature',
    '## Acceptance Criteria',
    '- **AC-1**: Endpoint returns 200.',
    '- **AC-2**: Invalid input returns 400.',
  ].join('\n'));
  await git('add', '.');
  await git('commit', '-m', 'init');
  const { stdout } = await git('rev-parse', 'HEAD');
  return { dir, baseCommit: stdout.trim() };
}

function setupApp(repo) {
  const db = new Database(':memory:');
  const now = () => '2026-12-16T09:30:00.000Z';
  const runStore = createRunStore(db, { now });
  const agentStore = createAgentStore(db, { now });
  const workflowStore = createWorkflowStore(db, { now });
  const settingsStore = createSettingsStore(db, { now });
  const decisionStore = createDecisionStore(db, { now });
  const noteStore = createNoteStore(db, { now });
  const reviewStore = createReviewStore(db, { now });
  const answerStore = createAnswerStore(db, { now });
  const emptyLib = { list: () => [] };
  const templateStore = emptyLib;
  const stepPresetStore = emptyLib;
  const teamStore = emptyLib;
  const roleStore = emptyLib;
  const requestStore = createRequestStore(db, { now });

  const taskMap = new Map();
  const taskStore = {
    get: id => taskMap.get(id) ?? null,
    list: () => [...taskMap.values()],
  };

  const router = createPipelinesRouter({
    phaseRoundStore: createPhaseRoundStore(db),
    runStore,
    agentStore,
    workflowStore,
    settingsStore,
    decisionStore,
    noteStore,
    reviewStore,
    answerStore,
    templateStore,
    stepPresetStore,
    teamStore,
    roleStore,
    requestStore,
    taskStore,
    taskService: { plan: async () => ({}), createPlanned: async () => ({}) },
    closeRunTerminals: async () => ({ closed: [], notClosed: [] }),
    findProject: name => (name === 'Demo' ? { name: 'Demo', path: repo.dir, host: 'local' } : null),
    scheduleRun: () => {},
  });

  const app = express();
  app.use(router);
  return { app, db, runStore, taskMap, router, requestStore };
}

function seedRun(runStore, repo, { taskId = null, requirements = [], delivery = false } = {}) {
  const id = randomUUID();
  return runStore.create({
    id,
    requestId: `req-${id.slice(0, 8)}`,
    workflowId: randomUUID(),
    project: 'Demo',
    host: 'local',
    input: 'docs/specifications/feat.md',
    status: 'running',
    stopReason: null,
    currentStepIndex: 0,
    error: null,
    definition: {
      workflowId: randomUUID(),
      workflowName: 'Feature build',
      ...(delivery && {closureCapability:'delivery-v1'}),
      workflowRevision: 1,
      agentsDecide: false,
      progressFile: null,
      notesDir: null,
      inputMode: 'path',
      team: null,
      steps: [{
        kind: 'node',
        name: 'Develop',
        role: delivery ? 'Tester' : 'Developer',
        ...(delivery && {testCapability:'test-v1'}),
        prompt: 'Build',
        repeat: { mode: 'once' },
        readOnly: false,
        approval: false,
        askOwner: false,
        agent: { id: randomUUID(), name: 'Agent', launchCommand: 'cmd', resetCommand: 'reset' },
      }],
    },
    steps: [{
      status: 'running', attempt: 1, iteration: 1, roundsCompleted: 0, detail: null,
      sessionId: null, priorSessionIds: [], startedAt: '2026-12-16T09:30:00.000Z', finishedAt: null, elapsedMs: 0,
    }],
    homePath: repo.dir,
    worktreePath: repo.dir,
    worktreeBranch: 'main',
    baseCommit: repo.baseCommit,
    worktreeState: 'present',
    worktreeDetail: null,
    inputRequest: null,
    taskId,
    attachments: [],
    finishedAt: null,
    qualitySnapshot: {
      digest: 'a'.repeat(64),
      body: {
        version: 1,
        requirements,
        coverage: requirements.length
          ? { status: 'complete', reason: null, missingSources: [] }
          : { status: 'missing', reason: 'No requirements extracted.', missingSources: [] },
        dependencies: [],
        decisions: [],
      },
    },
  });
}

describe('GET /api/pipelines/runs/:id/quality and /quality/records', () => {
  it('returns quality summary with coverage, lineage, blockers, and rejects unknown query params', async () => {
    const repo = await initRepo();
    const { app, runStore } = setupApp(repo);
    const run = seedRun(runStore, repo, {
      requirements: [
        { id: 'AC-1', excerpt: 'Endpoint returns 200.', applicability: 'required', critical: true, phase: 1 },
        { id: 'AC-2', excerpt: 'Invalid input returns 400.', applicability: 'required', critical: true, phase: 1 },
      ],
    });
    const snap = runStore.quality.latestSnapshot(run.id);
    const manifest = await buildCandidateManifest({
      repositories: [{ repository: 'Demo', worktreePath: repo.dir, baseCommit: repo.baseCommit, progressFile: null }],
    });
    runStore.quality.appendEvent({
      runId: run.id,
      snapshotId: snap.id,
      kind: 'check',
      actor: 'agent:Tester',
      dedupeKey: 'ev-1',
      body: { version: 1, checkId: 'AC-1', outcome: 'pass', snapshotDigest: snap.digest, candidateDigest: manifest.manifestDigest },
    });

    const res = await request(app).get(`${BASE}/runs/${run.id}/quality`);
    expect(res.status).toBe(200);
    expect(res.headers['x-trace-id']).toBeTruthy();
    expect(res.body.runId).toBe(run.id);
    expect(res.body.coverage).toMatchObject({
      status: 'complete',
      originalCount: 2,
      currentCount: 2,
      metCount: 1,
    });
    expect(res.body.evidenceRevision).toMatchObject({ snapshotOrdinal: 1, eventSeq: 1, totalEvents: 1 });

    // Unknown query parameter returns 400 RFC 9457 with errors and traceId
    const bad = await request(app).get(`${BASE}/runs/${run.id}/quality?foo=bar`);
    expect(bad.status).toBe(400);
    expect(bad.body).toMatchObject({ traceId: expect.any(String), errors: [{ field: 'foo', message: expect.any(String) }] });

    // Unknown run returns 404
    const missing = await request(app).get(`${BASE}/runs/${randomUUID()}/quality`);
    expect(missing.status).toBe(404);
  });

  it('returns paged, filtered, sorted quality records across linked task runs and validates query params', async () => {
    const repo = await initRepo();
    const { app, runStore } = setupApp(repo);
    const taskId = randomUUID();
    const run1 = seedRun(runStore, repo, { taskId });
    const run2 = seedRun(runStore, repo, { taskId });

    const snap1 = runStore.quality.latestSnapshot(run1.id);
    const snap2 = runStore.quality.latestSnapshot(run2.id);

    runStore.quality.appendEvent({
      runId: run1.id, snapshotId: snap1.id, kind: 'check', actor: 'agent:Tester', dedupeKey: 'r1-c1',
      body: { version: 1, checkId: 'AC-1', outcome: 'pass' },
    });
    runStore.quality.appendEvent({
      runId: run2.id, snapshotId: snap2.id, kind: 'finding', actor: 'agent:Reviewer', dedupeKey: 'r2-f1',
      body: { version: 1, checkId: 'AC-2', severity: 'high', status: 'open' },
    });

    // Default includes linked runs
    const allRes = await request(app).get(`${BASE}/runs/${run2.id}/quality/records?size=1&page=0&sort=createdAt,asc`);
    expect(allRes.status).toBe(200);
    expect(allRes.body.data).toHaveLength(1);
    expect(allRes.body.page).toEqual({
      currentPage: 0,
      size: 1,
      totalElements: 2,
      totalPages: 2,
      hasNextPage: true,
    });

    // Filter by kind and includeLinked=false
    const filtered = await request(app).get(`${BASE}/runs/${run2.id}/quality/records?kind=finding&includeLinked=false`);
    expect(filtered.status).toBe(200);
    expect(filtered.body.data).toHaveLength(1);
    expect(filtered.body.data[0].kind).toBe('finding');

    // Invalid filter & sort return 400 with field errors
    const invalid = await request(app).get(`${BASE}/runs/${run2.id}/quality/records?kind=bogus&sort=bad,asc`);
    expect(invalid.status).toBe(400);
    expect(invalid.body.errors.length).toBeGreaterThanOrEqual(1);
    expect(invalid.body.traceId).toBeTruthy();
  });
});

it.each([false, true])('counts the changes of a task from its base branch once it took that branch in (delivery run: %s)', async delivery => {
  const repo = await initRepo();
  const task = { ...repo, dir: `${repo.dir}-replies` };
  const git = async (...args) => (await execFile('git', ['-C', repo.dir, '-c', 'user.name=Test', '-c', 'user.email=test@example.com', ...args])).stdout.trim();
  await git('worktree', 'add', '-q', '-b', 'task/replies', task.dir, 'main');
  await fs.writeFile(path.join(repo.dir, 'upstream.js'), 'export const u = 1;\n');
  await git('add', 'upstream.js');
  await git('commit', '-q', '-m', 'upstream change');
  const taken = await git('rev-parse', 'HEAD');
  await git('-C', task.dir, 'merge', '-q', '--ff-only', 'main');

  const { app, runStore, taskMap } = setupApp(repo);
  const taskId = randomUUID();
  taskMap.set(taskId, { id: taskId, project: 'Demo', worktrees: [{
    id: randomUUID(), own: true, repository: 'app', repositoryPath: null, worktreePath: task.dir, branch: 'task/replies', baseBranch: 'main', baseCommit: repo.baseCommit, state: 'active',
  }] });
  const run = seedRun(runStore, task, { taskId, delivery });

  const { status, body } = await request(app).get(`${BASE}/runs/${run.id}/quality`);
  expect(status).toBe(200);
  expect(body.lineage).toMatchObject({ baseChanged: true, originalBases: { app: repo.baseCommit } });
  expect(body.candidate.repositories).toMatchObject([{ repository: 'app', baseCommit: taken, originalBaseCommit: repo.baseCommit, upstreamOnlyCount: 1 }]);
});

it('returns the latest run decision independently of linked runs and earlier successful candidates', async () => {
  const repo = await initRepo();
  const { app, runStore, db } = setupApp(repo);
  try {
    const taskId = randomUUID();
    const first = seedRun(runStore, repo, { taskId, requirements: [] });
    const run = seedRun(runStore, repo, { taskId, requirements: [] });
    const url = BASE + '/runs/' + run.id + '/quality';
    const record = (runId, stage, digest, patch = {}) => runStore.quality.appendEvent({
      runId, snapshotId: runStore.quality.latestSnapshot(runId).id, actor: 'server', kind: 'closure', dedupeKey: stage,
      body: { version: 1, stepIndex: 0, attempt: 1, status: 'verified', candidateDigest: digest,
        route: null, reasons: [], deferrals: [], stage, ...patch },
    });
    record(first.id, 'completion', 'a'.repeat(64));
    expect((await request(app).get(url).expect(200)).body).toMatchObject({ closure: null, lastVerifiedDigest: null });
    record(run.id, 'completion', 'b'.repeat(64));
    record(run.id, 'commit', 'c'.repeat(64));
    record(run.id, 'limit', null, { status: 'blocked', route: 'owner', reasons: ['Proof missing'] });
    const reads = await Promise.all([request(app).get(url), request(app).get(url)]);
    for (const res of reads) expect(res.body).toMatchObject({ lastVerifiedDigest: 'b'.repeat(64),
      closure: { stage: 'limit', status: 'blocked', route: 'owner', reasons: ['Proof missing'] } });
    for (const value of ['', '<script>bad</script>', '1 OR 1=1']) {
      const bad = await request(app).get(url).query({ unexpected: value });
      expect(bad.status).toBe(400);
      expect(bad.body.traceId).toBeTruthy();
      if (value) expect(bad.text).not.toContain(value);
    }
  } finally { db.close(); }
});

it('returns the engine candidate for a verified delivery and invalidates it on edits',async()=>{
  const repo = await initRepo();
  const {app,runStore} = setupApp(repo);
  const run = seedRun(runStore,repo,{delivery:true,requirements:[{id:'AC-1',excerpt:'Save'}]});
  const snap = runStore.quality.latestSnapshot(run.id);
  const listRunPlaces = async()=>({worktrees:[{repository:path.basename(repo.dir),path:repo.dir,baseCommit:repo.baseCommit}]});
  const manifest = await createLocalManifest({listRunPlaces,qualityStore:runStore.quality})(run);
  runStore.quality.appendEvent({runId:run.id,snapshotId:snap.id,kind:'check',actor:'agent:Tester',dedupeKey:'pass',
    body:{version:1,checkId:'AC-1',outcome:'pass',snapshotDigest:snap.digest,candidateDigest:manifest.manifestDigest}});
  const inspect = async()=> (await request(app).get(BASE+'/runs/'+run.id+'/quality').expect(200)).body;
  expect((await inspect()).requirements[0].status).toBe('met');
  await fs.writeFile(path.join(repo.dir,'fixture.json'),'{}');
  expect((await inspect()).requirements[0].status).toBe('stale');
});

describe('A14 released requests and quality boundaries', () => {
  const intent = () => ({workflowId:randomUUID(), project:'Demo', input:'Build receipt',teamId:randomUUID(),requestId:'accepted-request'});
  it('replays a persisted legacy start without consulting changed launch prerequisites and preserves phone input', async () => {
    const repo=await initRepo();
    const {app,db,runStore,requestStore}=setupApp(repo);
    try {
      const run=seedRun(runStore,repo,{delivery:true});
      const body={...intent(),workflowId:run.workflowId,input:run.input,requestId:run.requestId};
      const {workflowId,project,input,teamId}=body;
      requestStore.reserve(body.requestId,JSON.stringify({workflowId,project,input,place:{kind:'new'},teamId}));
      requestStore.assignRunId(body.requestId,run.id);
      const replay=await request(app).post(BASE+'/runs').send(body).expect(200);
      expect(replay.body.id).toBe(run.id);
      for(const key of ['preflight','quality','qualitySnapshot','requirements']) expect(replay.body).not.toHaveProperty(key);
      expect(runStore.list()).toHaveLength(1);
      await request(app).post(BASE+'/runs').send({...body,input:'different'}).expect(409);
      const awaiting={...run,status:'awaiting_approval',steps:[{...run.steps[0],sessionId:'Demo-1'}]};
      expect(runNeedsOwner([awaiting],'Demo-1')).toBe(true);
      expect(runNeedsOwner([{...awaiting,purpose:'eval'}],'Demo-1')).toBe(false);
      expect(runNeedsOwner([run],'Demo-1')).toBe(false);
    } finally { db.close(); }
  });
  it('reports every invalid collection field and traces malformed and missing requests without echoing input',async()=>{
    const repo=await initRepo();
    const {app,db,runStore}=setupApp(repo);
    try {
      const run=seedRun(runStore,repo);
      const url=BASE+'/runs/'+run.id+'/quality';
      for(const res of [
        await request(app).get(url+'/records').query({page:'',size:101,kind:'hidden-value',sort:'bad,desc'}).expect(400),
        await request(app).post(BASE+'/runs/preflight').query({page:'1e1',size:0,available:'hidden-value',sort:'bad,asc'}).send({intent:intent(),decisions:[],additions:[]}).expect(400)
      ]) {
        expect(res.body.errors.map(e=>e.field).sort()).toEqual([res.body.path.endsWith('/records')?'kind':'available','page','size','sort']);
        expect(res.text).not.toContain('hidden-value');
        expect(res.body.traceId).toBe(res.headers['x-trace-id']);
        expect(res.body.instance).toBe(res.body.path);
      }
      for(const response of [
        await request(app).get(url).query({unexpected:'hidden-value'}).expect(400),
        await request(app).get(BASE+'/runs/'+randomUUID()+'/quality').expect(404),
        await request(app).post(BASE+'/runs').send({}).expect(400),
        await request(app).post(BASE+'/runs/preflight').type('json').send('{').expect(400),
      ]) {
        expect(response.body.instance).toBe(response.body.path);
        expect(response.body.traceId).toBeTruthy();
      }
      await request(app).get(url+'/records?page=0&size=100').expect(200);
    } finally { db.close(); }
  });
  it('rejects forged agent and cross-site owner decisions before provisioning',async()=>{
    const {router,app,db,runStore}=setupApp({dir:'/unavailable'});
    try {
      const body={...intent(),preflight:{digest:'a'.repeat(64),decisions:[{id:'check',action:'defer',reason:'Later',value:'Follow up'}],additions:[]}};
      await expect(router.startRun(body)).rejects.toMatchObject({status:403});
      await request(app).post(BASE+'/runs').set('Sec-Fetch-Site','cross-site').send(body).expect(403);
      expect(runStore.list()).toEqual([]);
    } finally { db.close(); }
  });
});

it('projects the latest revised findings and blocker count, retaining the original review history', async () => {
  const repo = await initRepo();
  const { app, runStore, db } = setupApp(repo);
  try {
    const run = seedRun(runStore, repo);
    const snapshotId = runStore.quality.latestSnapshot(run.id).id;
    const common = {version:1, stepIndex:0, attempt:1, candidateDigest:'a'.repeat(64)};
    const add = (kind, fields, dedupeKey = kind) => runStore.quality.appendEvent({
      runId:run.id,snapshotId,kind,actor:kind==='scope'?'server':'agent:Review',dedupeKey,body:{...common,...fields},
    });
    const get = async () => (await request(app).get(BASE+'/runs/'+run.id+'/quality').expect(200)).body;
    const high = {severity:'high',location:'a:1',consequence:'stale value',check:'replay'};
    const medium = {...high,severity:'medium',location:'b:3'};
    add('scope',{stepName:'Review',capability:'independent',scope:'whole_change',reason:'unphased',completionBlocked:false,phase:null,openPhases:0,context:'fresh',independent:true});
    add('initial_review',{pass:1,findings:[]});
    add('reconciliation',{pass:1});
    expect((await get()).review.steps[0].findings).toEqual([]);
    add('reconciliation',{pass:2,findings:[high,medium]},'revised');
    const updated = await get();
    expect(updated.review.steps[0].findings).toEqual([high,medium]);
    expect(updated.blockers.openHighFindings).toBe(1);
    add('reconciliation',{pass:3,findings:[]},'report');
    const cleared = await get();
    expect(cleared.review.steps[0].findings).toEqual([]);
    expect(cleared.blockers.openHighFindings).toBe(0);
    expect(cleared.evidenceRevision.totalEvents).toBe(5);
  } finally { db.close(); }
});

describe('POST /api/pipelines/runs/:id/quality/dispositions', () => {
  const url = run => BASE + '/runs/' + run.id + '/quality/dispositions';
  const browser = req => req.set('Origin', 'http://localhost:43000').set('Sec-Fetch-Site', 'same-origin');
  async function setup() {
    const repo = await initRepo();
    const ctx = setupApp(repo);
    const run = seedRun(ctx.runStore, repo, { delivery: true, requirements: [{ id: 'AC-1', excerpt: 'Save' }] });
    const snap = ctx.runStore.quality.latestSnapshot(run.id);
    const report = (checkId, outcome) => ctx.runStore.quality.appendEvent({
      runId: run.id, snapshotId: snap.id, kind: 'check', actor: 'agent:Tester', dedupeKey: checkId + ':' + outcome,
      body: { protocol: 'test-v1', snapshotDigest: snap.digest, stepIndex: 0, attempt: 1, pass: 1,
        candidateDigest: 'b'.repeat(64), checkId, outcome,
        proof: { checkId, outcome, risk: 'boundary', scenario: 'release', assertion: 'released', expectedFailure: 'not released',
          observed: 'not run', procedure: 'release', evidence: 'report.json',
          disposition: outcome === 'pass' ? null : 'Owner check', contract: null, baseline: null, repair: null } },
    });
    const stored = () => ctx.runStore.quality.listEvents(run.id).filter(e => e.kind === 'disposition');
    return { ...ctx, run, report, stored };
  }

  it('records the owner deferral of a requirement and of a reported check, and replays an identical request', async () => {
    const { app, db, run, report, stored } = await setup();
    try {
      report('owner.release', 'skip');
      const first = await browser(request(app).post(url(run))).send({ checkId: 'AC-1', reason: ' Checked on the release list ' }).expect(201);
      expect(first.body).toEqual({ id: expect.any(String), runId: run.id, seq: expect.any(Number), kind: 'disposition',
        checkId: 'AC-1', action: 'defer', reason: 'Checked on the release list', createdAt: '2026-12-16T09:30:00.000Z' });
      const replay = await browser(request(app).post(url(run))).send({ checkId: 'AC-1', reason: 'Checked on the release list' }).expect(200);
      expect(replay.body).toEqual(first.body);
      await browser(request(app).post(url(run))).send({ checkId: 'owner.release', reason: 'I run this after the commit' }).expect(201);
      expect(stored().map(e => [e.actor, e.body])).toEqual([
        ['owner', { version: 1, action: 'defer', id: 'AC-1', requirementId: 'AC-1', reason: 'Checked on the release list' }],
        ['owner', { version: 1, action: 'defer', id: 'owner.release', checkId: 'owner.release', reason: 'I run this after the commit' }],
      ]);
      const quality = (await request(app).get(BASE + '/runs/' + run.id + '/quality').expect(200)).body;
      expect(quality.decisions.map(d => d.id)).toEqual(['AC-1', 'owner.release']);
      expect(quality.deferrableChecks).toEqual([
        { id: 'AC-1', kind: 'requirement', outcome: null, note: null, deferred: true },
        { id: 'owner.release', kind: 'check', outcome: 'skip', note: 'Owner check', deferred: true },
      ]);
    } finally { db.close(); }
  });

  it('lists what the owner can defer: open checks that did not pass or fail, and nothing for a run without closure', async () => {
    const { app, db, run, report, runStore } = await setup();
    try {
      report('suite.unit', 'fail');
      report('suite.e2e', 'flaky');
      report('suite.api', 'pass');
      const quality = (await request(app).get(BASE + '/runs/' + run.id + '/quality').expect(200)).body;
      expect(quality.deferrableChecks).toEqual([
        { id: 'AC-1', kind: 'requirement', outcome: null, note: null, deferred: false },
        { id: 'suite.e2e', kind: 'check', outcome: 'flaky', note: 'Owner check', deferred: false },
      ]);
      const plain = seedRun(runStore, { dir: run.worktreePath, baseCommit: run.baseCommit }, { requirements: [{ id: 'AC-1', excerpt: 'Save' }] });
      expect((await request(app).get(BASE + '/runs/' + plain.id + '/quality').expect(200)).body.deferrableChecks).toEqual([]);
    } finally { db.close(); }
  });

  it('stores one record when the same deferral arrives twice at once', async () => {
    const { app, db, run, stored } = await setup();
    try {
      const send = () => browser(request(app).post(url(run))).send({ checkId: 'AC-1', reason: 'Later' });
      const statuses = (await Promise.all([send(), send()])).map(res => res.status).sort();
      expect(statuses).toEqual([200, 201]);
      expect(stored()).toHaveLength(1);
    } finally { db.close(); }
  });

  it('refuses a request that does not come from the owner browser and stores nothing', async () => {
    const { app, db, run, stored } = await setup();
    try {
      const body = { checkId: 'AC-1', reason: 'Later' };
      const refused = [
        await request(app).post(url(run)).send(body),
        await request(app).post(url(run)).set('Origin', 'http://localhost:43000').send(body),
        await request(app).post(url(run)).set('Origin', 'https://elsewhere.test').set('Sec-Fetch-Site', 'cross-site').send(body),
        await request(app).post(url(run)).set('Sec-Fetch-Site', 'same-origin').send(body),
      ];
      for (const res of refused) {
        expect(res.status).toBe(403);
        expect(res.body.traceId).toBe(res.headers['x-trace-id']);
        expect(res.body.instance).toBe(res.body.path);
      }
      expect(stored()).toEqual([]);
    } finally { db.close(); }
  });

  it('reports every invalid field together without echoing the input', async () => {
    const { app, db, run, stored } = await setup();
    try {
      const fields = async (send, query = {}) => {
        const res = await send(browser(request(app).post(url(run)).query(query)));
        expect(res.status).toBe(400);
        expect(res.body.traceId).toBeTruthy();
        expect(res.text).not.toContain('hidden-value');
        return res.body.errors.map(e => e.field).sort();
      };
      expect(await fields(req => req.send({}))).toEqual(['checkId', 'reason']);
      expect(await fields(req => req.send({ checkId: 7, reason: null }))).toEqual(['checkId', 'reason']);
      expect(await fields(req => req.send({ checkId: '  ', reason: '' }))).toEqual(['checkId', 'reason']);
      expect(await fields(req => req.send({ checkId: 'x'.repeat(201), reason: 'y'.repeat(501) }))).toEqual(['checkId', 'reason']);
      expect(await fields(req => req.send({ checkId: 'AC-1', reason: 'Later', action: 'hidden-value', actor: 'owner' }))).toEqual(['action', 'actor']);
      expect(await fields(req => req.send({ checkId: 'AC-1', reason: 'Later' }), { page: 'hidden-value' })).toEqual(['page']);
      expect(await fields(req => req.send(['hidden-value']))).toEqual(['body']);
      expect(await fields(req => req.type('json').send('{"checkId":"hidden-value"'))).toEqual(['body']);
      expect(await fields(req => req.send({ checkId: "hidden-value' OR 1=1 --", reason: 'Later' }))).toEqual(['checkId']);
      expect(stored()).toEqual([]);
    } finally { db.close(); }
  });

  it('refuses an unknown run and a check that failed', async () => {
    const { app, db, run, report, stored } = await setup();
    try {
      await browser(request(app).post(BASE + '/runs/' + randomUUID() + '/quality/dispositions')).send({ checkId: 'AC-1', reason: 'Later' }).expect(404);
      await browser(request(app).post(BASE + '/runs/not-a-run/quality/dispositions')).send({ checkId: 'AC-1', reason: 'Later' }).expect(404);
      report('suite.unit', 'fail');
      report('suite.unit', 'skip');
      const failed = await browser(request(app).post(url(run))).send({ checkId: 'suite.unit', reason: 'Later' }).expect(409);
      expect(failed.body.detail).toMatch(/failed/);
      expect(stored()).toEqual([]);
    } finally { db.close(); }
  });
});
