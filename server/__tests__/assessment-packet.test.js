import { qualityExcerpts } from '../pipelines/learning-signals.js';
import { it, expect } from 'vitest';
import { assessmentPacket, validateChunk, reconcileChunks } from '../pipelines/assessment-packet.js';
const candidateDigest = 'a'.repeat(64);
const snapshot = {
  id: 's',
  digest: 'b'.repeat(64),
  body: {
    requirements: [{ id: 'AC1', excerpt: 'Retry retains selection', applicability: 'required' }],
    coverage: { status: 'complete' },
  },
};
const pass = {
  kind: 'check',
  snapshotId: 's',
  body: {
    protocol: 'test-v1',
    checkId: 'AC1',
    candidateDigest,
    snapshotDigest: snapshot.digest,
    outcome: 'pass',
    proof: { observed: 'Manual retry persisted', procedure: 'Retry twice' },
  },
};
const closed = {
  kind: 'closure',
  snapshotId: 's',
  body: { candidateDigest, stage: 'completion', status: 'verified', deferrals: [] },
};
const packet = (events = [pass, closed], snapshots = [snapshot]) =>
  assessmentPacket([
    {
      runId: 'r',
      snapshots,
      events,
      corruptRecords: [],
      sources: [{ id: 'request', text: 'docs/todos/test.md' }],
    },
  ]);
const response = (bundle, verdict = 'met') => ({
  complete: true,
  criteria: [
    {
      text: 'Retry retains selection',
      source: 'requirement:1',
      verdict,
      proof: [
        {
          source: bundle.sources.find((s) => s.text.includes('Manual retry persisted')).id,
          quote: 'Manual retry persisted',
        },
      ],
    },
  ],
});
it('binds actual criteria to cited observations on the delivered candidate', () => {
  const b = packet();
  expect(reconcileChunks(b, [validateChunk(b, 0, response(b))])).toMatchObject({
    complete: true,
    criteria: [{ verdict: 'met' }],
  });
  expect(reconcileChunks(b, [])).toMatchObject({ complete: false, criteria: [{ verdict: 'unverified' }] });
});
it.each(['invented', 'wrong quote', 'wrong criterion', 'stale', 'deferred', 'unsupported'])(
  'rejects %s evidence',
  (reason) => {
    const b = packet([
      pass,
      {
        ...closed,
        body: {
          ...closed.body,
          ...(reason === 'stale' ? { candidateDigest: 'c'.repeat(64) } : {}),
          ...(reason === 'deferred' ? { deferrals: ['AC1'], status: 'deferred' } : {}),
        },
      },
    ]);
    const r = response(b),
      c = r.criteria[0];
    if (reason === 'invented') c.proof[0].source = 'event:89';
    if (reason === 'wrong quote') c.proof[0].quote = 'Manual';
    if (reason === 'wrong criterion') c.text = 'Retry';
    if (reason === 'unsupported') c.proof = [];
    expect(() => validateChunk(b, 0, r)).toThrow();
  },
);
it('keeps a confirmed failure over an earlier pass and names omissions', () => {
  const b = packet([
    pass,
    { ...pass, body: { ...pass.body, outcome: 'fail', proof: { observed: 'Lost selection' } } },
    closed,
  ]);
  expect(() => validateChunk(b, 0, response(b))).toThrow();
  expect(reconcileChunks(b, [{ complete: false, criteria: [] }])).toMatchObject({
    criteria: [{ verdict: 'missed', proof: [{ quote: 'Lost selection' }] }],
  });
});
it('bounds chunk size, reproduces stable IDs and retains offsets in long notes', () => {
  const source = {
    id: 'note:1',
    text: 'x'.repeat(90000) + '\nNEEDS FIXES retry\n' + 'x'.repeat(90000) + 'tail',
  };
  const build = () =>
    assessmentPacket([
      {
        runId: 'r',
        snapshots: [],
        events: [],
        corruptRecords: [],
        sources: [{ id: 'request', text: 'docs/a.md' }, source],
      },
    ]);
  const p = build();
  expect(p.chunks.length).toBeGreaterThan(1);
  expect(p.chunks.map((c) => c.id)).toEqual(build().chunks.map((c) => c.id));
  expect(p.chunks.every((c) => JSON.stringify(c).length <= 100000)).toBe(true);
  expect(
    p.sources.some(
      (s) => s.id.startsWith('signal:') && s.text.includes('90001') && s.text.includes('NEEDS FIXES'),
    ),
  ).toBe(true);
  expect(JSON.stringify(p.chunks)).toContain('tail');
  expect(reconcileChunks(p, [])).toMatchObject({ complete: false, criteria: [] });
});
it('keeps a criterion together with final observed proof when a chunk boundary intervenes', () => {
  const b = packet([
    { kind: 'finding', body: { message: 'x'.repeat(87900), severity: 'low' } },
    {
      ...pass,
      body: { ...pass.body, proof: { observed: 'Saved "retry" mode', procedure: 'y'.repeat(3500) } },
    },
    closed,
  ]);
  const chunk = b.chunks.find((c) => c.criteria.includes('AC1'));
  expect(chunk.sources.some((s) => s.text.includes('Saved "retry" mode'))).toBe(true);
});
it('does not permit a positive claim when a newer high finding remains open', () => {
  const b = packet([pass, closed, { kind: 'finding', body: { severity: 'high', checkId: 'AC1' } }]);
  expect(() => validateChunk(b, 0, response(b))).toThrow();
});
it('keeps the original requirement and unresolved adverse evidence across task runs', () => {
  const b = assessmentPacket([
    {
      runId: 'earlier',
      snapshots: [snapshot],
      events: [{ kind: 'finding', body: { severity: 'critical', checkId: 'AC2' } }],
      sources: [{ id: 'request', text: 'Earlier request' }],
      corruptRecords: [],
    },
    {
      runId: 'delivery',
      snapshots: [snapshot],
      events: [pass, closed],
      sources: [{ id: 'request', text: 'Continue work' }],
      corruptRecords: [],
    },
  ]);
  expect(b.criteria).toHaveLength(1);
  expect(b.sources.some((s) => s.text.includes('Earlier request'))).toBe(true);
  expect(b.complete).toBe(false);
});
it('retains missing proof separately from source coverage even if a reviewer omits the requirement', () => {
  const b = packet([closed]);
  expect(reconcileChunks(b, [{ complete: true, criteria: [] }])).toMatchObject({
    complete: true,
    criteria: [{ text: 'Retry retains selection', verdict: 'unverified' }],
  });
});
it('rejects generic legacy positives and negative quotes used as success evidence', () => {
  const b = assessmentPacket([
    {
      runId: 'old',
      snapshots: [],
      events: [],
      corruptRecords: [],
      sources: [
        { id: 'request', text: 'Save once' },
        { id: 'note:1', text: 'Tested save\nAll tests passed\nSave failed' },
      ],
    },
  ]);
  for (const quote of ['All tests passed', 'Save failed']) {
    expect(() =>
      validateChunk(b, 0, {
        complete: true,
        criteria: [
          {
            source: 'request',
            text: 'Save once',
            proof: [{ source: 'note:1', check: 'Tested save', quote }],
            verdict: 'met',
          },
        ],
      }),
    ).toThrow();
  }
});
it('rejects malformed requirement fields before creating the model packet', () => {
  for (const item of [
    { id: '', excerpt: 'test', applicability: 'required' },
    { id: 'AC1', excerpt: null, applicability: 'required' },
    { id: 'AC1', excerpt: 'test', applicability: 'maybe' },
  ])
    expect(() => packet([], [{ ...snapshot, body: { requirements: [item] } }])).toThrow(/requirement/);
});
it('maintains readable attribution for two requirements sharing the same wording', () => {
  const b = packet(
    [pass, closed],
    [
      {
        ...snapshot,
        body: {
          ...snapshot.body,
          requirements: [...snapshot.body.requirements, { ...snapshot.body.requirements[0], id: 'AC2' }],
        },
      },
    ],
  );
  expect(new Set(b.criteria.map((c) => c.text)).size).toBe(2);
});
it('does not clear predecessor failures on a different candidate', () => {
  const b = packet([
    { kind: 'finding', body: { severity: 'high', checkId: 'AC2' } },
    { ...pass, body: { ...pass.body, checkId: 'AC2', candidateDigest: 'f'.repeat(64) } },
    pass,
    closed,
  ]);
  expect(b.complete).toBe(false);
});
it('does not allow generic assistant decisions to prove owner approval', () => {
  const b = assessmentPacket([
    {
      runId: 'r',
      snapshots: [],
      events: [],
      corruptRecords: [],
      sources: [
        { id: 'request', text: 'Rotate the image' },
        { id: 'decision:1', text: 'Looks good' },
      ],
    },
  ]);
  expect(() =>
    validateChunk(b, 0, {
      complete: true,
      criteria: [
        {
          source: 'request',
          text: 'Rotate the image',
          verdict: 'met',
          proof: [{ source: 'decision:1', quote: 'Looks good' }],
        },
      ],
    }),
  ).toThrow();
});
it('separates a confirmed miss from missing requirement sources', () => {
  const b = packet([
    { ...pass, body: { ...pass.body, outcome: 'fail', proof: { observed: 'Retry lost' } } },
    closed,
  ]);
  expect(reconcileChunks(b, [{ complete: true, criteria: [] }])).toMatchObject({
    complete: true,
    criteria: [{ verdict: 'missed' }],
  });
});
it('invalidates unverified chunk responses even when a different chunk contains a valid pass', () => {
  const b = packet();
  expect(reconcileChunks(b, [{ ...response(b), complete: false }])).toMatchObject({
    complete: false,
    criteria: [{ verdict: 'unverified' }],
  });
});
it('rejects counting a single unrelated legacy observation twice', () => {
  const b = assessmentPacket([
    {
      runId: 'r',
      snapshots: [],
      events: [],
      corruptRecords: [],
      sources: [
        { id: 'request', text: 'Rotate and save' },
        { id: 'note:1', text: 'Rotation check observed 90 degrees' },
      ],
    },
  ]);
  const criteria = ['Rotate', 'save'].map((text) => ({
    text,
    source: 'request',
    verdict: 'met',
    proof: [{ source: 'note:1', check: 'Rotation check', quote: 'observed 90 degrees' }],
  }));
  expect(() => validateChunk(b, 0, { complete: true, criteria })).toThrow(/reused/);
});
it('keeps the archived inline request available to a legacy reviewer on all evidence chunks', () => {
  const req = { id: 'request', text: 'Preserve the selection' };
  const b = assessmentPacket([
    {
      runId: 'old',
      snapshots: [],
      events: [],
      corruptRecords: [],
      sources: [req, { id: 'note:1', text: 'x'.repeat(150000) }],
    },
  ]);
  expect(b.chunks.length).toBeGreaterThan(1);
  for (const chunk of b.chunks)
    expect(chunk.sources.some((s) => s.id === 'request' && s.text === req.text)).toBe(true);
});

it('marks archived snapshots without requirements as incomplete without reading current files', () => {
  const b = packet([], [{ id: 'old', digest: 'c'.repeat(64), body: { version: 1, dependencies: [] } }]);
  expect(b.complete).toBe(false);
  expect(b.criteria).toEqual([]);
});
it('distinguishes missing legacy requirements from a malformed persisted list', () => {
  expect(() => packet([], [{ ...snapshot, body: { requirements: null } }])).toThrow(/requirements/);
});
it('does not count a newer candidate or an absent snapshot as proof for an archived check', () => {
  const b = packet([pass, closed], [{ ...snapshot, id: 'replacement' }]);
  expect(() => validateChunk(b, 0, response(b))).toThrow();
});

it('uses revised high findings for assessment, including an empty final list', () => {
  const body = {stepIndex:1,attempt:1,candidateDigest};
  const findings = (kind, check) => ({kind,snapshotId:'s',body:{...body,findings:check?[{severity:'high',check}]:[]}});
  const events = [findings('initial_review','old'),findings('reconciliation','new')];
  expect(packet(events).open).toEqual(['new']);
  expect(packet([...events,findings('reconciliation',null)]).open).toEqual([]);
});

it('surfaces reconciled evidence to learning even when later records fill the tail', () => {
  const sources = [{id:'event:1',text:JSON.stringify({kind:'reconciliation',body:{findings:[]}})},
    {id:'event:2',text:'tail'}, {id:'event:3',text:'tail'}];
  expect(qualityExcerpts({packet:{sources}}).map(s=>s.id)).toContain('event:1');
});

it('gives reviewers a round\'s scope without the file list kept for the next round', () => {
  const scope = { kind: 'scope', snapshotId: 's', body: { reason: 'repairs', repairs: { sinceAttempt: 1, fullAttempt: 1 },
    inputs: [{ repository: 'app', baseCommit: 'd'.repeat(40), files: [['src/listed.js', 'e'.repeat(64)]] }] } };
  const text = JSON.stringify(packet([scope, pass, closed]));
  expect(text).toContain('sinceAttempt');
  expect(text).not.toContain('src/listed.js');
});

it('says which checks the owner deferred and which the run left for after it', () => {
  const words = (body) => packet([pass, { ...closed, body: { ...closed.body, ...body } }]).openChecks;
  expect(words({})).toBeNull();
  expect(words({ status: 'deferred', deferrals: ['AC1', 'AC2'] })).toBe('Owner deferred AC1, AC2');
  const unverified = [{ id: 'AC3', outcome: 'skip', reason: 'No printer' }];
  expect(words({ status: 'deferred', unverified })).toBe('Left for the owner after the run: AC3');
  expect(words({ status: 'deferred', deferrals: ['AC1'], unverified })).toBe('Owner deferred AC1. Left for the owner after the run: AC3');
});
