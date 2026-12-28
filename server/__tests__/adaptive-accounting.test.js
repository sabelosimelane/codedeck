import { describe, expect, it } from 'vitest';
import { accountCohort, accountObjective } from '../pipelines/objective-accounting.js';

const minute = 60_000;
const at = (minutes) => new Date(Date.UTC(2026, 11, 27) + minutes * minute).toISOString();
const objectiveOptions = { asOf: at(2_000), windowDays: 1 };
const cohortOptions = { ...objectiveOptions, from: at(0), to: at(60), project: 'test', purpose: 'work' };
const counters = { basis: 'delta', shared: false, input: 10, output: 5, cacheRead: 3, reasoning: 2 };
const sessionKey = 'a'.repeat(64);

function receipt(sourceId, start, end, extra = {}) {
  const source = extra.source ?? 'member';
  const usage = Object.hasOwn(extra, 'usage') ? extra.usage : counters;
  const cost = Object.hasOwn(extra, 'cost') ? extra.cost : { currency: 'USD', amount: 0 };
  return {
    version: 1, objectiveId: 'first', sourceId, sourceSeq: 1, source,
    phase: end === null ? 'opened' : 'closed', container: false,
    role: 'implementation', stepIndex: 0, attempt: 1,
    boardId: source === 'member' ? 'board' : null,
    round: source === 'member' ? 1 : null,
    memberId: source === 'member' ? sourceId : null,
    turn: source === 'member' ? 1 : null,
    sessionKey: null, startedAt: at(start), endedAt: end === null ? null : at(end),
    outcome: end === null ? null : 'finished', usage: usage === null ? null : { ...usage }, cost,
    missing: [
      ...(end === null ? [{ field: 'endedAt', reason: 'open' }] : []),
      ...(usage === null ? [{ field: 'usage', reason: 'unavailable' }] : []),
      ...(cost === null ? [{ field: 'cost', reason: 'unavailable' }] : []),
    ],
    supersedes: null,
    ...extra,
  };
}

function objective(extra = {}) {
  return {
    objectiveId: 'first', project: 'test', purpose: 'work', workflowId: 'workflow',
    registeredAt: at(0), state: 'complete', finishedAt: at(8),
    criteria: [{ id: 'original', outcome: 'met' }],
    verification: { id: 'v1', status: 'verified', at: at(8), candidateDigest: 'b'.repeat(64) },
    owner: { decision: 'unknown', at: null, reason: null },
    reopenings: [], ownerWait: [], runIds: ['run1'], receipts: [receipt('one', 0, 6)],
    ...extra,
  };
}

const unresolved = { id: null, status: 'none', at: null, candidateDigest: null };
const accepted = { decision: 'accepted', at: at(8), reason: null };
const withdrawn = { decision: 'withdrawn', at: at(9), reason: 'regression' };
const assess = (facts) => accountObjective(facts, objectiveOptions);
const cohort = (...facts) => accountCohort(facts, cohortOptions);

describe('adaptive-accounting', () => {
  it('fixes intake cohort membership across run lineage and keeps evaluation separate', () => {
    const work = objective({ runIds: ['run1', 'retry', 'repair'], receipts: [receipt('one', 0, 6, { runId: 'run1' })] });
    const evaluation = objective({ objectiveId: 'evaluation', purpose: 'eval', runIds: [], receipts: [] });
    const otherProject = objective({ objectiveId: 'other', project: 'other', runIds: [], receipts: [] });
    expect(cohort(otherProject, evaluation, work)).toEqual(cohort(work, evaluation, otherProject));
    expect(cohort(work, evaluation, otherProject)).toMatchObject({
      data: [{ objectiveId: 'first', runIds: ['run1', 'retry', 'repair'] }],
      summary: { eligible: 1, ownerUnknown: 1, ratio: { denominator: 1 } },
    });
    expect(accountCohort([work, evaluation], { ...cohortOptions, purpose: 'eval' }).summary.eligible).toBe(1);
  });

  it('reports distinct verified, accepted, withdrawn, unknown, reopened and original item outcomes', () => {
    const result = objective({
      owner: accepted,
      criteria: [{ id: 'met', outcome: 'met' }, { id: 'miss', outcome: 'missed' }, { id: 'open', outcome: 'unverified' }],
      reopenings: [{ id: 'link', sourceRun: 'repair', at: at(10), severity: 'high' }],
    });
    const withdrawal = objective({ objectiveId: 'withdrawal', runIds: [], receipts: [], owner: withdrawn });
    const unknown = objective({ objectiveId: 'unknown', runIds: [], receipts: [] });
    expect(cohort(result, withdrawal, unknown).summary).toMatchObject({
      eligible: 3, verified: 3, ownerAccepted: 1, ownerWithdrawn: 1, ownerUnknown: 1, reopened: 1,
      items: { met: 3, missed: 1, unverified: 1 }, ratio: { denominator: 1 },
    });
    expect(assess(result).outcome).toEqual({ verification: result.verification, owner: accepted, reopenings: result.reopenings });
    expect(cohort(objective({ criteria: result.criteria })).summary.ratio.denominator).toBe(0);
    expect(cohort(objective({ owner: withdrawn })).summary.ratio.denominator).toBe(0);
  });

  it('counts overlapping intervals once per member, sums parallel members and excludes owner wait from agent time', () => {
    const receipts = [
      receipt('one', 0, 4, { memberId: 'same' }),
      receipt('two', 2, 6, { memberId: 'same', role: 'diagnosis' }),
      receipt('parallel', 0, 4),
      receipt('verify', 7, 8, { role: 'verification' }),
    ];
    expect(assess(objective({ receipts, ownerWait: [{ startedAt: at(6), endedAt: at(7) }] }))).toMatchObject({
      agentMs: 11 * minute, activeMs: 7 * minute, wallMs: 8 * minute, ownerWaitMs: minute,
      roles: { implementation: 8 * minute, diagnosis: 2 * minute, verification: minute, coordination: 0, setup: 0 },
      timingCoverage: { observed: 4, eligible: 4 },
    });
  });

  it('retains failed attempts, failed objectives and every role in the 15 agent-minute worked case', () => {
    const work = objective({ owner: accepted, receipts: [
      receipt('first-attempt', 0, 6, { outcome: 'failed' }), receipt('parallel', 0, 4, { role: 'setup' }),
      receipt('verify', 6, 8, { role: 'verification', attempt: 2 }),
    ] });
    const failure = objective({ objectiveId: 'failure', state: 'failed', finishedAt: at(3),
      verification: unresolved, runIds: ['failed-run'],
      receipts: [receipt('failed', 0, 3, { objectiveId: 'failure', role: 'diagnosis', outcome: 'failed' })],
    });
    expect(assess(work)).toMatchObject({ agentMs: 12 * minute, activeMs: 8 * minute, wallMs: 8 * minute });
    expect(cohort(work, failure).summary).toMatchObject({
      eligible: 2, verified: 1, ownerAccepted: 1, unsuccessful: 1,
      ratio: { status: 'complete', agentMsPerAccepted: 15 * minute, numeratorMs: 15 * minute, denominator: 1, mature: 2, eligible: 2 },
    });
  });

  it('deduplicates receipt replays, pairs an opened and closed receipt and removes superseded evidence', () => {
    const open = receipt('turn', 0, null);
    const close = receipt('turn', 0, 3, { sourceSeq: 2, role: 'verification' });
    const correction = receipt('corrected', 0, 4, { sourceSeq: 3, supersedes: 'turn' });
    const base = assess(objective({ receipts: [open, close, { ...close }] }));
    expect(base).toMatchObject({
      agentMs: 3 * minute, totalTokens: 15, timingCoverage: { observed: 1, eligible: 1 },
      roles: { implementation: 0, verification: 3 * minute }, gaps: [],
    });
    expect(assess(objective({ receipts: [correction, open, close] }))).toMatchObject({
      agentMs: 4 * minute, totalTokens: 15, timingCoverage: { observed: 1, eligible: 1 }, gaps: [],
    });
    expect(() => assess(objective({ receipts: [close, { ...close, endedAt: at(4) }] }))).toThrow(/turn.*replay/i);
  });

  it('reports missing timing fields as incomplete before immature and preserves measured effort', () => {
    const work = objective({ state: 'open', finishedAt: null, verification: unresolved, receipts: [
      receipt('known', 0, 3), receipt('still-open', 3, null),
    ] });
    expect(assess(work)).toMatchObject({
      timingCoverage: { observed: 1, eligible: 2 }, complete: false,
      gaps: expect.arrayContaining([expect.objectContaining({ sourceId: 'still-open', field: 'endedAt' })]),
    });
    expect(cohort(work).summary.ratio).toMatchObject({
      status: 'incomplete', agentMsPerAccepted: null, numeratorMs: 3 * minute, denominator: 0, mature: 0,
    });
  });

  it('skips container time and usage while requiring member timing for the same run and attempt', () => {
    const container = receipt('host', 0, 6, { source: 'host', container: true, runId: 'run1' });
    const otherRun = receipt('member', 1, 4, { runId: 'run2' });
    expect(assess(objective({ runIds: ['run1', 'run2'], receipts: [container, otherRun] }))).toMatchObject({
      agentMs: 3 * minute, totalTokens: 15, timingCoverage: { observed: 1, eligible: 2 }, complete: false,
    });
    const member = { ...otherRun, runId: 'run1' };
    expect(assess(objective({ receipts: [container, member] }))).toMatchObject({
      agentMs: 3 * minute, totalTokens: 15, timingCoverage: { observed: 1, eligible: 1 }, complete: true,
    });
  });

  it('requires run provenance for linked-run receipts and keeps same-source identities scoped to their run', () => {
    const runIds = ['run1', 'run2'];
    const first = receipt('same', 0, 2, { source: 'host', runId: 'run1' });
    const second = receipt('same', 2, 4, { source: 'host', runId: 'run2' });
    expect(assess(objective({ runIds, receipts: [first, second] }))).toMatchObject({
      agentMs: 4 * minute, timingCoverage: { observed: 2, eligible: 2 }, totalTokens: 30,
    });
    expect(() => assess(objective({ runIds, receipts: [receipt('ambiguous', 0, 2)] }))).toThrow(/ambiguous.*runId/);
    expect(() => assess(objective({ runIds, receipts: [{ ...second, runId: 'unlinked' }] }))).toThrow(/same.*runId/);
  });

  it('keeps a terminal receipt with null timing incomplete until a correction supplies it', () => {
    const partial = receipt('missing-end', 0, null, { phase: 'closed' });
    const correction = receipt('amended', 0, 2, { supersedes: 'missing-end', sourceSeq: 2 });
    expect(cohort(objective({ receipts: [partial] })).summary.ratio).toMatchObject({
      status: 'incomplete', numeratorMs: 0, agentMsPerAccepted: null,
    });
    expect(cohort(objective({ receipts: [correction, partial] })).summary.ratio).toMatchObject({
      status: 'complete', numeratorMs: 2 * minute, agentMsPerAccepted: 2 * minute,
    });
  });

  it('treats a reported null start as missing timing while retaining terminal usage and other effort', () => {
    const partial = receipt('missing-start', 0, 2, {
      startedAt: null, missing: [{ field: 'startedAt', reason: 'start was lost' }],
    });
    const work = objective({ receipts: [partial, receipt('known', 0, 1)] });
    expect(assess(work)).toMatchObject({
      agentMs: minute, totalTokens: 30, timingCoverage: { observed: 1, eligible: 2 }, complete: false,
      gaps: expect.arrayContaining([{ sourceId: 'missing-start', field: 'startedAt', reason: 'start was lost' }]),
    });
    expect(cohort(work).summary.ratio.status).toBe('incomplete');
  });

  it('counts cache and reasoning only inside input and output and keeps partial counters visibly incomplete', () => {
    const partial = receipt('partial', 0, 2, {
      usage: { ...counters, output: null, reasoning: null },
      missing: [{ field: 'usage.output', reason: 'unavailable' }, { field: 'usage.reasoning', reason: 'unavailable' }],
    });
    expect(assess(objective({ receipts: [receipt('full', 0, 2), partial] }))).toMatchObject({
      totalTokens: 25, tokenCoverage: { observed: 1, eligible: 2 },
      gaps: expect.arrayContaining([expect.objectContaining({ sourceId: 'partial', field: 'usage.output' })]),
    });
    expect(assess(objective({ receipts: [receipt('missing', 0, 2, { usage: null })] })).totalTokens).toBeNull();
  });

  it('differences ordered cumulative session counters against the baseline and reports decreases', () => {
    const reading = (input, output) => ({ ...counters, input, output, basis: 'cumulative' });
    const baseline = receipt('one', 0, null, { sessionKey, usage: reading(100, 20) });
    const first = receipt('one', 0, 2, { sessionKey, sourceSeq: 2, usage: reading(110, 25) });
    const duplicate = receipt('two', 2, 3, { sessionKey, turn: 2, sourceSeq: 3, usage: reading(110, 25) });
    const second = receipt('three', 3, 4, { sessionKey, turn: 3, sourceSeq: 4, usage: reading(114, 27) });
    const decrease = receipt('four', 4, 5, { sessionKey, turn: 4, sourceSeq: 5, usage: reading(10, 27) });
    const result = assess(objective({ receipts: [decrease, second, duplicate, first, baseline] }));
    expect(result).toMatchObject({
      totalTokens: 21, tokenCoverage: { observed: 3, eligible: 4 },
      gaps: expect.arrayContaining([expect.objectContaining({ sourceId: 'four', field: 'usage.input' })]),
    });
    expect(assess(objective({ receipts: [first] }))).toMatchObject({
      totalTokens: null, tokenCoverage: { observed: 0, eligible: 1 },
    });
  });

  it('charges shared session usage once per turn while retaining all measured member time', () => {
    const shared = { ...counters, shared: true };
    const receipts = [
      receipt('a', 0, 3, { sessionKey, usage: shared }),
      receipt('b', 0, 3, { sessionKey, usage: shared, role: 'coordination' }),
      receipt('c', 3, 5, { sessionKey, usage: shared, turn: 2, role: 'verification' }),
    ];
    expect(assess(objective({ receipts }))).toMatchObject({
      agentMs: 8 * minute, totalTokens: 30, tokenCoverage: { observed: 2, eligible: 2 },
    });
  });

  it('keeps null costs unobserved and keeps known zero costs separate by currency', () => {
    const unknown = receipt('unknown-cost', 0, 2, { cost: null });
    expect(assess(objective({ receipts: [unknown] }))).toMatchObject({
      costs: [], costCoverage: { observed: 0, eligible: 1 },
      gaps: expect.arrayContaining([expect.objectContaining({ sourceId: 'unknown-cost', field: 'cost' })]),
    });
    const known = receipt('known-cost', 0, 2);
    const eur = receipt('eur', 0, 2, { cost: { amount: 2, currency: 'EUR' } });
    expect(assess(objective({ receipts: [known, eur, unknown] }))).toMatchObject({
      costs: [{ amount: 2, currency: 'EUR' }, { amount: 0, currency: 'USD' }],
      costCoverage: { observed: 2, eligible: 3 },
    });
  });

  it('keeps an undefined zero denominator distinct from an immature observation window', () => {
    expect(cohort().summary.ratio).toEqual({
      status: 'undefined', agentMsPerAccepted: null, numeratorMs: 0, denominator: 0, eligible: 0, mature: 0,
    });
    expect(cohort(objective({ state: 'refused', verification: unresolved })).summary.ratio).toMatchObject({
      status: 'undefined', numeratorMs: 6 * minute, denominator: 0, mature: 1,
    });
    expect(accountCohort([objective()], { ...cohortOptions, asOf: at(8) }).summary.ratio).toMatchObject({
      status: 'immature', agentMsPerAccepted: null, mature: 0,
    });
  });

  it('counts a refused reservation without a run or pinned criteria as a mature unsuccessful intake', () => {
    const refusal = objective({ state: 'refused', verification: unresolved, criteria: [], runIds: [], receipts: [] });
    expect(cohort(refusal).summary).toMatchObject({
      eligible: 1, unsuccessful: 1, items: { met: 0, missed: 0, unverified: 0 },
      ratio: { status: 'undefined', denominator: 0, numeratorMs: 0, mature: 1 },
    });
    expect(() => assess(objective({ criteria: [] }))).toThrow(/criteria/);
  });

  it('uses exact UTC from-inclusive, to-exclusive and follow-up window-end boundaries', () => {
    const before = objective({ objectiveId: 'before', registeredAt: new Date(Date.parse(at(0)) - 1).toISOString(), runIds: [], receipts: [] });
    const after = objective({ objectiveId: 'after', registeredAt: at(60), runIds: [], receipts: [],
      verification: { ...objective().verification, at: at(62) }, finishedAt: at(62),
    });
    const justBeforeEnd = new Date(Date.parse(at(60)) - 1).toISOString();
    const inCohort = objective({ objectiveId: 'inside', registeredAt: justBeforeEnd, runIds: [], receipts: [],
      verification: { ...objective().verification, at: at(61) }, finishedAt: at(61),
    });
    expect(cohort(before, inCohort, objective(), after).data.map(({ objectiveId }) => objectiveId)).toEqual(['first', 'inside']);
    const end = at(8 + 1_440);
    const resultWith = (time) => objective({ reopenings: [{ id: 'link', sourceRun: 'repair', at: time, severity: 'high' }] });
    const options = { ...cohortOptions, asOf: end };
    expect(accountCohort([resultWith(end)], options).summary.ratio).toMatchObject({ status: 'complete', denominator: 1, mature: 1 });
    expect(accountCohort([resultWith(at(8))], options).summary.ratio).toMatchObject({ status: 'undefined', denominator: 0 });
    expect(accountCohort([resultWith(new Date(Date.parse(end) - 1).toISOString())], options).summary.ratio.denominator).toBe(0);
    expect(accountCohort([resultWith(new Date(Date.parse(at(8)) - 1).toISOString())], options).summary.ratio.denominator).toBe(1);
  });

  const guardedFields = [
    [[], objective()],
    [['criteria', 0], objective().criteria[0]],
    [['verification'], objective().verification],
    [['owner'], objective().owner],
    [['reopenings', 0], { id: 'link', sourceRun: 'repair', at: at(10), severity: 'high' }],
    [['ownerWait', 0], { startedAt: at(2), endedAt: null }],
    [['receipts', 0], receipt('guarded', 0, 6)],
    [['receipts', 0, 'usage'], counters],
    [['receipts', 0, 'cost'], { amount: 0, currency: 'USD' }],
    [['receipts', 0, 'missing', 0], { field: 'cost', reason: 'unavailable' }],
  ].flatMap(([path, sample]) => Object.keys(sample).map((field) => ({ path, field, label: [...path, field].join('.') })));

  it.each(guardedFields)('rejects a missing $label with its fact identity', ({ path, field }) => {
    const facts = objective({
      reopenings: [{ id: 'link', sourceRun: 'repair', at: at(10), severity: 'high' }],
      ownerWait: [{ startedAt: at(2), endedAt: null }],
      receipts: [receipt('guarded', 0, 6, { cost: null }), receipt('costed', 0, 6)],
    });
    const cost = path.at(-1) === 'cost';
    const target = (cost ? ['receipts', 1, 'cost'] : path).reduce((value, key) => value[key], facts);
    delete target[field];
    expect(() => assess(facts)).toThrow(new RegExp(`(?:objective|first|guarded|costed).*${field}`, 'i'));
  });

  it.each([
    ['asOf', null], ['windowDays', 1.5], ['from', 'yesterday'], ['to', at(0)], ['project', null], ['purpose', 'trial'],
  ])('rejects invalid cohort option %s', (field, value) => {
    expect(() => accountCohort([], { ...cohortOptions, [field]: value })).toThrow(new RegExp(field));
  });
});
