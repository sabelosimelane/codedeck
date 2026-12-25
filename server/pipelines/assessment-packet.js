import { describeOpenChecks } from '../../shared/closure-evidence.mjs';

import { effectiveReviewEvents, reviewCheckId } from './review-findings.js';
import { createHash } from 'node:crypto';
import { redactReviewText } from '../cli-naming-client.js';
import { isActualCriterion } from '../../shared/scoring/team.mjs';

const hash = (value) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const valid = (condition, field) => {
  if (!condition) throw new TypeError('Invalid assessment ' + field);
};
const text = (x) => typeof x === 'string' && x.trim().length > 0;
const negative = /\b(?:needs[ _-]+fixes|not ready for release|verdict\s*[:—-]\s*fail(?:ed)?|REPAIR \d+)\b/i;

// Split redacted records, never raw input. Each fragment retains its original source ID and offset.
function partition(sources, criteria) {
  const chunks = [];
  let group = [],
    size = 0;
  function flush() {
    if (!group.length) return;
    const ids = criteria.filter((c) => group.some((s) => s.id === c.source)).map((c) => c.id);
    const request = sources[0];
    if (
      !criteria.length &&
      chunks.length &&
      group[0].id !== 'request' &&
      JSON.stringify(request).length <= 8000
    )
      group.unshift({ ...request, offset: 0 });
    chunks.push({ id: hash(group), criteria: ids, sources: group });
    group = [];
    size = 0;
  }
  for (const [position, source] of sources.entries()) {
    if (source.id.startsWith('requirement:')) {
      const adjacent = sources[position + 1];
      if (adjacent && size + JSON.stringify([source, adjacent]).length + 128 > 90000) flush();
    }
    if (
      source.id.startsWith('requirement:') &&
      group.filter((s) => s.id.startsWith('requirement:')).length >= 16
    )
      flush();
    for (let offset = 0; offset < source.text.length; offset += 12000) {
      const fragment = { id: source.id, offset, text: source.text.slice(offset, offset + 12000) };
      const length = JSON.stringify(fragment).length + 1;
      if (size + length > 90000) flush();
      group.push(fragment);
      size += length;
    }
  }
  flush();
  return chunks;
}

// Preserve the first formulation and flag changed obligations for adjudication.
export function requirementIndex(snapshots) {
  const index = new Map();
  for (const snapshot of snapshots) {
    if (!Object.hasOwn(snapshot.body, 'requirements')) continue;
    valid(Array.isArray(snapshot.body.requirements), 'snapshot requirements');
    for (const item of snapshot.body.requirements) {
      valid(
        text(item.id) && text(item.excerpt) && ['required', 'optional'].includes(item.applicability),
        'requirement',
      );
      if (item.applicability === 'required' && isActualCriterion(item.excerpt) && !index.has(item.id))
        index.set(item.id, {
          id: item.id,
          source: 'requirement:' + (index.size + 1),
          text: redactReviewText(item.excerpt),
        });
    }
  }
  const counts = new Map();
  for (const { text } of index.values()) counts.set(text, (counts.get(text) ?? 0) + 1);
  for (const item of index.values()) {
    item.excerpt = item.text;
    if (counts.get(item.text) > 1) item.text = item.id + ' · ' + item.text;
  }
  return index;
}

export function assessmentPacket(histories) {
  valid(Array.isArray(histories) && histories.length, 'history');
  const requirements = requirementIndex(histories.flatMap((h) => h.snapshots));
  const open = new Set();
  const sources = [],
    checks = new Map(),
    context = [],
    ids = new Set();
  let signal = 0,
    event = 0,
    incomplete = false,
    contrary = false;
  function add(id, value) {
    valid(text(value) && !ids.has(id), 'source ' + id);
    const source = { id, text: redactReviewText(value) };
    ids.add(id);
    sources.push(source);
    return source;
  }
  const last = histories.at(-1);
  const final = last.snapshots.at(-1);
  const structured = histories.some((h) => h.snapshots.length);
  const request = add('request', last.sources.find((s) => s.id === 'request')?.text);
  for (const item of requirements.values()) add(item.source, item.text);
  const closure = last.events.findLast((record) => record.kind === 'closure');
  for (const history of histories) {
    const { runId, snapshots, events, corruptRecords } = history;
    if (corruptRecords.length) incomplete = true;
    for (const snapshot of snapshots) {
      const body = snapshot.body;
      context.push(
        add(
          'event:' + ++event,
          JSON.stringify({
            runId,
            snapshot: snapshot.digest,
            decisions: body.decisions,
            dependencies: body.dependencies,
            coverage: body.coverage,
            diff: body.diff,
          }),
        ),
      );
      if (!Object.hasOwn(body, 'requirements')) {
        incomplete = true;
        continue;
      }
      for (const item of body.requirements) {
        const original = requirements.get(item.id);
        if (original && original.excerpt !== redactReviewText(item.excerpt)) {
          incomplete = true;
          context.push(add('event:' + ++event, JSON.stringify({ runId, changedRequirement: item })));
        }
      }
    }
    const reviews = effectiveReviewEvents(events);
    for (const record of events) {
      const { kind, body, snapshotId } = record;
      const observation = kind === 'check' && body.protocol === 'test-v1' ? body.proof.observed : null;
      const source = add(
        'event:' + ++event,
        (observation ? observation + '\n' : '') + JSON.stringify({ runId, kind, snapshotId, body: kind === 'scope' ? { ...body, inputs: undefined } : body }),
      );
      if (kind === 'finding' && ['critical', 'high'].includes(body.severity))
        open.add(body.findingKey ?? body.key ?? body.checkId ?? record.id);
      if (reviews.has(record))
        body.findings.forEach((finding, i) => {
          if (['critical', 'high'].includes(finding.severity))
            open.add(reviewCheckId(body, i));
        });
      if (kind === 'check' && text(body.checkId)) {
        if (['fail', 'failed'].includes(body.outcome)) open.add(body.checkId);
        if (
          body.protocol === 'test-v1' &&
          body.outcome === 'pass' &&
          history === last &&
          snapshotId === final?.id &&
          body.candidateDigest === closure?.body.candidateDigest &&
          body.snapshotDigest === final.digest
        )
          open.delete(body.checkId);
        const list = checks.get(body.checkId) ?? [];
        list.push({ source, body, snapshotId, runId });
        checks.set(body.checkId, list);
      } else context.push(source);
    }
    for (const record of history.sources) {
      if (record.id === 'request' && history === last) continue;
      const source = add(record.id === 'request' ? 'signal:' + ++signal : record.id, record.text);
      context.push(source);
      if (!source.id.startsWith('note:')) continue;
      for (const line of source.text.matchAll(/[^\n]+/g)) {
        if (!negative.test(line[0])) continue;
        contrary = true;
        context.push(add('signal:' + ++signal, source.id + ' offset ' + line.index + ' ' + line[0]));
      }
    }
  }
  const criteria = [...requirements.values()];
  const delivery = closure?.body;
  const verified =
    delivery?.stage === 'completion' && delivery.status === 'verified' && closure.snapshotId === final?.id;
  const complete =
    !incomplete &&
    [...open].every((id) => criteria.some((c) => c.id === id)) &&
    (structured
      ? final?.body.coverage?.status === 'complete' && !!criteria.length
      : isActualCriterion(request.text));
  const ordered = [request, ...context];
  for (const c of criteria) {
    const list = checks.get(c.id) ?? [];
    ordered.push(
      ...list.slice(0, -1).map((e) => e.source),
      sources.find((s) => s.id === c.source),
    );
    if (list.length) ordered.push(list.at(-1).source);
    checks.delete(c.id);
    const latest = list.at(-1);
    if (
      !latest ||
      latest.runId !== last.runId ||
      latest.snapshotId !== final?.id ||
      latest.body.snapshotDigest !== final?.digest ||
      latest.body.protocol !== 'test-v1' ||
      latest.body.candidateDigest !== delivery?.candidateDigest
    )
      continue;
    const { outcome, proof } = latest.body;
    if ((outcome === 'pass' && verified && !open.has(c.id)) || outcome === 'fail') {
      c.verdict = outcome === 'pass' ? 'met' : 'missed';
      c.proof = { source: latest.source.id, quote: redactReviewText(proof.observed) };
    }
  }
  for (const list of checks.values()) ordered.push(...list.map((e) => e.source));
  const chunks = partition(ordered, criteria);
  return {
    sources,
    criteria,
    structured,
    complete,
    contrary,
    chunks,
    manifest: hash(chunks.map((c) => c.id)),
    open: [...open],
    candidate: delivery?.candidateDigest ?? null,
    openChecks: describeOpenChecks(delivery ?? {}),
  };
}

export function validateChunk(packet, index, result) {
  const chunk = packet.chunks[index];
  valid(
    chunk &&
      typeof result?.complete === 'boolean' &&
      Array.isArray(result.criteria) &&
      result.criteria.length <= 64,
    'response',
  );
  const cited = (id, quote) =>
    text(quote) && quote.length <= 2000 && chunk.sources.some((s) => s.id === id && s.text.includes(quote));
  const seen = new Set(),
    observations = new Set();
  for (const c of result.criteria) {
    valid(
      c &&
        Object.keys(c).length === 4 &&
        cited(c.source, c.text) &&
        !seen.has(c.text) &&
        isActualCriterion(c.text) &&
        ['met', 'missed', 'unverified'].includes(c.verdict) &&
        Array.isArray(c.proof) &&
        c.proof.length <= 8 &&
        (c.verdict === 'unverified' || c.proof.length),
      'criterion',
    );
    seen.add(c.text);
    const expected = packet.criteria.find((item) => item.source === c.source && item.text === c.text);
    if (packet.structured) valid(expected, 'requirement source');
    else valid(c.source === 'request' || c.source.startsWith('answer:'), 'request');
    for (const ref of c.proof) {
      valid(ref && cited(ref.source, ref.quote), 'citation');
      if (c.verdict === 'met' && !packet.structured) {
        const key = JSON.stringify([ref.source, ref.check, ref.quote]);
        valid(!observations.has(key), 'reused legacy observation');
        observations.add(key);
      }
      if (c.verdict === 'met')
        valid(
          !/^(?:(?:all )?(?:checks|tests|suites?) )?(?:passed?|ok|green|complete|success)[.!]?$/i.test(
            ref.quote.trim(),
          ) && !/\b(?:failed|needs fixes|not verified)\b/i.test(ref.quote),
          'positive observation',
        );
      if (packet.structured) {
        valid(
          Object.keys(ref).length === 2 &&
            expected.verdict === c.verdict &&
            expected.proof.source === ref.source &&
            expected.proof.quote === ref.quote,
          'candidate proof',
        );
      } else if (ref.source.startsWith('note:')) {
        valid(
          Object.keys(ref).length === 3 &&
            cited(ref.source, ref.check) &&
            !ref.check.includes(ref.quote) &&
            !ref.quote.includes(ref.check),
          'note check',
        );
      } else
        valid(
          Object.keys(ref).length === 2 &&
            (ref.source.startsWith('answer:') ||
              (c.verdict === 'missed' && ref.source.startsWith('review:'))),
          'owner proof',
        );
    }
  }
  return { complete: result.complete, criteria: result.criteria };
}

export function reconcileChunks(packet, responses) {
  const all = responses.length === packet.chunks.length && responses.every((r) => r.complete);
  const records = new Map();
  for (const c of responses.flatMap((r) => r.criteria)) {
    const previous = records.get(c.text);
    if (!previous || c.verdict === 'missed' || (previous.verdict === 'unverified' && c.verdict === 'met'))
      records.set(c.text, c);
  }
  const criteria = packet.structured
    ? packet.criteria.map(({ text, source, verdict, proof }) => {
        if (verdict === 'missed') return { text, source, verdict, proof: [proof] };
        return records.get(text) ?? { text, source, verdict: 'unverified', proof: [] };
      })
    : [...records.values()];
  const complete = all && packet.complete && criteria.length > 0;
  return {
    complete,
    criteria: criteria.map((c) =>
      c.verdict === 'met' && (!all || (!packet.structured && packet.contrary))
        ? { ...c, verdict: 'unverified', proof: [] }
        : c,
    ),
  };
}
