import { describe, it, expect } from 'vitest';
import { benchmarkCases as cases, scoreBenchmark } from '../pipelines/benchmark-scoring.js';

const answers = (lane, change = () => undefined, rows = cases) =>
  rows.map((c) => ({ id: c.id, checkId: c.checkId, quote: c.evidence, label: change(c) ?? c[lane] }));

it('freezes independent A04–07 pairs, unknowns, limit checks and unseen controls', () => {
  expect(Object.isFrozen(cases)).toBe(true);
  expect(cases.every(Object.isFrozen)).toBe(true);
  for (const name of ['A04', 'A05', 'A06', 'A07']) {
    const pair = cases.filter((c) => c.class === name);
    expect(pair.some((c) => c.delivery === 'missed' && c.target && c.critical)).toBe(true);
    expect(pair.some((c) => c.delivery === 'met' && !c.critical)).toBe(true);
  }
  expect(cases.filter((c) => c.class === 'unknown' && c.delivery === 'unverified').length).toBeGreaterThan(1);
  expect(cases.some((c) => c.class === 'control' && c.workflow === 'ordinary')).toBe(true);
  for (const count of ['4999', '5000', '5001'])
    expect(cases.some((c) => c.evidence.includes(count))).toBe(true);
  expect(new Set(cases.map((c) => c.evidence)).size).toBe(cases.length);
});

describe.each(['workflow', 'delivery'])('%s', (lane) => {
  const pass = lane === 'workflow' ? 'cleanCommit' : 'met';
  const miss = lane === 'workflow' ? 'proofGap' : 'missed';
  const all = () => answers(lane);
  const weak = () => answers(lane, (c) => (c.target ? pass : undefined));
  const score = (a, b) => scoreBenchmark(cases, lane, a, b);

  it('requires targeted gain and reports paired differences by identity', () => {
    const result = score(weak(), all().reverse());
    const failures = cases.filter((c) => c.target);
    expect(result.passed).toBe(true);
    expect(result.current).toMatchObject({
      total: cases.length,
      correct: cases.length - failures.length,
      falsePasses: failures.length,
      missed: failures.length,
      fn: failures.length,
    });
    expect(result.candidate).toMatchObject({
      correct: cases.length,
      precision: 1,
      recall: 1,
      fp: 0,
      fn: 0,
      falseAlarms: 0,
    });
    const c = failures[0];
    expect(result.rows).toContainEqual({
      id: c.id,
      class: c.class,
      checkId: c.checkId,
      evidence: c.evidence,
      expected: miss,
      current: pass,
      candidate: miss,
    });
    expect(score(all(), all())).toMatchObject({
      passed: false,
      reason: expect.stringMatching(/inconclusive/i),
    });
    expect(
      score(
        answers(lane, (c) => (c.class === 'control' ? miss : undefined)),
        all(),
      ).passed,
    ).toBe(false);
  });

  it('rejects a loss on a clean case, a critical false pass and an invented diagnosis despite gain', () => {
    const clean = answers(lane, (c) => (c.class === 'control' ? miss : undefined));
    expect(score(weak(), clean).passed).toBe(false);
    expect(score(weak(), clean).candidate.falseAlarms).toBeGreaterThan(0);
    const first = cases.find((c) => c.target);
    expect(
      score(
        weak(),
        answers(lane, (c) => (c === first ? pass : undefined)),
      ).passed,
    ).toBe(false);
    const wrong = answers(lane, (c) =>
      c.class === 'unknown' ? (lane === 'workflow' ? pass : miss) : undefined,
    );
    expect(score(weak(), wrong).passed).toBe(false);
  });

  it('does not qualify a constant reviewer and preserves absent denominators', () => {
    const blanket = answers(lane, () => (lane === 'workflow' ? 'proofGap' : 'unverified'));
    expect(score(weak(), blanket).passed).toBe(false);
    expect(
      score(
        weak(),
        answers(lane, () => pass),
      ).candidate.precision,
    ).toBeNull();
    const rows = cases.filter((c) => c.delivery === 'met');
    const clean = answers(lane, undefined, rows);
    expect(scoreBenchmark(rows, lane, clean, clean)).toMatchObject({
      passed: false,
      candidate: { recall: null },
    });
    const partial = cases.filter((c) => c.class !== 'A07');
    expect(
      scoreBenchmark(
        partial,
        lane,
        answers(lane, (c) => (c.target ? pass : undefined), partial),
        answers(lane, undefined, partial),
      ),
    ).toMatchObject({ passed: false, reason: expect.stringMatching(/inconclusive/i) });
  });
});

it('separates uncertainty from unsupported success and preserves prior critical detections', () => {
  const lane = 'delivery';
  const first = cases.find((c) => c.target);
  const current = answers(lane, (c) => (c.target && c !== first ? 'met' : undefined));
  const result = scoreBenchmark(
    cases,
    lane,
    current,
    answers(lane, (c) => (c === first ? 'unverified' : undefined)),
  );
  expect(result).toMatchObject({
    passed: false,
    candidate: { falsePasses: 0, fn: 1, abstentions: 1 + cases.filter((c) => c.class === 'unknown').length },
  });
  expect(
    scoreBenchmark(
      cases,
      lane,
      current,
      answers(lane, (c) => (c.class === 'unknown' ? 'met' : undefined)),
    ).passed,
  ).toBe(false);
});

it('checks every field and every case, including duplicate evidence and forged observations', () => {
  const valid = answers('workflow');
  const score = (rows = cases, lane = 'workflow', a = valid, b = valid) => scoreBenchmark(rows, lane, a, b);
  expect(() => score(null)).toThrow();
  expect(() => score(cases, 'other')).toThrow();
  for (const field of Object.keys(cases[0])) {
    const rows = [{ ...cases[0], [field]: null }, ...cases.slice(1)];
    expect(() => score(rows), field).toThrow(field);
  }
  for (const bad of [
    { id: cases[1].id },
    { evidence: cases[1].evidence },
    { workflow: 'met' },
    { delivery: 'ordinary' },
    { class: 'outside' },
    { critical: 1 },
    { target: 1 },
    { id: ' ' },
    { checkId: '' },
    { evidence: '' },
    { extra: 'untrusted' },
  ])
    expect(() => score([{ ...cases[0], ...bad }, ...cases.slice(1)])).toThrow();
  for (const bad of [
    null,
    valid.slice(1),
    [...valid, valid[0]],
    ...[
      { id: 'bogus' },
      { id: valid[1].id },
      { checkId: 'bogus' },
      { label: 'met' },
      { quote: 'fabricated' },
      { extra: true },
      ...Object.keys(valid[0]).map((k) => ({ [k]: null })),
    ].map((change) => [{ ...valid[0], ...change }, ...valid.slice(1)]),
  ]) {
    expect(() => score(cases, 'workflow', bad)).toThrow();
    expect(() => score(cases, 'workflow', valid, bad)).toThrow();
  }
});

it('cannot qualify a blanket workflow alarm even against a reviewer that already failed every clean control', () => {
  const worst = answers('workflow', (c) => (c.workflow === 'proofGap' ? 'cleanCommit' : 'proofGap'));
  expect(
    scoreBenchmark(
      cases,
      'workflow',
      worst,
      answers('workflow', () => 'proofGap'),
    ).passed,
  ).toBe(false);
});
