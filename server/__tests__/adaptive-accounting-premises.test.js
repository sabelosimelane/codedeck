import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { DAY, at, close, finishRun, runStep, scriptTurns, startRun, startStage } from './helpers/objective-journey.js';

/** The promises of accounting: each with the case it allows and the one it forbids. */
let stage;
beforeEach(async () => { stage = await startStage(); });
afterEach(async () => { await close(stage); });

const journal = () => stage.runStore.quality.objectives;
const stored = () => stage.db.prepare('SELECT * FROM quality_events ORDER BY rowid').all();

async function delivered({ purpose = 'work', status = 'verified' } = {}) {
  const runId = startRun(stage, { purpose });
  runStep(stage, runId, 0, 0, DAY);
  scriptTurns(stage, runId, [{ member: 'm1', from: 0, to: 6 }]);
  runStep(stage, runId, 1, 6, DAY);
  finishRun(stage, runId, 8, { status });
  await stage.collector.sync(runId);
  return runId;
}

const view = runId => fetch(`${stage.url}/api/pipelines/runs/${runId}/adaptive`);
const cohort = async purpose => (await fetch(`${stage.url}/api/pipelines/improvements/objectives?purpose=${purpose}&from=${at(-1440)}&to=${at(1440)}`)).json();
async function accept(runId) {
  const seen = await (await view(runId)).json();
  return fetch(`${stage.url}/api/pipelines/runs/${runId}/adaptive/acceptance`, {
    method: 'POST', headers: { 'content-type': 'application/json', origin: stage.url, 'sec-fetch-site': 'same-origin' },
    body: JSON.stringify({ operationId: randomUUID(), verificationId: seen.outcome.verification.id, revision: seen.revision, decision: 'accepted' }),
  });
}

describe('adaptive-accounting premises', () => {
  it('opens the objective of a run once and refuses to open it as another', () => {
    const runId = startRun(stage);
    const before = stored();
    expect(journal().open(runId, { version: 'objective-v1', continuesRunId: null }).body.objectiveId).toBe(runId);
    expect(() => journal().open(runId, { version: 'objective-v1', continuesRunId: randomUUID() })).toThrow('already has an objective');
    expect(stored()).toEqual(before);
  });

  it('charges one receipt once and refuses other facts under its identity', async () => {
    const runId = await delivered();
    const before = await (await view(runId)).json();
    const closed = journal().read(runId).records.find(r => r.kind === 'measurement' && r.body.source === 'member' && r.body.phase === 'closed').body;
    expect(journal().appendReceipt(runId, closed).replayed).toBe(true);
    expect(() => journal().appendReceipt(runId, { ...closed, endedAt: at(7) })).toThrow('other facts');
    await stage.collector.sync(runId);
    const after = await (await view(runId)).json();
    expect(after.agentMs).toBe(before.agentMs);
    expect(after.totalTokens).toBe(before.totalTokens);
  });

  it('records an acceptance without changing the run or its verdict, and none for an unverified result', async () => {
    const runId = await delivered();
    const run = stage.runStore.get(runId);
    const verdicts = () => stored().filter(event => event.kind === 'closure');
    const before = verdicts();
    expect((await accept(runId)).status).toBe(201);
    expect(stage.runStore.get(runId)).toEqual(run);
    expect(verdicts()).toEqual(before);
    const unverified = await delivered({ status: 'deferred' });
    expect((await accept(unverified)).status).toBe(409);
  });

  it('records nothing for a run that did not ask for accounting', async () => {
    const measured = startRun(stage);
    const { id, createdAt, updatedAt, ...fields } = stage.runStore.get(measured);
    const plain = stage.runStore.create({ ...fields, requestId: 'req-plain' }).id;
    runStep(stage, plain, 0, 1, DAY);
    finishRun(stage, plain, 2, { status: null });
    await stage.collector.sync(plain);
    expect(stage.db.prepare("SELECT COUNT(*) FROM quality_events WHERE run_id = ?").pluck().get(plain)).toBe(0);
    expect((await view(plain)).status).toBe(404);
  });

  it('counts an evaluation run as no product success', async () => {
    const work = await delivered();
    const evaluation = await delivered({ purpose: 'eval' });
    expect((await cohort('work')).data.map(o => o.objectiveId)).toEqual([work]);
    expect((await cohort('work')).summary).toMatchObject({ eligible: 1, verified: 1 });
    expect((await cohort('eval')).data.map(o => o.objectiveId)).toEqual([evaluation]);
  });
});
