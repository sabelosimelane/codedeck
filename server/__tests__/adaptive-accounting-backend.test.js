// The measured objective in the real backend: collected from the run clock, served and accepted over HTTP.
import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createRunClock } from '../pipelines/run-clock.js';
import { createRunStore } from '../pipelines/run-store.js';
import { backendWorld } from './helpers/backend.js';

const world = vi.hoisted(() => ({ runtime: null, client: null, collector: null }));
vi.mock('../terminal-runtime.js', async importOriginal => {
  const real = await importOriginal();
  return { ...real, createTerminalRuntime: (...args) => world.runtime(real.createTerminalRuntime(...args)) };
});
vi.mock('../cli-naming-client.js', async importOriginal => ({
  ...(await importOriginal()),
  createCliNamingClient: () => world.client,
}));
// The real collector; the test only keeps what the backend gave it.
vi.mock('../pipelines/objective-collector.js', async importOriginal => {
  const real = await importOriginal();
  return { ...real, createObjectiveCollector: options => { world.collector = options; return real.createObjectiveCollector(options); } };
});

const OWNER = { Origin: 'http://localhost:43000', 'Sec-Fetch-Site': 'same-origin' };
const CANDIDATE = 'c'.repeat(64);
const MINUTE = 60_000;
const START = Date.parse('2026-12-24T09:00:00.000Z');
const NEW_KINDS = "('objective', 'measurement', 'acceptance')";

describe('adaptive-accounting in the real backend', () => {
  let deck;
  let clock;
  let runs;
  beforeEach(() => {
    deck = backendWorld(world);
    clock = START;
    runs = createRunStore(deck.db, { now: () => new Date(clock).toISOString(), interruptOnStart: false });
    // The triggers that keep the clock of each run.
    createRunClock(deck.db);
  });
  afterEach(async () => { await deck.close(); });

  const step = { attempt: 0, iteration: 0, roundsCompleted: 0, detail: null, sessionId: null, priorSessionIds: [], startedAt: null, finishedAt: null, elapsedMs: 0 };
  function seed({ objective } = {}) {
    const workflowId = randomUUID();
    return runs.create({
      requestId: 'req-' + randomUUID().slice(0, 8), workflowId, project: 'demo', host: 'local', input: 'Show the total',
      status: 'pending', stopReason: null, currentStepIndex: 0, error: null,
      definition: {
        workflowId, workflowName: 'Build', workflowRevision: 1, agentsDecide: false, progressFile: null, notesDir: null, inputMode: 'descriptive', team: null,
        steps: [{ kind: 'node', name: 'Develop', role: 'Developer', prompt: 'Build', repeat: { mode: 'once' }, readOnly: false, approval: false, askOwner: false,
          agent: { id: randomUUID(), name: 'Builder', launchCommand: 'command claude --model opus', resetCommand: '/clear' } }],
      },
      steps: [{ ...step, status: 'pending' }],
      homePath: '/srv/app', worktreePath: '/srv/worktrees/app', worktreeBranch: 'feature/total', baseCommit: '1'.repeat(40), worktreeState: 'external',
      worktreeDetail: null, inputRequest: null, taskId: null, attachments: [], finishedAt: null,
      qualitySnapshot: { digest: 'a'.repeat(64), body: { version: 1, dependencies: [], decisions: [], requirements: ['R1', 'R2']
        .map(id => ({ id, excerpt: 'Shows the total', applicability: 'required', critical: false })) } },
      ...(objective && { objective: { version: 'objective-v1', continuesRunId: null } }),
    });
  }
  // A minute after its intake: the store never gives two versions of a run the same time.
  const start = run => {
    clock += MINUTE;
    return runs.update(run.id, { status: 'running', steps: [{ ...step, status: 'running', attempt: 1 }] });
  };
  /** Works on it for so many minutes, then finishes it with a verified change. Returns the id of the verdict. */
  function finish(run, minutes) {
    start(run);
    clock += minutes * MINUTE;
    const { event } = runs.quality.appendEvent({
      runId: run.id, snapshotId: runs.quality.latestSnapshot(run.id).id, kind: 'closure', actor: 'server', dedupeKey: 'closure:' + run.id,
      body: { version: 1, stepIndex: 0, attempt: 1, stage: 'completion', status: 'verified', candidateDigest: CANDIDATE, route: null, reasons: [], deferrals: [] },
    });
    runs.update(run.id, { status: 'complete', finishedAt: new Date(clock).toISOString(), steps: [{ ...step, status: 'complete', attempt: 1 }] });
    return event.id;
  }
  const get = url => deck.send('get', url, undefined, OWNER);
  const adaptive = run => get(`/api/pipelines/runs/${run.id}/adaptive`);
  const receipts = run => runs.quality.objectives.read(run.id).records.filter(one => one.kind === 'measurement').map(one => [one.body.phase, one.body.startedAt, one.body.endedAt]);
  const at = minutes => new Date(START + minutes * MINUTE).toISOString();

  it('collects a finished objective, takes the acceptance of its owner and serves the same after a restart', async () => {
    const run = seed({ objective: true });
    const verificationId = finish(run, 6);
    await deck.boot();
    await deck.advance(200);

    const first = await adaptive(run);
    expect(first.status).toBe(200);
    expect(first.body).toMatchObject({
      objectiveId: run.id, runId: run.id, runIds: [run.id], project: 'demo', purpose: 'work', state: 'complete', required: 2,
      agentMs: 6 * MINUTE, activeMs: 6 * MINUTE, timingCoverage: { observed: 1, eligible: 1 },
      totalTokens: null, tokenCoverage: { observed: 0, eligible: 1 },
      outcome: { verification: { id: verificationId, status: 'verified' }, owner: { decision: 'unknown' }, reopenings: [] },
    });
    expect((await get(`/api/pipelines/runs/${run.id}`)).body.objectiveId).toBe(run.id);

    const url = `/api/pipelines/runs/${run.id}/adaptive/acceptance`;
    const body = { operationId: randomUUID(), verificationId, revision: first.body.revision, decision: 'accepted' };
    expect((await deck.send('post', url, body, { Origin: 'https://example.test' })).status).toBe(403);
    const malformed = await deck.send('post', url, '{"operationId":', { ...OWNER, 'Content-Type': 'application/json' });
    expect([malformed.status, malformed.type]).toEqual([400, 'application/problem+json']);
    expect((await deck.send('post', url, body, OWNER)).status).toBe(201);
    const accepted = (await adaptive(run)).body;
    expect(accepted.outcome.owner.decision).toBe('accepted');

    await deck.end();
    await deck.boot();
    await deck.advance(10_000);
    const { asOf: _then, ...before } = accepted;
    const { asOf: _now, ...after } = (await adaptive(run)).body;
    expect(after).toEqual(before);
    expect(receipts(run)).toEqual([['opened', at(1), null], ['closed', at(1), at(7)]]);
    expect((await deck.send('post', url, body, OWNER)).status).toBe(200);
    expect(deck.output.flat().filter(text => String(text).includes('objective collector'))).toEqual([]);
  });

  it('starts collecting once the runs are reconciled, goes on while it is up and stops with the backend', async () => {
    const interrupted = seed({ objective: true });
    start(interrupted);
    await deck.boot();
    await deck.advance(200);
    // The clock's end is the reconciliation: an interval that was read before it would still be open.
    expect(runs.get(interrupted.id).status).toBe('interrupted');
    expect(receipts(interrupted).map(([phase]) => phase)).toEqual(['opened', 'closed']);

    const later = seed({ objective: true });
    finish(later, 1);
    expect(receipts(later)).toEqual([]);
    await deck.advance(6000);
    expect(receipts(later)).toHaveLength(2);

    deck.signal();
    const late = seed({ objective: true });
    finish(late, 1);
    await deck.advance(12_000);
    expect(receipts(late)).toEqual([]);
  });

  it('asks the real member program, and tells which agents run members', async () => {
    const run = seed();
    await deck.boot();
    const { memberActivity, isContainerAgent } = world.collector;
    const query = { workflowRunId: run.id, afterSeq: 3, size: 5 };
    // A missing workflow has no host. It must not trigger a local journal lookup.
    await expect(memberActivity({ ...query, workflowRunId: randomUUID() })).rejects.toMatchObject({ status: 404 });
    await expect(memberActivity(query)).resolves.toEqual({ asOf: expect.any(String), afterSeq: 3, throughSeq: 3, hasMore: false, data: [] });
    expect(isContainerAgent('command claude --model opus')).toBe(false);
    expect(() => isContainerAgent(' ')).toThrow(/launchCommand/);
  });

  it('leaves an ordinary run as it was: no objective, no records and the same answers', async () => {
    const run = seed();
    finish(run, 6);
    const stored = () => deck.db.prepare(`SELECT count(*) FROM quality_events WHERE kind IN ${NEW_KINDS}`).pluck().get();
    await deck.boot();
    await deck.advance(6000);
    const missing = await adaptive(run);
    expect(missing.status).toBe(404);
    expect(missing.headers['content-type']).toMatch(/^application\/problem\+json/);
    expect(missing.body.traceId).toBe(missing.headers['x-trace-id']);
    const view = await get(`/api/pipelines/runs/${run.id}`);
    expect(view.status).toBe(200);
    expect(view.body).toMatchObject({ id: run.id, status: 'complete' });
    expect(view.body).not.toHaveProperty('objectiveId');
    expect(stored()).toBe(0);
  });

  it('serves the cohort, and leaves the other pipelines paths to their own router', async () => {
    const run = seed({ objective: true });
    finish(run, 6);
    await deck.boot();
    await deck.advance(200);
    const cohort = await get('/api/pipelines/improvements/objectives?project=demo&from=2026-12-24T00:00:00.000Z&to=2026-12-25T00:00:00.000Z');
    expect(cohort.status).toBe(200);
    expect(cohort.body).toMatchObject({ summary: { eligible: 1, agentMs: 6 * MINUTE }, data: [{ objectiveId: run.id }], page: { totalElements: 1 } });

    for (const url of ['/api/pipelines/workflows', '/api/pipelines/runs', '/api/pipelines/resume-causes', `/api/pipelines/runs/${run.id}/quality`]) {
      expect([url, (await get(url)).status]).toEqual([url, 200]);
    }
    expect((await get('/api/pipelines/no-such-path')).status).toBe(404);
    expect((await get(`/api/pipelines/runs/${randomUUID()}/adaptive`)).status).toBe(404);
  });
});
