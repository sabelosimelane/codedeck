import { it, expect } from 'vitest';
import { reportQuality } from '../pipelines/report-quality.js';

const run = {
  id: 'report',
  definition: { closureCapability: 'report-v1', steps: [{ reviewCapability: 'independent' }, {}] },
  steps: [{ attempt: 2 }, { attempt: 1 }],
};
const event = {
  kind: 'reconciliation',
  body: {
    attempt: 2,
    stepIndex: 0,
    candidateDigest: 'abc',
    findings: [{ severity: 'critical' }, { severity: 'high' }, { severity: 'low' }],
  },
};
const score = (content, events = [event], corruptRecords = [], attempt = 1) =>
  reportQuality(
    run,
    { events, corruptRecords },
    { lastWritten: () => (content === null ? null : { content, attempt }) },
  );
it('credits delivery and separates severe findings from workflow failure', () => {
  expect(score('Retained one high and one critical issue')).toEqual({
    quality: 'verified',
    issue: null,
    findings: 2,
  });
  expect(score('No findings', [{ ...event, body: { ...event.body, findings: [] } }]).quality).toBe(
    'verified',
  );
});
it('compares explicit prose against the latest structured findings including legacy reconciliation markers', () => {
  const initial = { kind: 'initial_review', body: { ...event.body, findings: [] } };
  const marker = { kind: 'reconciliation', body: { stepIndex: 0, attempt: 2, candidateDigest: 'abc' } };
  expect(
    score('I recommend resolving the four high-severity findings before release.', [initial, marker]),
  ).toMatchObject({ quality: 'risk', issue: expect.stringMatching(/disagree/i) });
  expect(score('No findings', [initial, event]).quality).toBe('risk');
  expect(score('2 high findings').quality).toBe('risk');
  expect(score('1 high finding', [initial, event]).quality).toBe('verified');
});
it('requires a current delivered report and matching review evidence', () => {
  for (const result of [
    score('review', []),
    score(null),
    score(' '),
    score('report', [event], [], 2),
    score('report', [event], [{}]),
    score('report', [{ ...event, body: { ...event.body, attempt: 1 } }]),
  ])
    expect(result.quality).toBe('risk');
});
it('compares the combined findings from multiple required review steps', () => {
  const other = { ...event, body: { ...event.body, stepIndex: 1 } };
  const combined = {
    ...run,
    definition: { ...run.definition, steps: [{ reviewCapability: 'independent' }, ...run.definition.steps] },
    steps: [{ attempt: 2 }, ...run.steps],
  };
  const history = { events: [event, other], corruptRecords: [] };
  const read = (content) =>
    reportQuality(combined, history, { lastWritten: () => ({ attempt: 1, content }) });
  expect(read('One high finding')).toMatchObject({ quality: 'risk', findings: 4 });
  expect(read('Two high findings')).toMatchObject({ quality: 'verified', findings: 4 });
});
