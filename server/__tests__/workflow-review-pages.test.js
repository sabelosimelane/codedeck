import { expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { readProgress } from '../pipelines/workflow-review-pages.js';
it('validates every stored checkpoint field and rejects a different manifest', () => {
  const id = randomUUID(),
    value = {
      manifest: 'a'.repeat(64),
      index: 1,
      draft: null,
      findings: [{ id, label: 'proofGap', quote: 'missing' }],
    };
  const read = (v) => readProgress(JSON.stringify(v), value.manifest, 2, [id]);
  expect(read(value)).toEqual(value);
  for (const [k, bad] of Object.entries({ manifest: 'b'.repeat(64), index: 2, draft: {}, findings: null })) {
    expect(() => read({ ...value, [k]: bad })).toThrow();
  }
  for (const field of ['id', 'label', 'quote'])
    expect(() => read({ ...value, findings: [{ ...value.findings[0], [field]: null }] })).toThrow();
});

it('does not move page boundaries after new proposal feedback', async () => {
  const { reviewPage } = await import('../pipelines/workflow-review-pages.js');
  const id = randomUUID();
  const evidence = {
    packet: () => ({ request: 'test', steps: [] }),
    prompts: () => [],
    bundle: () => ({
      manifest: 'b'.repeat(64),
      complete: true,
      chunks: Array.from({ length: 8 }, (_, i) => ({ id: i, text: 'x'.repeat(84000) })),
    }),
  };
  const page = (feedback) =>
    reviewPage(evidence, [{ id }], { revision: 1, nodes: [] }, null, { rubric: 'check', feedback });
  expect(page(['a'.repeat(15000)]).input.chunks.map((c) => c.id)).toEqual(
    page([]).input.chunks.map((c) => c.id),
  );
});

it('rejects invalid job metadata instead of reporting success', async () => {
  const { assessmentFor } = await import('../pipelines/workflow-learning.js');
  const job = {
    status: 'done',
    next_at: '2026-11-19T00:00:00.000Z',
    attempts: 1,
    disposition: null,
    progress: null,
    proposal: null,
    proposalStatus: null,
  };
  expect(assessmentFor(job, true).status).toBe('assessed');
  for (const [key, value] of Object.entries({
    status: 'unknown',
    next_at: 'bad',
    attempts: -1,
    disposition: 'unknown',
    progress: '{}',
    proposal: 1,
    proposalStatus: 'unknown',
  }))
    expect(() => assessmentFor({ ...job, [key]: value }, true), key).toThrow();
});
