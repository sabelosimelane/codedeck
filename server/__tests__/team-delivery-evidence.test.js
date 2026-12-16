import { it, expect } from 'vitest';
import Database from 'better-sqlite3';
import { randomUUID } from 'node:crypto';
import { createDeliveryEvidence } from '../pipelines/team-delivery-evidence.js';

function fixture() {
  const id = randomUUID();
  const db = new Database(':memory:');
  const now = () => '2026-11-20T09:00:00.000Z';
  const sources = [
    { id: 'request', text: 'Rotate the image on the phone' },
    { id: 'note:12', text: 'Device test reported rotation=90 after tapping Rotate.' },
  ];
  const criterion = {
    text: 'Rotate the image on the phone',
    source: 'request',
    verdict: 'met',
    proof: [{ source: 'note:12', check: 'Device test reported', quote: 'rotation=90 after tapping Rotate' }],
  };
  const store = createDeliveryEvidence({ db, now });
  return { id, db, sources, criterion, store };
}
it('requires an original requirement and a traceable observation for every proven criterion', () => {
  const { id, sources, criterion, store } = fixture();
  expect(store.current(id, 'v1')).toBe(null);
  for (const bad of [
    { ...criterion, text: 'Invented' },
    { ...criterion, proof: [] },
    { ...criterion, proof: [{ source: 'request', quote: 'Rotate' }] },
    { ...criterion, proof: [{ source: 'note:12', quote: 'Unit tests passed' }] },
  ]) {
    expect(() => store.record(id, 'v1', sources, { complete: true, criteria: [bad] })).toThrow();
  }
  store.record(id, 'v1', sources, { complete: false, criteria: [criterion] });
  expect(store.current(id, 'v1').criteria.map((c) => c.verdict)).toEqual(['met']);
  expect(store.summary(id, 'v1', 'v1')).toMatchObject({
    coverageComplete: false,
    originalVerdict: 'unverified',
  });
  expect(store.current(id, 'v2')).toBe(null);
});
it('keeps revision-fenced owner corrections, their evidence, and original reviewer history', () => {
  const { id, sources, criterion, store } = fixture();
  store.record(id, 'v1', sources, { complete: true, criteria: [criterion] });
  const corrected = store.correct(id, 'v1', sources, {
    revision: 1,
    text: criterion.text,
    verdict: 'missed',
    reason: 'On device, tapping Rotate still leaves the image upright.',
  });
  expect(corrected.criteria[0].verdict).toBe('missed');
  expect(corrected.sources.at(-1).text).toMatch(/upright/);
  expect(() =>
    store.correct(id, 'v1', sources, { revision: 1, text: criterion.text, verdict: 'met', reason: 'late' }),
  ).toThrow(/changed/);
  expect(store.history(id).map((r) => r.author)).toEqual(['reviewer', 'owner']);
  expect(() => store.record(id, 'v1', sources, { complete: true, criteria: [criterion] })).toThrow();
});
it('allows the owner to establish evidence before the model has assessed the run', () => {
  const { id, sources, store } = fixture();
  expect(
    store.correct(id, 'v1', sources, {
      revision: 0,
      text: sources[0].text,
      verdict: 'met',
      reason: 'I verified the complete request on my device.',
    }).revision,
  ).toBe(1);
});
it('keeps credential values out of owner correction history', () => {
  const { id, sources, store } = fixture();
  store.correct(id, 'v1', sources, {
    revision: 0,
    text: sources[0].text,
    verdict: 'missed',
    reason: 'Observed failure using api_key=fixture-credential.',
  });
  expect(JSON.stringify(store.history(id))).not.toContain('fixture-credential');
});
it('rejects a note that cites only a completion claim and a bare step approval as proof of delivery', () => {
  const { id, store, criterion, sources } = fixture();
  const records = [
    ...sources,
    { id: 'note:27', text: 'Done' },
    { id: 'review:3', text: 'Verify · approved' },
  ];
  for (const proof of [[{ source: 'note:27', quote: 'Done' }], [{ source: 'review:3', quote: 'approved' }]]) {
    expect(() =>
      store.record(id, 'v1', records, { complete: true, criteria: [{ ...criterion, proof }] }),
    ).toThrow();
  }
});
it('allows a recorded question to explain a requirement but only the actual answer can prove acceptance', () => {
  const { id, store, criterion, sources } = fixture();
  const records = [
    ...sources,
    { id: 'question:3', text: 'Validate · pass 2\nWas rotation verified on your phone?' },
    { id: 'answer:3', text: 'Yes, rotation worked on my phone.' },
  ];
  const requirement = { ...criterion, text: 'rotation verified on your phone', source: 'question:3' };
  expect(() =>
    store.record(id, 'v1', records, {
      complete: true,
      criteria: [{ ...requirement, proof: [{ source: 'question:3', quote: 'rotation verified' }] }],
    }),
  ).toThrow(/proof/);
  expect(
    store.record(id, 'v1', records, {
      complete: true,
      criteria: [{ ...requirement, proof: [{ source: 'answer:3', quote: 'rotation worked on my phone' }] }],
    }).criteria[0].verdict,
  ).toBe('met');
});

it('persists independent coverage and policy reasons across corrections, stale inputs and restarts', () => {
  const { id, db, sources, criterion, store } = fixture();
  expect(store.summary(id, 's', 'd')).toMatchObject({
    coverageComplete: false,
    originalVerdict: null,
    assessmentReason: 'Awaiting assessment',
    policyVersion: 2,
  });
  store.record(id, 's', sources, { complete: true, criteria: [criterion] }, 'd');
  expect(store.summary(id, 's', 'd')).toMatchObject({
    coverageComplete: true,
    originalVerdict: 'met',
    policyVersion: 2,
    assessed: true,
  });
  expect(store.summary(id, 'changed', 'd')).toMatchObject({
    coverageComplete: false,
    originalVerdict: 'met',
    assessed: false,
  });
  store.correct(
    id,
    's',
    sources,
    { revision: 1, text: criterion.text, verdict: 'missed', reason: 'Phone stuck' },
    'd',
  );
  const reopened = createDeliveryEvidence({ db });
  reopened.record(id, 'new', sources, { complete: true, criteria: [criterion] }, 'd', 'New trace');
  expect(reopened.summary(id, 'new', 'd')).toMatchObject({
    coverageComplete: true,
    originalVerdict: 'met',
    assessmentReason: 'New trace',
    criteria: [{ verdict: 'missed' }],
  });
  expect(reopened.history(id).map((r) => [r.policyVersion, r.assessmentReason, r.coverageComplete])).toEqual([
    [2, 'Initial assessment', true],
    [2, 'Phone stuck', true],
    [2, 'New trace', true],
  ]);
});
it('does not treat an empty assessment or owner-added partial criterion as complete', () => {
  const { id, store, sources } = fixture();
  expect(store.record(id, 's', sources, { complete: true, criteria: [] })).toMatchObject({
    coverageComplete: false,
    criteria: [],
  });
  expect(
    store.correct(id, 's', sources, { revision: 1, text: 'Rotate', verdict: 'met', reason: 'OK' }),
  ).toMatchObject({ coverageComplete: false, criteria: [{ text: 'Rotate' }] });
});
it('validates the reassessment reason on write', () => {
  const { id, store, sources } = fixture();
  for (const reason of [null, ' ', 42, 'x'.repeat(1501)]) {
    expect(() => store.record(id, 's', sources, { complete: false, criteria: [] }, 'd', reason)).toThrow(
      /reason/,
    );
  }
});
it.each([
  ['policy_version', 0],
  ['coverage_complete', 2],
  ['assessment_reason', ' '],
  ['delivery', ' '],
  ['source_ids', '[]'],
])('rejects corrupt %s metadata on read', (key, value) => {
  const { id, db, store, sources } = fixture();
  store.record(id, 's', sources, { complete: false, criteria: [] });
  db.prepare('UPDATE team_delivery_reviews SET ' + key + '=?').run(value);
  expect(() => store.history(id)).toThrow(/review/);
});
it('keeps policy 1 originals available but omits their synthetic criteria from reassessment', () => {
  const db = new Database(':memory:');
  db.exec(
    'CREATE TABLE team_delivery_reviews(run TEXT, signature TEXT, revision INTEGER, author TEXT, at TEXT, sources TEXT, criteria TEXT, PRIMARY KEY(run,revision))',
  );
  const id = randomUUID();
  const criteria = ['Verify the remaining acceptance criteria', 'docs/todos/task.md'].map((text, index) => ({
    id: index ? 'criterion-1' : 'coverage',
    text,
    source: 'request',
    verdict: 'unverified',
    proof: [],
    evidenceRefs: [],
  }));
  db.prepare('INSERT INTO team_delivery_reviews VALUES(?,?,?,?,?,?,?)').run(
    id,
    's',
    1,
    'reviewer',
    '2026-12-14T12:00:00Z',
    JSON.stringify([{ id: 'request', text: 'docs/todos/task.md' }]),
    JSON.stringify(criteria),
  );
  const store = createDeliveryEvidence({ db });
  expect(store.history(id)[0]).toMatchObject({ policyVersion: 1, coverageComplete: false, criteria });
  expect(store.summary(id, 's', 's')).toMatchObject({
    assessed: false,
    policyVersion: 1,
    coverageComplete: false,
    criteria: [],
  });
  expect(store.state(id, 's', 's', []).criteria).toEqual([]);
  expect(
    store.record(id, 's', [{ id: 'request', text: 'docs/todos/task.md' }], { complete: false, criteria: [] }),
  ).toMatchObject({ policyVersion: 2, revision: 2, assessmentReason: 'Policy updated' });
});
it.each(['Verify the remaining acceptance criteria', 'docs/requirements.md'])(
  'rejects non-criteria such as %s',
  (text) => {
    const { id, store } = fixture();
    const sources = [{ id: 'request', text }];
    expect(() =>
      store.record(id, 's', sources, {
        complete: false,
        criteria: [{ source: 'request', text, verdict: 'unverified', proof: [] }],
      }),
    ).toThrow(/criterion.text/);
    expect(() =>
      store.correct(id, 's', sources, { revision: 0, text, verdict: 'met', reason: 'OK' }),
    ).toThrow(/criterion.text/);
  },
);
it('stores a reviewed aggregate beyond the per-call limit and checks structured references', () => {
  const { id, store, sources } = fixture();
  const criteria = Array.from({ length: 80 }, (_, index) => {
    const source = 'requirement:' + (index + 1),
      text = 'Rule ' + (index + 1);
    sources.push({ id: source, text });
    return {
      source,
      text,
      verdict: 'met',
      proof: [{ source: index % 2 ? 'event:1' : 'signal:2', quote: 'observed pass' }],
    };
  });
  sources.push({ id: 'event:1', text: 'observed pass' }, { id: 'signal:2', text: 'observed pass' });
  expect(store.record(id, 's', sources, { complete: true, criteria }).criteria).toHaveLength(80);
  expect(store.summary(id, 's', 's').originalVerdict).toBe('met');
});
it('does not accept a requirement as evidence of itself or a fabricated signal', () => {
  const { id, store, sources, criterion } = fixture();
  sources.push({ id: 'requirement:1', text: 'Rotate' }, { id: 'signal:4', text: 'failed' });
  for (const proof of [
    { source: 'requirement:1', quote: 'Rotate' },
    { source: 'event:1', quote: 'passed' },
    { source: 'signal:4', quote: 'passed' },
    { source: 'signal:4', quote: 'failed', check: 'failed' },
  ]) {
    expect(() =>
      store.record(id, 's', sources, { complete: true, criteria: [{ ...criterion, proof: [proof] }] }),
    ).toThrow(/proof/);
  }
});
it('retains the original policy verdict for historical filename-only proof without counting it now', () => {
  const { id, db, store, sources, criterion } = fixture();
  store.record(id, 's', sources, { complete: true, criteria: [criterion] });
  db.prepare(
    "UPDATE team_delivery_reviews SET policy_version=1,coverage_complete=0,sources=json_set(sources,'$[0].text','goal.md'),criteria=json_set(criteria,'$[0].text','goal.md')",
  ).run();
  expect(store.summary(id, 's', 's')).toMatchObject({
    originalVerdict: 'met',
    criteria: [],
    coverageComplete: false,
  });
});
it.each(['proof', 'source'])('rejects corrupt %s in a summary before returning a verdict', (key) => {
  const { id, db, store, sources, criterion } = fixture();
  store.record(id, 's', sources, { complete: true, criteria: [criterion] });
  db.prepare('UPDATE team_delivery_reviews SET criteria=json_remove(criteria,?)').run('$[0].' + key);
  expect(() => store.summary(id, 's', 's')).toThrow(/criterion/);
});
