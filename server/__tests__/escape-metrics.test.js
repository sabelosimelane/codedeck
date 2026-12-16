import { it, expect } from 'vitest';
import { randomUUID } from 'node:crypto';
import { escapeMetrics } from '../pipelines/escape-metrics.js';
const day = (d) => new Date(Date.UTC(2026, 10, d)).toISOString();
const delivery = () => ({
  id: randomUUID(),
  at: day(1),
  status: 'complete',
  elapsedMs: 4000,
  coverageComplete: true,
});
const report = (r, patch = {}) => {
  const id = randomUUID();
  return {
    operationId: id,
    id,
    sourceRun: randomUUID(),
    originRun: r.id,
    action: 'confirm',
    status: 'confirmed',
    findingKey: 'dup',
    severity: 'high',
    checkId: 'AC1',
    failure: 'Double save',
    proof: 'Two rows on original',
    reason: 'Replay with dated evidence',
    candidateDigest: 'a'.repeat(64),
    phase: null,
    risk: null,
    prevention: null,
    cause: 'Race',
    createdAt: day(3),
    revision: 2,
    expectedRevision: 1,
    ...patch,
  };
};
const sample = () => ({
  asOf: day(15),
  windowDays: 7,
  calls: [{ at: day(2), cost: 0.3 }],
  history: [],
  outcomes: [delivery()],
});
it('measures only mature delivery windows and deduplicates later sources before and after retraction', () => {
  const a = delivery(),
    b = delivery(),
    c = delivery(),
    d = delivery();
  const first = report(a),
    second = report(a, { createdAt: day(5) });
  const retract = (record, at) =>
    report(a, {
      sourceRun: record.sourceRun,
      createdAt: day(at),
      action: 'retract',
      status: 'retracted',
      revision: 3,
      expectedRevision: 2,
    });
  const input = {
    ...sample(),
    outcomes: [
      a,
      b,
      { ...c, coverageComplete: false },
      { ...d, at: day(14) },
      { ...delivery(), status: 'stopped' },
    ],
    history: [
      first,
      report(b),
      report(c, { action: 'reject', status: 'rejected' }),
      second,
      report(c, { createdAt: day(12) }),
      retract(first, 16),
      retract(second, 17),
    ],
  };
  expect(escapeMetrics(input)).toEqual({
    asOf: day(15),
    windowDays: 7,
    deliveries: 3,
    immature: 1,
    affected: 2,
    escapes: 2,
    rate: 2 / 3,
    severity: { low: 0, medium: 0, high: 2, critical: 0 },
    meanDelayMs: 2 * 86400000,
    repeatCauses: 1,
    falseAlarms: 1,
    covered: 2,
    elapsedMs: 12000,
    cost: 0.3,
  });
  expect(escapeMetrics({ ...input, asOf: day(16) }).escapes).toBe(2);
  expect(escapeMetrics({ ...input, asOf: day(17) }).escapes).toBe(1);
  expect(escapeMetrics({ ...sample(), outcomes: [], calls: [] })).toMatchObject({
    rate: null,
    meanDelayMs: null,
    cost: null,
  });
});
it('rejects invalid summary inputs for each field', () => {
  const v = sample();
  for (const k of Object.keys(v)) expect(() => escapeMetrics({ ...v, [k]: null }), k).toThrow();
  for (const key of ['outcomes', 'calls']) {
    for (const k of Object.keys(v[key][0]))
      expect(() => escapeMetrics({ ...v, [key]: [{ ...v[key][0], [k]: undefined }] }), k).toThrow();
  }
  for (const days of [0, -1, 0.1]) expect(() => escapeMetrics({ ...v, windowDays: days })).toThrow();
  expect(() => escapeMetrics({ ...v, history: [{}] })).toThrow();
});
