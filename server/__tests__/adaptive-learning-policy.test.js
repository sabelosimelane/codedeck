import Database from 'better-sqlite3';
import { describe, it, expect, vi } from 'vitest';
import { createAdaptiveLearning, selectTrustedReviewer, validateTrustedPool } from '../pipelines/adaptive-learning.js';

const profile = (agentId, fields = {}) => ({
  agentId, agentRevision: 1, provider: 'claude', model: 'claude-sonnet-4-5', effort: '',
  identity: agentId, available: true, ...fields,
});
const proposer = profile('proposer');
const peer = profile('peer');
const alias = profile('alias', { provider: 'openrouter', model: 'anthropic/claude-sonnet-4.5' });
const diverse = profile('diverse', { provider: 'codex', model: 'gpt-5.4' });
const ref = ({ agentId, agentRevision }) => ({ agentId, agentRevision });
const packet = {
  proposalId: 'p1', proposalRevision: 1, problem: 'High rerun cost', change: 'Share verified receipts',
  baselineFingerprint: 'baseline-one', status: 'current', proposer,
  evidence: [{ id: 'case-1', summary: 'Two matched receipts' }, { id: 'case-2', summary: 'One manual control' }],
};
const assessment = {
  baseline: 'Matched before/after scope', alternatives: 'Same hardware',
  effectiveness: 'One saved test run', qualityRisk: 'Audit the result',
  controls: 'Negative case failed', cost: 'Two minutes', reversibility: 'Existing ledger',
};
const supported = { judgement: 'supported', reason: 'Matched results', evidence: ['case-1'], assessment };

function harness(reviewIndependent = vi.fn(async () => supported), deps = {}) {
  const db = new Database(':memory:');
  db.exec('CREATE TABLE improvement_seen(run TEXT PRIMARY KEY, signature TEXT NOT NULL)');
  const profiles = new Map([proposer, peer, alias, diverse].map(entry => [entry.agentId, entry]));
  const resolveProfile = id => profiles.get(id) ?? null;
  const create = () => createAdaptiveLearning({ db, resolveProfile, reviewIndependent, ...deps });
  const service = create();
  return { db, profiles, resolveProfile, service, create, reviewIndependent };
}

describe('trusted policy selection', () => {
  it('prefers a distinct model over earlier matching-model aliases, preserving order within each class', () => {
    const { resolveProfile } = harness();
    const choose = profiles => selectTrustedReviewer({ revision: 1, agents: profiles.map(ref) }, proposer, resolveProfile);
    expect(choose([proposer, alias, peer, diverse])).toMatchObject({ reviewer: diverse, selection: 'different_model' });
    expect(choose([alias, peer])).toMatchObject({ reviewer: alias, selection: 'same_model' });
    expect(selectTrustedReviewer({ revision: 1, agents: [ref(peer), ref(diverse)] },
      { ...proposer, model: 'sonnet' }, resolveProfile)).toMatchObject({ reviewer: diverse, selection: 'different_model' });
    expect(choose([])).toMatchObject({ reviewer: null, selection: null });
  });

  it('excludes equivalent proposers, replaced revisions, missing and unavailable profiles', () => {
    const { profiles, resolveProfile } = harness();
    profiles.set('alias', { ...alias, identity: proposer.identity });
    profiles.set('diverse', { ...diverse, available: false });
    profiles.set('peer', { ...peer, agentRevision: 2 });
    const pool = { revision: 1, agents: [alias, diverse, peer, profile('missing')].map(ref) };
    expect(selectTrustedReviewer(pool, proposer, resolveProfile)).toMatchObject({ reviewer: null, selection: null });
  });


  it('rejects unexpected settings fields without dropping other validation errors', () => {
    expect(validateTrustedPool({ revision: null, agents: [{ agentId: 'peer', agentRevision: 1, model: 'injected' }], model: 'injected' }))
      .toEqual(expect.arrayContaining([
        { field: 'revision', message: expect.any(String) },
        { field: 'model', message: expect.any(String) },
        { field: 'agents[0].model', message: expect.any(String) },
      ]));
  });

  it('reports every malformed pool field, duplicates and the bounded maximum', () => {
    const issues = validateTrustedPool({ revision: -1, agents: [
      { agentId: null, agentRevision: 0 }, ref(peer), ref(peer),
    ] });
    expect(issues.map(issue => issue.field)).toEqual([
      'revision', 'agents[0].agentId', 'agents[0].agentRevision', 'agents[2].agentId',
    ]);
    expect(validateTrustedPool({ revision: 0, agents: Array.from({ length: 33 }, (_, i) => ref(profile(`p${i}`))) }))
      .toEqual([{ field: 'agents', message: expect.any(String) }]);
  });
});

describe('durable independent review', () => {
  it('saves trusted pool with optimistic revision, rejects unknown or stale entries, and keeps stale pins visible', () => {
    const { service, profiles, create } = harness();
    expect(service.getPool()).toEqual({ revision: 0, agents: [] });
    expect(() => service.savePool({ revision: 0, agents: [ref(profile('missing'))] })).toThrow(/revision|saved/i);
    expect(service.savePool({ revision: 0, agents: [ref(peer)] })).toEqual({ revision: 1, agents: [ref(peer)] });
    expect(() => service.savePool({ revision: 0, agents: [] })).toThrow(/revision/i);
    profiles.set('peer', { ...peer, agentRevision: 2 });
    expect(create().getPool()).toEqual({ revision: 1, agents: [ref(peer)] });
    expect(service.savePool({ revision: 1, agents: [ref(diverse), ref(peer)] }))
      .toEqual({ revision: 2, agents: [ref(diverse), ref(peer)] });
    expect(() => service.savePool({ revision: 2, agents: [{ ...ref(peer), agentRevision: 3 }] })).toThrow(/revision/i);
  });


  it('returns and validates the maximum persisted revision and refuses an overflowing save', () => {
    const { service, db } = harness();
    const revision = Number.MAX_SAFE_INTEGER;
    db.prepare('INSERT INTO improvement_seen VALUES(?,?)').run('adaptive-learning:v1:pool',
      JSON.stringify({ version: 1, revision, agents: [] }));
    expect(service.getPool()).toMatchObject({ revision });
    expect(() => service.savePool({ revision, agents: [] })).toThrow(/exhausted/i);
  });

  it('claims one exact binding asynchronously, hides prior rationale and survives restart', async () => {
    const { service, create, reviewIndependent } = harness();
    service.savePool({ revision: 0, agents: [ref(peer), ref(diverse)] });
    const stored = { ...packet, rationale: 'Withheld proposer conclusion' };
    expect(service.enqueue(stored)).toMatchObject({ status: 'pending', reviewer: null, judgement: null });
    service.enqueue(stored);
    const load = id => id === stored.proposalId ? stored : null;
    await Promise.all([service.tick(load), create().tick(load)]);
    expect(reviewIndependent).toHaveBeenCalledTimes(1);
    expect(reviewIndependent).toHaveBeenCalledWith({
      reviewer: diverse, problem: packet.problem, change: packet.change, evidence: packet.evidence,
      baselineFingerprint: packet.baselineFingerprint, proposalId: packet.proposalId, proposalRevision: packet.proposalRevision,
    });
    expect(create().getCorroboration(stored)).toMatchObject({
      status: 'corroborated', judgement: 'supported', selection: 'different_model', reviewer: ref(diverse), evidence: ['case-1'], assessment,
    });
    const binding = create().requireCorroborated(stored);
    expect(binding).toMatch(/^[a-f0-9]{64}$/);
    expect(create().requireCorroborated({ ...stored, evidence: [...stored.evidence].reverse() })).toBe(binding);
    expect(() => create().requireCorroborated({ ...stored, baselineFingerprint: 'updated' })).toThrow(/current|corroborat/i);
  });

  it('retains unavailable reviews without trying another trusted profile on the same binding', async () => {
    const outage = vi.fn(async () => { throw new Error('Private provider output'); });
    const { service, create } = harness(outage);
    service.savePool({ revision: 0, agents: [ref(diverse), ref(peer)] });
    service.enqueue(packet);
    await service.tick(() => packet);
    const reopened = create();
    const decision = reopened.enqueue(packet);
    expect(decision).toMatchObject({ status: 'pending', reviewer: ref(diverse), judgement: null, reason: expect.stringMatching(/unavailable/i) });
    expect(decision.reason).not.toContain('Private');
    await reopened.tick(() => packet);
    expect(outage).toHaveBeenCalledTimes(1);
  });

  it('retains opposing evidence, refuses adoption and allows only material rebinding', async () => {
    const dispute = vi.fn(async () => ({ ...supported, judgement: 'disputed', evidence: ['case-2'] }));
    const { service } = harness(dispute);
    service.savePool({ revision: 0, agents: [ref(peer)] });
    service.enqueue(packet);
    await service.tick(() => packet);
    expect(service.getCorroboration(packet)).toMatchObject({ status: 'disputed', evidence: ['case-1', 'case-2'] });
    expect(() => service.requireCorroborated(packet)).toThrow(/corroborat/i);
    service.enqueue(packet);
    await service.tick(() => packet);
    expect(dispute).toHaveBeenCalledTimes(1);
    service.savePool({ revision: 1, agents: [ref(diverse)] });
    expect(service.enqueue(packet).status).toBe('disputed');
    await service.tick(() => packet);
    expect(dispute).toHaveBeenCalledTimes(1);
    const updated = { ...packet, evidence: [{ ...packet.evidence[0], summary: 'Different result' }, packet.evidence[1]] };
    expect(service.getCorroboration(updated).status).toBe('stale');
    service.enqueue(updated);
    await service.tick(() => updated);
    expect(dispute).toHaveBeenCalledTimes(2);
  });

  it('never dispatches an empty pool or missing proposer, stale trust, or a withdrawn proposal', async () => {
    const { service, profiles, reviewIndependent } = harness();
    service.enqueue(packet);
    await service.tick(() => packet);
    expect(service.getCorroboration(packet)).toMatchObject({ status: 'pending', judgement: null });
    service.savePool({ revision: 0, agents: [ref(peer)] });
    service.enqueue({ ...packet, proposer: null });
    await service.tick(() => ({ ...packet, proposer: null }));
    service.enqueue(packet);
    profiles.set('peer', { ...peer, agentRevision: 2 });
    await service.tick(() => packet);
    expect(service.getCorroboration(packet).status).toBe('stale');
    const withdrawn = { ...packet, status: 'withdrawn' };
    expect(service.getCorroboration(withdrawn).status).toBe('withdrawn');
    await service.tick(() => withdrawn);
    expect(reviewIndependent).not.toHaveBeenCalled();
  });

  it('invalidates a result when trust is revoked during assessment', async () => {
    let answer;
    const pending = new Promise(resolve => { answer = resolve; });
    const { service, reviewIndependent } = harness(vi.fn(() => pending));
    service.savePool({ revision: 0, agents: [ref(peer)] });
    service.enqueue(packet);
    const working = service.tick(() => packet);
    expect(reviewIndependent).toHaveBeenCalledTimes(1);
    service.savePool({ revision: 1, agents: [] });
    answer(supported);
    await working;
    expect(service.getCorroboration(packet)).toMatchObject({ status: 'stale', judgement: null });
    expect(() => service.requireCorroborated(packet)).toThrow(/current|corroborat/i);
  });


  it('defers claims through budget exhaustion and still sees ordinary Improvement Loop signatures', async () => {
    let hasBudget = false;
    const { service, db, reviewIndependent } = harness(undefined, { canReview: () => hasBudget });
    db.prepare('INSERT INTO improvement_seen VALUES(?,?)').run('work-run', 'ordinary-fingerprint');
    service.savePool({ revision: 0, agents: [ref(diverse)] });
    service.enqueue(packet);
    await service.tick(() => packet);
    expect(service.getCorroboration(packet).reason).toMatch(/budget/i);
    expect(reviewIndependent).not.toHaveBeenCalled();
    hasBudget = true;
    await service.tick(() => packet);
    expect(service.getCorroboration(packet).status).toBe('corroborated');
    expect(reviewIndependent).toHaveBeenCalledTimes(1);
  });

  it('pins existing profiles that lack a resolvable model without soliciting them', async () => {
    const { service, reviewIndependent } = harness(undefined, { getSavedProfileRevision: id => id === 'custom' ? 1 : null });
    expect(service.savePool({ revision: 0, agents: [{ agentId: 'custom', agentRevision: 1 }] }).revision).toBe(1);
    service.enqueue(packet);
    await service.tick(() => packet);
    expect(service.getCorroboration(packet).reason).toMatch(/eligible/i);
    expect(reviewIndependent).not.toHaveBeenCalled();
  });

  it('passes nullable CLI default effort and keeps exact historical assessments through trust replacement', async () => {
    const { service, profiles } = harness();
    profiles.set('peer', { ...peer, effort: null });
    service.savePool({ revision: 0, agents: [ref(peer)] });
    service.enqueue(packet);
    await service.tick(() => packet);
    const digest = service.requireCorroborated(packet);
    service.savePool({ revision: 1, agents: [] });
    service.enqueue(packet);
    expect(service.getHistoricalCorroboration(packet.proposalId, digest)).toMatchObject({ status: 'corroborated', judgement: 'supported' });
    expect(() => service.requireCorroborated(packet)).toThrow(/corroboration/i);
  });

  it('does not re-solicit a binding whose claimed review remained unfinished across restart', async () => {
    let finish;
    const reviewing = vi.fn(() => new Promise(resolve => { finish = resolve; }));
    const { service, create } = harness(reviewing);
    service.savePool({ revision: 0, agents: [ref(peer)] });
    service.enqueue(packet);
    const work = service.tick(() => packet);
    const reopened = create();
    expect(reopened.getCorroboration(packet)).toMatchObject({ status: 'pending', reason: expect.stringMatching(/unavailable/i) });
    await reopened.tick(() => packet);
    expect(reviewing).toHaveBeenCalledTimes(1);
    finish(supported);
    await work;
  });

  it('rejects invalid reviewer references and fails loudly on corrupt persisted fields', async () => {
    const invalid = vi.fn(async () => ({ ...supported, evidence: ['forged'] }));
    const { service, db } = harness(invalid);
    service.savePool({ revision: 0, agents: [ref(peer)] });
    service.enqueue(packet);
    await expect(service.tick(() => packet)).rejects.toThrow(/evidence\[0\]/);
    expect(service.getCorroboration(packet).judgement).toBeNull();
    db.prepare('UPDATE improvement_seen SET signature=? WHERE run LIKE ?').run(
      JSON.stringify({ version: 1, revision: 1, agents: [{ agentId: 'peer', agentRevision: null }] }), '%:pool',
    );
    expect(() => service.getPool()).toThrow(/agents\[0\].agentRevision/);
  });
});
