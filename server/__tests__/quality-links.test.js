import { it, expect, vi } from 'vitest';
import Database from 'better-sqlite3';
import { randomUUID } from 'node:crypto';
import { createQualityLinks, matchOrigin } from '../pipelines/quality-links.js';
import { linkErrors, validateLink } from '../../shared/quality-links.mjs';

const digest = 'a'.repeat(64);
const at = '2026-12-01T00:00:00.000Z';
function setup() {
  const db = new Database(':memory:');
  db.exec('CREATE TABLE pipeline_runs(id TEXT PRIMARY KEY)');
  const origin = {
    id: randomUUID(),
    status: 'complete',
    taskId: randomUUID(),
    project: 'X',
    purpose: 'work',
    finishedAt: at,
    input: 'deliver',
    definition: { closureCapability: 'delivery-v1' },
  };
  const later = {
    ...origin,
    id: randomUUID(),
    finishedAt: '2026-12-02T00:00:00.000Z',
    definition: { closureCapability: 'report-v1' },
  };
  const fix = { ...later, id: randomUUID(), definition: { closureCapability: 'delivery-v1' } };
  const rows = [origin, later, fix];
  rows.forEach((r) => db.prepare('INSERT INTO pipeline_runs VALUES(?)').run(r.id));
  const snapshot = { id: randomUUID(), body: { requirements: [{ id: 'A1' }, { id: 'D' }] } };
  const closure = {
    kind: 'closure',
    snapshotId: snapshot.id,
    body: {
      stage: 'completion',
      status: 'deferred',
      deferrals: ['D'],
      candidateDigest: digest,
      stepIndex: 1,
      attempt: 2,
    },
  };
  const history = { snapshots: [snapshot], events: [closure], corruptRecords: [] };
  const runs = {
    get: (id) => rows.find((r) => r.id === id),
    list: () => rows,
    quality: {
      readRunHistory: (id) =>
        id === origin.id ? history : { snapshots: [], events: [], corruptRecords: [] },
    },
  };
  let date = Date.parse(later.finishedAt);
  const deps = { db, runs, onChange: vi.fn(), now: () => new Date(++date).toISOString() };
  const service = createQualityLinks(deps);
  const body = {
    originRun: origin.id,
    sourceRun: later.id,
    findingKey: 'rejected-report',
    action: 'propose',
    expectedRevision: 0,
    operationId: randomUUID(),
    candidateDigest: digest,
    reason: 'Seen again',
    proof: 'Reproduced on original',
    checkId: 'A1',
    severity: 'high',
    failure: 'Rejected report',
    cause: null,
    phase: null,
    risk: null,
    prevention: null,
  };
  const write = (action = 'propose', expectedRevision = 0, patch = {}) =>
    service.write({ ...body, operationId: randomUUID(), action, expectedRevision, ...patch }).record;
  return { service, body, deps, write, origin, later, fix, history, closure, snapshot };
}
it('validates every action and hydrated field without disclosing content', () => {
  const { body, service } = setup();
  expect(linkErrors(body)).toEqual([]);
  const { record } = service.write(body);
  expect(validateLink(record)).toBe(record);
  for (const key of Object.keys(record)) {
    const incomplete = { ...record };
    delete incomplete[key];
    expect(() => validateLink(incomplete), key).toThrow();
    expect(() => validateLink({ ...record, [key]: {} }), key).toThrow();
  }
  for (const [key, bad] of Object.entries({
    originRun: 'oops',
    sourceRun: body.originRun,
    operationId: 'oops',
    candidateDigest: 'A'.repeat(64),
    findingKey: ' ',
    checkId: 'a'.repeat(129),
    action: 'force',
    reason: '',
    proof: '\x00secret',
    severity: 'none',
    failure: 'x'.repeat(1501),
    expectedRevision: -1,
    phase: '',
    risk: '',
    cause: '',
    prevention: '',
    actor: 'owner',
  })) {
    const issues = linkErrors({ ...body, [key]: bad });
    expect(
      issues.map((i) => i.field),
      key,
    ).toContain(key === 'actor' ? 'body' : key);
    expect(JSON.stringify(issues)).not.toContain('secret');
  }
  expect(linkErrors(null).length).toBeGreaterThan(0);
  expect(linkErrors({}).length).toBe(Object.keys(body).length);
  for (const bad of [
    { id: randomUUID() },
    { revision: 4 },
    { status: 'confirmed' },
    { createdAt: 'today' },
    { extra: 1 },
  ])
    expect(() => validateLink({ ...record, ...bad })).toThrow();
});
it('requires explicit reference or verified ancestry plus affected change', () => {
  const { origin, later } = setup();
  const source = { ...later, taskId: null };
  expect(matchOrigin(origin, source, null, null)).toBeNull();
  expect(matchOrigin(origin, { ...source, input: 'Review ' + origin.id }, null, null)).toMatch(/run/i);
  const repo = {
    repository: 'one',
    headCommit: '1'.repeat(40),
    committedFiles: [{ path: 'foo' }],
    complete: true,
    inheritedUncommitted: false,
  };
  const manifest = (data) => ({ complete: true, repositories: [data] });
  const test = (patch) =>
    matchOrigin(origin, source, manifest(repo), manifest({ ...repo, baseCommit: repo.headCommit, ...patch }));
  expect(test({})).toMatch(/change/i);
  expect(test({ baseCommit: '2'.repeat(40) })).toBeNull();
  expect(test({ committedFiles: [{ path: 'bar' }] })).toBeNull();
  expect(test({ repository: 'two' })).toBeNull();
});
it('lists eligible matches without auto-confirming and blocks different projects, tasks and later regressions', () => {
  const { service, origin, later, body, write, closure, history } = setup();
  expect(service.candidates(later.id)).toEqual([
    { originRun: origin.id, candidateDigest: digest, reason: expect.stringMatching(/task/i), checks: ['A1'] },
  ]);
  expect(service.active(origin.id)).toEqual([]);
  // A check the run left open was never claimed as delivered, so nothing can have escaped it.
  Object.assign(closure.body, { deferrals: [], unverified: [{ id: 'D', outcome: 'skip', reason: 'Not here' }] });
  expect(service.candidates(later.id)[0].checks).toEqual(['A1']);
  for (const patch of [
    { candidateDigest: 'f'.repeat(64) },
    { checkId: 'D' },
    { checkId: 'unknown' },
    { sourceRun: randomUUID() },
  ])
    expect(() => write('propose', 0, patch)).toThrow();
  for (const patch of [
    { taskId: randomUUID() },
    { purpose: 'eval' },
    { purpose: 'benchmark' },
    { project: 'Y' },
    { finishedAt: later.finishedAt },
    { status: 'stopped' },
  ]) {
    const original = { ...origin };
    Object.assign(origin, patch);
    expect(() => service.write(body)).toThrow();
    Object.assign(origin, original);
  }
  write();
  closure.body.candidateDigest = 'b'.repeat(64);
  expect(() => write('confirm', 1)).toThrow();
  closure.body.candidateDigest = digest;
  history.corruptRecords.push('unknown');
  expect(() => write('confirm', 1)).toThrow();
});
it('persists two sources with one effect, protects replay and retains historical scores through correction', () => {
  const { service, deps, body, fix, origin, write } = setup();
  const extra = { sourceRun: fix.id };
  const first = service.write(body);
  expect(first.replay).toBe(false);
  expect(() => write('confirm', 0)).toThrow();
  expect(() => write('confirm', 1, { severity: 'medium' })).toThrow();
  const confirmed = write('confirm', 1);
  write('propose', 0, extra);
  write('confirm', 1, extra);
  expect(service.active(origin.id)).toEqual([confirmed]);
  expect(deps.onChange).toHaveBeenCalledTimes(1);
  expect(service.active(origin.id, first.record.createdAt)).toEqual([]);
  write('retract', 2);
  expect(deps.onChange).toHaveBeenCalledTimes(1);
  write('retract', 2, extra);
  expect(deps.onChange).toHaveBeenCalledTimes(2);
  const restarted = createQualityLinks(deps);
  expect(restarted.active(origin.id)).toEqual([]);
  expect(restarted.active(origin.id, confirmed.createdAt)).toEqual([confirmed]);
  expect(restarted.history()).toHaveLength(6);
  expect(restarted.write({ ...body })).toEqual({ ...first, replay: true });
  expect(() => restarted.write({ ...body, reason: 'different' })).toThrow();
  write('propose', 3, { severity: 'low' });
  write('reject', 4, { severity: 'low' });
  expect(deps.onChange).toHaveBeenCalledTimes(2);
});
it('rolls back a failed projection and detects damaged rows', () => {
  const { service, deps, write, body } = setup();
  write();
  deps.onChange.mockImplementationOnce(() => {
    throw new Error('projection');
  });
  expect(() => write('confirm', 1)).toThrow('projection');
  expect(service.history()).toHaveLength(1);
  write('confirm', 1);
  deps.db.prepare("UPDATE quality_links SET finding_key='altered'").run();
  expect(() => service.history()).toThrow();
  expect(() => service.active(body.originRun)).toThrow();
});
it('protects expired evidence from new attribution, allows retraction, and cascades source removal', () => {
  const { service, deps, write, history, origin, later } = setup();
  write();
  write('confirm', 1);
  expect(service.applicable(service.history().at(-1))).toBe(true);
  history.events = [];
  expect(service.applicable(service.history().at(-1))).toBe(false);
  expect(service.active(origin.id)).toEqual([]);
  expect(service.history()).toHaveLength(2);
  write('retract', 2);
  deps.db.prepare('DELETE FROM pipeline_runs WHERE id=?').run(later.id);
  expect(service.history()).toEqual([]);
});

it.each(['reason', 'proof', 'failure', 'cause', 'risk', 'phase', 'prevention', 'checkId'])(
  'rejects sensitive %s before persistence and on read',
  (field) => {
    const { service, body, deps } = setup();
    const value = 'password=synthetic-test';
    expect(() => service.write({ ...body, [field]: value })).toThrow(/sensitive/i);
    expect(service.history()).toEqual([]);
    service.write(body);
    deps.db.prepare('UPDATE quality_links SET body=json_set(body,?,?)').run('$.' + field, value);
    expect(() => service.history()).toThrow(/sensitive/i);
  },
);
