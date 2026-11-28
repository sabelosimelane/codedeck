import { afterEach, describe, expect, it, vi } from 'vitest';
import express from 'express';
import request from 'supertest';
import Database from 'better-sqlite3';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createEvalCaseStore } from '../evals/case-store.js';
import { readCaseFile } from '../evals/case-files.js';
import { createEvalsRouter, EvalHttpError } from '../routes/evals.js';

const cleanups = [];
const databases = [];
afterEach(() => {
  vi.restoreAllMocks();
  databases.splice(0).forEach((db) => db.close());
  cleanups.splice(0).forEach((dir) => rmSync(dir, { recursive: true, force: true }));
});

const temp = () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'codedeck-eval-api-'));
  cleanups.push(dir);
  return dir;
};

function git(cwd, ...args) {
  return execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

function commitFile(repo, name, content, message) {
  const { mkdirSync, writeFileSync } = process.getBuiltinModule('node:fs');
  mkdirSync(path.dirname(path.join(repo, name)), { recursive: true });
  writeFileSync(path.join(repo, name), content);
  git(repo, 'add', name);
  git(repo, 'commit', '-qm', message);
  return git(repo, 'rev-parse', 'HEAD');
}

/** One project whose own repository is a fixture with a source and a solution commit. */
function projectFixture() {
  const repo = temp();
  git(repo, 'init', '-qb', 'main');
  git(repo, 'config', 'user.email', 'eval@test.local');
  git(repo, 'config', 'user.name', 'Eval Test');
  const source = commitFile(repo, 'value.txt', '1\n', 'source');
  const solution = commitFile(repo, 'value.txt', '2\n', 'solution');
  return { repo, source, solution };
}

const soundCheck = (overrides = {}) => ({
  id: 'value-check',
  label: 'value is two',
  command: 'test "$(cat value.txt)" = 2',
  patch: false,
  expect: 'pass',
  before: 'fail',
  required: true,
  timeoutSec: 60,
  ...overrides,
});

const patchText = (value) => `diff --git a/patched.txt b/patched.txt\nnew file mode 100644\nindex 0000000..3be9c85\n--- /dev/null\n+++ b/patched.txt\n@@ -0,0 +1 @@\n+${value}\n`;

function setup(extras = {}) {
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
  const db = new Database(':memory:');
  databases.push(db);
  const store = createEvalCaseStore(db, { now: () => new Date().toISOString() });
  const fixture = projectFixture();
  const casesRoot = temp();
  const app = express();
  app.use(createEvalsRouter({
    caseStore: store,
    findProject: (name) => (name === 'shop' ? { name: 'shop' } : null),
    resolveCheckout: ({ project, repository }) => {
      if (project !== 'shop') throw new EvalHttpError(404, 'Project not found');
      if (repository !== 'api') throw new EvalHttpError(404, 'Repository not found');
      return fixture.repo;
    },
    casesRoot,
    workRoot: temp(),
    ...extras,
  }));
  return { app, store, fixture, casesRoot };
}

const createBody = (fixture, overrides = {}) => ({
  name: 'Value case',
  role: 'Developer',
  kind: 'developer',
  project: 'shop',
  repository: 'api',
  sourceCommit: fixture.source,
  seed: null,
  seedCommitted: false,
  solution: { from: fixture.source, to: fixture.solution },
  hidden: { commit: fixture.solution, paths: [] },
  prompt: 'Set the value to two.',
  readOnly: false,
  progressFile: null,
  notes: [],
  setup: false,
  checks: [soundCheck()],
  checkPatches: {},
  ticks: [],
  signal: null,
  referenceSec: 60,
  timeLimitSec: 120,
  ...overrides,
});

describe('POST /api/evals/cases', () => {
  it('creates a draft case from commits and writes exactly the files its manifest names', async () => {
    const { app, store, fixture } = setup();
    const response = await request(app).post('/api/evals/cases').send(createBody(fixture));
    expect(response.status).toBe(201);
    expect(response.body.state).toBe('draft');
    expect(response.body.revision).toBe(1);
    expect(response.body.files.map((file) => file.name)).toEqual(['solution.patch', 'source.tar']);
    expect(response.headers['x-trace-id']).toBeTruthy();
    const stored = store.get(response.body.id);
    expect(stored.manifest.sourceCommit).toBe(fixture.source);
  });

  it('an unknown commit returns 422 and leaves no case and no folder', async () => {
    const { app, store, casesRoot, fixture } = setup();
    const response = await request(app).post('/api/evals/cases').send(createBody(fixture, { sourceCommit: '0'.repeat(40) }));
    expect(response.status).toBe(422);
    expect(response.body.status).toBe(422);
    expect(response.body.traceId).toBeTruthy();
    expect(store.list()).toHaveLength(0);
    const { readdirSync } = process.getBuiltinModule('node:fs');
    expect(readdirSync(casesRoot)).toHaveLength(0);
  });

  it('a missing path and a patch that does not apply return 422 with no case', async () => {
    const { app, store, fixture } = setup();
    const missing = await request(app).post('/api/evals/cases')
      .send(createBody(fixture, { hidden: { commit: fixture.solution, paths: ['nope.txt'] } }));
    expect(missing.status).toBe(422);
    const badPatch = await request(app).post('/api/evals/cases').send(createBody(fixture, { seed: { patch: 'nope' } }));
    expect(badPatch.status).toBe(422);
    expect(store.list()).toHaveLength(0);
  });

  it('a non-applying solution patch returns 422 and leaves no case and no folder', async () => {
    const { app, store, casesRoot, fixture } = setup();
    const response = await request(app).post('/api/evals/cases')
      .send(createBody(fixture, { solution: { patch: 'not a patch at all' } }));
    expect(response.status).toBe(422);
    expect(response.body.status).toBe(422);
    expect(store.list()).toHaveLength(0);
    const { readdirSync } = process.getBuiltinModule('node:fs');
    expect(readdirSync(casesRoot)).toHaveLength(0);
  });

  it('an unknown project or repository returns 404', async () => {
    const { app, fixture } = setup();
    expect((await request(app).post('/api/evals/cases').send(createBody(fixture, { project: 'nope' }))).status).toBe(404);
    expect((await request(app).post('/api/evals/cases').send(createBody(fixture, { repository: 'nope' }))).status).toBe(404);
  });

  it('every failed field is named on 400', async () => {
    const { app, fixture } = setup();
    const response = await request(app).post('/api/evals/cases')
      .send(createBody(fixture, { name: '', kind: 'wizard', referenceSec: 0, checks: [] }));
    expect(response.status).toBe(400);
    const fields = response.body.errors.map((entry) => entry.field);
    expect(fields).toContain('name');
    expect(fields).toContain('kind');
    expect(fields).toContain('referenceSec');
    expect(fields).toContain('checks');
  });

  it('a duplicate name for the role returns 409', async () => {
    const { app, fixture } = setup();
    expect((await request(app).post('/api/evals/cases').send(createBody(fixture))).status).toBe(201);
    expect((await request(app).post('/api/evals/cases').send(createBody(fixture, { name: 'VALUE CASE' }))).status).toBe(409);
  });

  it('a role that is not an existing role returns 400 naming it', async () => {
    const { app, fixture } = setup({ findRole: (name) => (name === 'Developer' ? { name } : null) });
    const response = await request(app).post('/api/evals/cases').send(createBody(fixture, { role: 'Developr' }));
    expect(response.status).toBe(400);
    expect(response.body.errors).toContainEqual(expect.objectContaining({ field: 'role' }));
    expect((await request(app).post('/api/evals/cases').send(createBody(fixture))).status).toBe(201);
  });
});

describe('PUT /api/evals/cases/:id', () => {
  it('a stale revision is 409 and a changed check returns ready to draft with a raised revision', async () => {
    const { app, fixture } = setup();
    const created = (await request(app).post('/api/evals/cases').send(createBody(fixture))).body;
    // Validate first so the case is ready.
    expect((await request(app).post(`/api/evals/cases/${created.id}/validations`).send()).status).toBe(200);
    expect((await request(app).get(`/api/evals/cases/${created.id}`)).body.state).toBe('ready');

    const stale = await request(app).put(`/api/evals/cases/${created.id}`)
      .send({ ...createBody(fixture, { prompt: 'Other.' }), revision: 99 });
    expect(stale.status).toBe(409);

    const renamed = await request(app).put(`/api/evals/cases/${created.id}`)
      .send({ ...createBody(fixture, { name: 'Renamed' }), revision: 1 });
    expect(renamed.status).toBe(200);
    expect(renamed.body.revision).toBe(1);
    expect(renamed.body.state).toBe('ready');
    expect(renamed.body.validation).not.toBeNull();

    const changed = await request(app).put(`/api/evals/cases/${created.id}`)
      .send({ ...createBody(fixture, { name: 'Renamed', prompt: 'Build it twice.' }), revision: 1 });
    expect(changed.status).toBe(200);
    expect(changed.body.revision).toBe(2);
    expect(changed.body.state).toBe('draft');
    expect(changed.body.validation).toBeNull();
  });

  it('a changed patch text raises the revision, and a stale request never touches the files', async () => {
    const { app, store, casesRoot, fixture } = setup();
    const body = createBody(fixture, {
      kind: 'tester',
      solution: null,
      checks: [soundCheck({ id: 'p1', patch: true, expect: 'fail', before: 'fail', command: 'exit 1' })],
      checkPatches: { p1: patchText('first') },
    });
    const created = (await request(app).post('/api/evals/cases').send(body)).body;
    const patchOf = () => readCaseFile(casesRoot, created.id, 'checks/p1.patch').toString('utf8');
    expect(patchOf()).toBe(patchText('first'));

    // The manifest records only that the check has a patch, so this change is invisible
    // to it: the older implementation answered 200 and kept the old file.
    const stale = await request(app).put(`/api/evals/cases/${created.id}`)
      .send({ ...body, checkPatches: { p1: patchText('second') }, revision: 99 });
    expect(stale.status).toBe(409);
    expect(patchOf()).toBe(patchText('first'));
    expect(store.get(created.id).revision).toBe(1);

    const updated = await request(app).put(`/api/evals/cases/${created.id}`)
      .send({ ...body, checkPatches: { p1: patchText('second') }, revision: 1 });
    expect(updated.status).toBe(200);
    expect(updated.body.revision).toBe(2);
    expect(updated.body.state).toBe('draft');
    expect(patchOf()).toBe(patchText('second'));
  });

  it('a case keeps the role, kind, project and repository it was created with', async () => {
    const { app, fixture } = setup();
    const created = (await request(app).post('/api/evals/cases').send(createBody(fixture))).body;
    const response = await request(app).put(`/api/evals/cases/${created.id}`)
      .send({ ...createBody(fixture, { role: 'Tester', kind: 'tester' }), revision: 1 });
    expect(response.status).toBe(400);
    expect(response.body.errors.map((entry) => entry.field)).toEqual(expect.arrayContaining(['role', 'kind']));
    expect((await request(app).get(`/api/evals/cases/${created.id}`)).body.role).toBe('Developer');
  });
});

describe('case state', () => {
  it('retires and restores with the revision, and refuses a stale one', async () => {
    const { app, fixture } = setup();
    const created = (await request(app).post('/api/evals/cases').send(createBody(fixture))).body;
    expect((await request(app).put(`/api/evals/cases/${created.id}/state`).send({ state: 'retired', revision: 1 })).status).toBe(200);
    expect((await request(app).get(`/api/evals/cases/${created.id}`)).body.state).toBe('retired');
    expect((await request(app).put(`/api/evals/cases/${created.id}/state`).send({ state: 'draft', revision: 1 })).status).toBe(200);
    expect((await request(app).put(`/api/evals/cases/${created.id}/state`).send({ state: 'retired', revision: 99 })).status).toBe(409);
    expect((await request(app).put(`/api/evals/cases/${created.id}/state`).send({ state: 'ready', revision: 1 })).status).toBe(400);
  });

  it('a retired case cannot be validated', async () => {
    const { app, fixture } = setup();
    const created = (await request(app).post('/api/evals/cases').send(createBody(fixture))).body;
    await request(app).put(`/api/evals/cases/${created.id}/state`).send({ state: 'retired', revision: 1 });
    expect((await request(app).post(`/api/evals/cases/${created.id}/validations`).send()).status).toBe(409);
  });

  it('a ready case goes to retired, never back to draft by a state change alone', async () => {
    const { app, fixture } = setup();
    const created = (await request(app).post('/api/evals/cases').send(createBody(fixture))).body;
    expect((await request(app).post(`/api/evals/cases/${created.id}/validations`).send()).status).toBe(200);
    expect((await request(app).get(`/api/evals/cases/${created.id}`)).body.state).toBe('ready');
    expect((await request(app).put(`/api/evals/cases/${created.id}/state`).send({ state: 'draft', revision: 1 })).status).toBe(409);
    expect((await request(app).get(`/api/evals/cases/${created.id}`)).body.state).toBe('ready');
    expect((await request(app).put(`/api/evals/cases/${created.id}/state`).send({ state: 'retired', revision: 1 })).status).toBe(200);
  });
});

describe('POST /api/evals/cases/:id/validations', () => {
  it('a sound case reports before and after and becomes ready', async () => {
    const { app, fixture } = setup();
    const created = (await request(app).post('/api/evals/cases').send(createBody(fixture))).body;
    const response = await request(app).post(`/api/evals/cases/${created.id}/validations`).send();
    expect(response.status).toBe(200);
    expect(response.body.passed).toBe(true);
    expect(response.body.problems).toEqual([]);
    expect(response.body.before).toHaveLength(1);
    expect(response.body.after).toHaveLength(1);
    expect(response.body.before[0]).toMatchObject({ observed: 'fail', timedOut: false });
    expect(response.body.after[0]).toMatchObject({ observed: 'pass', timedOut: false });
    expect((await request(app).get(`/api/evals/cases/${created.id}`)).body.state).toBe('ready');
  });

  it('a timed out check is recorded as timed out in the response and on the stored case', async () => {
    const { app, fixture } = setup();
    const created = (await request(app).post('/api/evals/cases').send(createBody(fixture, {
      kind: 'tester', solution: null, checks: [soundCheck({ command: 'sleep 10', timeoutSec: 5 })],
    }))).body;
    const response = await request(app).post(`/api/evals/cases/${created.id}/validations`).send();
    expect(response.status).toBe(200);
    expect(response.body.before[0]).toMatchObject({ observed: 'fail', exitCode: null, timedOut: true });
    // Retained through storage: the case read back holds the same record.
    const stored = await request(app).get(`/api/evals/cases/${created.id}`);
    expect(stored.body.validation.before[0]).toMatchObject({ observed: 'fail', timedOut: true });
  }, 15000);

  it('an unsound case stays draft with the problem in words', async () => {
    const { app, fixture } = setup();
    const created = (await request(app).post('/api/evals/cases')
      .send(createBody(fixture, { checks: [soundCheck({ expect: 'fail' })] }))).body;
    const response = await request(app).post(`/api/evals/cases/${created.id}/validations`).send();
    expect(response.status).toBe(200);
    expect(response.body.passed).toBe(false);
    expect(response.body.problems.join(' ')).toMatch(/value-check/);
    expect((await request(app).get(`/api/evals/cases/${created.id}`)).body.state).toBe('draft');
  });

  it('an unknown case is 404', async () => {
    const { app } = setup();
    expect((await request(app).post('/api/evals/cases/11111111-1111-4111-8111-111111111111/validations').send()).status).toBe(404);
  });
});

describe('DELETE /api/evals/cases/:id', () => {
  it('deletes the case and removes its folder', async () => {
    const { app, store, casesRoot, fixture } = setup();
    const created = (await request(app).post('/api/evals/cases').send(createBody(fixture))).body;
    const { existsSync } = process.getBuiltinModule('node:fs');
    expect(existsSync(path.join(casesRoot, created.id))).toBe(true);
    expect((await request(app).delete(`/api/evals/cases/${created.id}`)).status).toBe(204);
    expect(store.get(created.id)).toBeNull();
    expect(existsSync(path.join(casesRoot, created.id))).toBe(false);
    expect((await request(app).delete(`/api/evals/cases/${created.id}`)).status).toBe(404);
  });
});

describe('GET /api/evals/cases', () => {
  async function seed(app, fixture, count, overrides = () => ({})) {
    const ids = [];
    for (let index = 0; index < count; index++) {
      const body = createBody(fixture, { name: `Case ${String(index).padStart(2, '0')}`, ...overrides(index) });
      const response = await request(app).post('/api/evals/cases').send(body);
      expect(response.status).toBe(201);
      ids.push(response.body.id);
    }
    return ids;
  }

  it('lists with the data and page envelope, filters, sorts and the id tiebreaker', async () => {
    const { app, fixture } = setup();
    await seed(app, fixture, 3, (index) => (index === 2 ? { role: 'Tester', kind: 'tester', solution: null, checks: [{ ...soundCheck(), before: 'fail' }] } : {}));
    const all = await request(app).get('/api/evals/cases');
    expect(all.status).toBe(200);
    expect(all.body.data).toHaveLength(3);
    expect(all.body.page.totalElements).toBe(3);
    expect(all.body.data[0].manifest).toBeTruthy();
    expect(all.body.data[0].files).toBeTruthy();

    const filtered = await request(app).get('/api/evals/cases').query({ role: 'Tester', kind: 'tester', state: 'draft' });
    expect(filtered.body.data).toHaveLength(1);
    expect(filtered.body.data[0].role).toBe('Tester');

    const byName = await request(app).get('/api/evals/cases').query({ sort: 'name,asc' });
    expect(byName.body.data.map((entry) => entry.name)).toEqual(['Case 00', 'Case 01', 'Case 02']);

    const first = await request(app).get('/api/evals/cases').query({ size: 2, page: 1 });
    expect(first.body.data).toHaveLength(1);
    expect(first.body.page.hasNextPage).toBe(false);

    const tooBig = await request(app).get('/api/evals/cases').query({ size: 101 });
    expect(tooBig.status).toBe(400);
    expect(await request(app).get('/api/evals/cases').query({ sort: 'nope,asc' })).toHaveProperty('status', 400);
    expect(await request(app).get('/api/evals/cases').query({ bogus: 'x' })).toHaveProperty('status', 400);
  });

  it('orders ties by id', async () => {
    // The app resolves the checkout to the fixture `setup` built; a second, unrelated
    // fixture would only share commits by accident (identical content and commit second).
    const { app, fixture } = setup();
    const first = await request(app).post('/api/evals/cases').send(createBody(fixture, { name: 'Same', role: 'Developer' }));
    const second = await request(app).post('/api/evals/cases').send(createBody(fixture, {
      name: 'Same', role: 'Tester', kind: 'tester', solution: null, checks: [{ ...soundCheck(), before: 'fail' }],
    }));
    expect(first.status).toBe(201);
    expect(second.status).toBe(201);
    const byName = await request(app).get('/api/evals/cases').query({ sort: 'name,asc' });
    expect(byName.body.data.map((entry) => entry.id)).toEqual([first.body.id, second.body.id].sort());
  });
});
