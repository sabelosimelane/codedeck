import { expect, it } from 'vitest';
import { reportQuality } from '../pipelines/report-quality.js';
import { summarizeRunQuality } from '../pipelines/quality-service.js';

function fixture() {
  const run = {
    id: 'review',
    status: 'complete',
    taskId: null,
    definition: { closureCapability: 'report-v1', steps: [{ reviewCapability: 'independent' }, {}] },
    steps: [
      { attempt: 2, iteration: 1 },
      { attempt: 1, iteration: 1 },
    ],
  };
  const event = (kind, extra) => ({
    runId: run.id,
    snapshotId: 's',
    kind,
    body: { version: 1, stepIndex: 0, attempt: 2, pass: 1, candidateDigest: 'a'.repeat(64), ...extra },
  });
  const history = {
    snapshots: [],
    corruptRecords: [],
    events: [
      event('scope', { independent: true, stepName: 'Review' }),
      event('initial_review', { findings: [] }),
      event('reconciliation', {}),
    ],
  };
  const review = {
    attempt: 2,
    pass: 1,
    content: [
      'RECONCILED 2',
      '## Findings by impact',
      '1. **High · A01 · Save loses data.** src/save.js:12–17 misses a write. **Falsifier** — Save and reload.',
      '2. **Medium · A02 · Retry duplicates.** src/retry.js:5 sends twice. **Falsifier** — Retry once.',
      '## Scope',
    ].join('\n'),
  };
  const report = {
    attempt: 1,
    pass: 1,
    content: [
      'One high finding',
      '## Findings',
      '1. **Medium — Retry issue.** src/retry.js:5 sends twice.',
      '2. **High — Save issue.** `src/save.js:14` loses a write.',
      '## Other checks',
    ].join('\n'),
  };
  const store = { readRunHistory: () => history, lastWritten: (_, i) => [review, report][i] };
  return {
    run,
    history,
    review,
    report,
    score: () => reportQuality(run, history, store),
    summary: () => summarizeRunQuality({ run, qualityStore: store }),
  };
}

it('uses independently corroborated legacy findings in both views without changing the journal', async () => {
  const f = fixture();
  const original = structuredClone(f.history);
  expect(f.score()).toEqual({ quality: 'verified', issue: null, findings: 1 });
  expect((await f.summary()).review.steps[0].findings).toEqual([
    {
      severity: 'high',
      location: 'src/save.js:12–17',
      consequence: 'Save loses data.',
      check: 'Save and reload.',
    },
    {
      severity: 'medium',
      location: 'src/retry.js:5',
      consequence: 'Retry duplicates.',
      check: 'Retry once.',
    },
  ]);
  expect(f.history).toEqual(original);
});

it('keeps disagreement visible when the evidence is stale, incomplete, ambiguous or explicitly superseded', () => {
  for (const mutate of [
    (f) => f.review.attempt++,
    (f) => f.review.pass++,
    (f) => f.report.pass++,
    (f) => (f.review.content = f.review.content.replace('RECONCILED 2', 'RECONCILED 1')),
    (f) => (f.review.content = f.review.content.replace('Falsifier', 'Unclear')),
    (f) => (f.report.content = f.report.content.replace('14', '99')),
    (f) => (f.report.content = f.report.content.replace('Medium', 'Low')),
    (f) => (f.report.content = f.report.content.replace('src/retry', 'src/save')),
    (f) => (f.report.content = f.report.content.replace('2. **', '3. **')),
    (f) => (f.report.content = f.report.content.replace('One high', 'Two high')),
    (f) => (f.history.events[2].body.findings = []),
    (f) => (f.history.events[1].body.candidateDigest = 'b'.repeat(64)),
    (f) => (f.history.events[2].snapshotId = 'other'),
    (f) => f.history.events[1].body.findings.push({ severity: 'medium' }),
  ]) {
    const f = fixture();
    mutate(f);
    expect(f.score().quality, mutate.toString()).toBe('risk');
  }
});

it('rejects an unpinned scope, contradictory records and duplicate source matches', () => {
  for (const mutate of [
    (f) => (f.history.events[0].body.candidateDigest = 'b'.repeat(64)),
    (f) => f.history.events[0].body.attempt++,
    (f) => (f.review.content += '\nNO FINDINGS'),
    (f) => (f.review.content += '\nFINDING medium | src/x | missing detail | verify'),
    (f) => (f.review.content += '\nRECONCILED 3'),
    (f) => (f.review.content = f.review.content.replace('Retry duplicates.', ' ')),
    (f) => (f.review.content = f.review.content.replace('src/save.js:12–17', 'src/save.js:18–12')),
    (f) =>
      (f.report.content = f.report.content
        .replace('Medium —', 'High —')
        .replace('src/retry.js:5', 'src/save.js:12')),
    (f) => (f.review.content = f.review.content.replace('Save and reload.', 'x'.repeat(501))),
  ]) {
    const f = fixture();
    mutate(f);
    expect(f.score().quality, mutate.toString()).toBe('risk');
  }
});
