import { createHash } from 'node:crypto';
import { check, classifications, validateDraft } from '../../shared/workflow-improvements.mjs';
import { redactReviewText } from '../cli-naming-client.js';

export function readProgress(raw, manifest, total, ids) {
  const p = JSON.parse(raw);
  check(p && p.manifest === manifest, 'review manifest');
  check(Number.isSafeInteger(p.index) && p.index > 0 && p.index < total, 'review index');
  if (p.draft !== null) validateDraft(p.draft, ids, true);
  check(Array.isArray(p.findings) && p.findings.length <= ids.length, 'review findings');
  for (const f of p.findings) {
    check(f && ids.includes(f.id), 'review finding id');
    check(classifications.includes(f.label), 'review label');
    check(typeof f.quote === 'string' && f.quote.trim() && f.quote.length <= 500, 'review quote');
  }
  return p;
}

// Keep the reviewed definition and source revisions on every page. Chunk IDs include
// redacted content and original offsets. Feedback can change between calls.
export function reviewMaterial(evidence, batch, workflow, rubric) {
  const target = {
    revision: workflow.revision,
    steps: workflow.nodes.map(({ name, prompt }) => ({ name, prompt: redactReviewText(prompt) })),
  };
  const chunks = [];
  const records = batch.map((outcome) => {
    const packet = evidence.packet(outcome.id);
    const bundle = evidence.bundle(outcome.id);
    for (const chunk of bundle.chunks) chunks.push({ runId: outcome.id, ...chunk });
    const prompts = evidence.prompts(outcome.id);
    const steps = packet.steps.map(({ name, prompt }, i) => ({
      name,
      prompt,
      unchanged: workflow.nodes.some((n) => n.name === outcome.steps[i].name && n.prompt === prompts[i]),
    }));
    return {
      outcome,
      record: { id: packet.id, request: packet.request, steps },
      manifest: bundle.manifest,
      complete: bundle.complete,
    };
  });
  const manifest = createHash('sha256')
    .update(JSON.stringify([target, records, rubric]))
    .digest('hex');
  return { target, records, manifest, chunks };
}
export function reviewPage(evidence, batch, workflow, raw, context) {
  const { target, records, manifest, chunks } = reviewMaterial(evidence, batch, workflow, context.rubric);
  const base = { ...context, target, evidence: records };
  // Reserve fixed space for feedback so a later dismissal cannot move the cursor.
  const limit = 465000 - JSON.stringify({ ...base, feedback: [] }).length;
  check(JSON.stringify(context.feedback).length <= 45000, 'workflow feedback capacity');
  const pages = [];
  let size = 0;
  for (const chunk of chunks) {
    const n = JSON.stringify(chunk).length + 1;
    check(n <= limit, 'workflow review capacity');
    if (!pages.length || size + n > limit) {
      pages.push([]);
      size = 0;
    }
    pages.at(-1).push(chunk);
    size += n;
  }
  check(pages.length > 0, 'workflow chunks');
  const p =
    raw === null
      ? { index: 0, draft: null, findings: [], manifest }
      : readProgress(
          raw,
          manifest,
          pages.length,
          batch.map((r) => r.id),
        );
  const coverage = { manifest, index: p.index, total: pages.length };
  const input = { ...base, coverage, chunks: pages[p.index] };
  return { input, p };
}
