import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  DAY, MINUTE, PROJECT, at, close, finishRun, linkFinding, restart, runStep, scriptTurns, startRun, startStage, waitForOwner,
} from './helpers/objective-journey.js';

const minutes = n => n * MINUTE;
let stage;
beforeEach(async () => { stage = await startStage(); });
afterEach(async () => { await close(stage); });

async function get(route, query) {
  const url = new URL(stage.url + route);
  for (const [key, value] of Object.entries(query ?? {})) url.searchParams.set(key, value);
  const response = await fetch(url);
  const body = await response.json();
  expect(response.status, JSON.stringify(body)).toBe(200);
  return body;
}
const view = runId => get(`/api/pipelines/runs/${runId}/adaptive`);
const records = async (runId, kind) => (await get(`/api/pipelines/runs/${runId}/adaptive/records`, { kind, size: 100 })).data;
const cohort = (query = {}) => get('/api/pipelines/improvements/objectives',
  { project: PROJECT, from: at(-1440), to: at(2880), windowDays: 30, ...query });
// Each answer and each cohort row says when it was read; nothing else may change.
const withoutClock = ({ asOf, data, ...rest }) => ({ ...rest, ...(data && { data: data.map(withoutClock) }) });

async function accept(runId) {
  const seen = await view(runId);
  const response = await fetch(`${stage.url}/api/pipelines/runs/${runId}/adaptive/acceptance`, {
    method: 'POST', headers: { 'content-type': 'application/json', origin: stage.url, 'sec-fetch-site': 'same-origin' },
    body: JSON.stringify({ operationId: randomUUID(), verificationId: seen.outcome.verification.id, revision: seen.revision, decision: 'accepted' }),
  });
  expect(response.status, await response.clone().text()).toBe(201);
}

/** Members 0–6 and 0–4 together, then verification 6–8. */
async function accepted({ day = DAY, purpose = 'work', minute = 0, turns, status = 'verified' } = {}) {
  const runId = startRun(stage, { day, purpose, minute });
  runStep(stage, runId, 0, minute, day);
  scriptTurns(stage, runId, turns ?? [{ member: 'm1', from: minute, to: minute + 6, day }, { member: 'm2', from: minute, to: minute + 4, day }]);
  runStep(stage, runId, 1, minute + 6, day);
  finishRun(stage, runId, minute + 8, { day, status });
  await stage.collector.sync(runId);
  return runId;
}

/** Three minutes of one member, a long wait for the owner, then failure. */
async function failed({ day = DAY } = {}) {
  const runId = startRun(stage, { day });
  runStep(stage, runId, 0, 1, day);
  scriptTurns(stage, runId, [{ member: 'm1', from: 1, to: 4, day }]);
  waitForOwner(stage, runId, 4, day);
  finishRun(stage, runId, 24, { day, status: null });
  await stage.collector.sync(runId);
  return runId;
}

describe('adaptive-accounting A01: one accepted and one failed request', () => {
  async function checkWorkedCase(first, second) {
    const one = await view(first);
    expect(one).toMatchObject({ agentMs: minutes(12), activeMs: minutes(8), wallMs: minutes(8),
      roles: { implementation: minutes(10), verification: minutes(2) }, outcome: { verification: { status: 'verified' }, owner: { decision: 'accepted' } } });
    expect(one.timingCoverage.observed).toBe(one.timingCoverage.eligible);
    expect(await view(second)).toMatchObject({ agentMs: minutes(3), ownerWaitMs: minutes(20) });
    const built = (await records(first, 'measurement')).filter(r => r.phase === 'closed' && r.source === 'member');
    const span = Math.max(...built.map(r => Date.parse(r.endedAt))) - Math.min(...built.map(r => Date.parse(r.startedAt)));
    expect(span).toBe(minutes(6));
    const { summary, data } = await cohort();
    expect(data.map(o => o.objectiveId).sort()).toEqual([first, second].sort());
    expect(summary).toMatchObject({ eligible: 2, verified: 1, ownerAccepted: 1, agentMs: minutes(15),
      ratio: { status: 'complete', agentMsPerAccepted: minutes(15), numeratorMs: minutes(15), denominator: 1, eligible: 2 } });
    expect(stage.warnings.filter(w => !w.includes('went away'))).toEqual([]);
  }

  it('is 15 agent-minutes per accepted objective, 1 of 2, over a replay, a crash between pages and a restart', async () => {
    stage.failAfter = 2;
    const first = await accepted();
    expect(stage.warnings.join()).toContain('went away');
    await stage.collector.sync(first);
    await accept(first);
    const second = await failed();
    await checkWorkedCase(first, second);

    const before = [await view(first), await view(second), await cohort()].map(withoutClock);
    const receipts = await records(first, 'measurement');
    const journal = stage.runStore.quality.objectives;
    for (const { body } of journal.read(first).records.filter(r => r.kind === 'measurement')) {
      expect(journal.appendReceipt(first, body).replayed).toBe(true);
    }
    await stage.collector.sync(first);
    await restart(stage);
    await stage.collector.tick();
    expect(await records(first, 'measurement')).toEqual(receipts);
    expect([await view(first), await view(second), await cohort()].map(withoutClock)).toEqual(before);
    await checkWorkedCase(first, second);
  });
});

describe('adaptive-accounting A02: undefined, incomplete and corrected results', () => {
  it('has no ratio while nothing was accepted, and counts only skipped checks as no success', async () => {
    await failed();
    expect((await cohort()).summary.ratio).toMatchObject({ status: 'undefined', agentMsPerAccepted: null, denominator: 0 });
    await accepted({ status: 'deferred' });
    const { summary } = await cohort();
    expect(summary).toMatchObject({ eligible: 2, verified: 0 });
    expect(summary.ratio).toMatchObject({ agentMsPerAccepted: null, denominator: 0 });
  });

  it('shows partial counters as missing coverage and keeps what was observed', async () => {
    const runId = await accepted({ turns: [{ member: 'm1', from: 0, to: 6, input: null, output: 20 }, { member: 'm2', from: 0, to: 4 }] });
    const one = await view(runId);
    expect(one.totalTokens).toBe(140);
    expect(one.tokenCoverage.observed).toBeLessThan(one.tokenCoverage.eligible);
    expect(one.gaps).toEqual(expect.arrayContaining([expect.objectContaining({ field: 'usage.input' })]));
    expect(one.agentMs).toBe(minutes(12));
  });

  it('gives no ratio for an interval that never ended', async () => {
    const runId = await accepted({ turns: [{ member: 'm1', from: 0, to: 6 }, { member: 'm2', from: 0, to: null }] });
    const one = await view(runId);
    expect(one.complete).toBe(false);
    expect(one.timingCoverage.observed).toBeLessThan(one.timingCoverage.eligible);
    expect((await cohort()).summary.ratio).toMatchObject({ status: 'incomplete', agentMsPerAccepted: null });
  });

  it('puts a request registered at midnight in the day that starts there', async () => {
    const next = at(1440);
    const runId = await accepted({ day: next });
    expect((await cohort({ from: DAY, to: next })).summary.eligible).toBe(0);
    expect((await cohort({ from: next, to: at(2880) })).data.map(o => o.objectiveId)).toEqual([runId]);
  });

  it('takes back a success on a delayed reopening and gives it again on its retraction', async () => {
    const runId = await accepted();
    const origin = await view(runId);
    const later = '2026-03-20T00:00:00.000Z';
    const fix = startRun(stage, { day: later, input: `Correct the total of run ${runId}` });
    runStep(stage, fix, 0, 0, later);
    scriptTurns(stage, fix, [{ member: 'm1', from: 0, to: 2, day: later }]);
    finishRun(stage, fix, 2, { day: later });
    await stage.collector.sync(fix);
    linkFinding(stage, runId, fix, 'propose', 0, 3, later);
    linkFinding(stage, runId, fix, 'confirm', 1, 4, later);

    expect((await view(runId)).outcome.reopenings).toEqual([expect.objectContaining({ sourceRun: fix, severity: 'high' })]);
    const reopened = (await cohort({ to: at(1440) })).summary;
    expect(reopened).toMatchObject({ eligible: 1, reopened: 1, agentMs: origin.agentMs + minutes(2) });
    expect(reopened.ratio.denominator).toBe(0);

    linkFinding(stage, runId, fix, 'retract', 2, 5, later);
    expect((await view(runId)).outcome.reopenings).toEqual([]);
    expect((await cohort({ to: at(1440) })).summary).toMatchObject({ reopened: 0, agentMs: origin.agentMs, ratio: { denominator: 1 } });
  });

  it('counts a corrected receipt instead of the one it replaces and keeps both', async () => {
    const runId = await accepted();
    const journal = stage.runStore.quality.objectives;
    const wrong = journal.read(runId).records.find(r => r.kind === 'measurement' && r.body.memberId === 'm2' && r.body.phase === 'closed').body;
    journal.appendReceipt(runId, { ...wrong, sourceId: wrong.sourceId + ':corrected', supersedes: wrong.sourceId, endedAt: at(5), role: 'diagnosis' });
    expect(await view(runId)).toMatchObject({ agentMs: minutes(13), roles: { implementation: minutes(6), diagnosis: minutes(5) } });
    const kept = await records(runId, 'measurement');
    expect(kept.map(r => r.sourceId)).toEqual(expect.arrayContaining([wrong.sourceId, wrong.sourceId + ':corrected']));
  });

  it('never counts an evaluation run as work', async () => {
    const work = await accepted();
    const evaluation = await accepted({ purpose: 'eval' });
    const { summary, data } = await cohort();
    expect(data.map(o => o.objectiveId)).toEqual([work]);
    expect(summary).toMatchObject({ eligible: 1, agentMs: minutes(12) });
    expect((await cohort({ purpose: 'eval' })).data.map(o => o.objectiveId)).toEqual([evaluation]);
  });
});
