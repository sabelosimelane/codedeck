import { redactReviewText } from '../cli-naming-client.js';

// The former Review only protocol stored a marker without the revised list.
// Recognize its numbered Markdown format only when both archived notes agree.
function entries(content, heading, reviewer) {
  const sections = content
    .split(/^## /m)
    .slice(1)
    .filter((section) => section.split(/\r?\n/, 1)[0] === heading);
  if (sections.length !== 1) return [];
  const rows = sections[0]
    .split(/\r?\n/)
    .slice(1)
    .filter((line) => line.trim());
  const items = [];
  for (const line of rows) {
    const match =
      /^(\d+)\. \*\*(Critical|High|Medium|Low) (?:· [^*]+? · |— )([^*]+)\*\* `?([\w./-]+):(\d+)(?:[–-](\d+))?(?=[`, .])/.exec(
        line,
      );
    if (!match || Number(match[1]) !== items.length + 1) return [];
    const [, , level, title, file, start, end = start] = match;
    const check = reviewer ? /\*\*Falsifier\*\* — (.+)$/.exec(line)?.[1]?.trim() : null;
    if (
      !title.trim() ||
      title.length > 500 ||
      (reviewer && (!check || check.length > 500)) ||
      !Number.isSafeInteger(+start) ||
      !Number.isSafeInteger(+end) ||
      +start < 1 ||
      +end < +start ||
      file.startsWith('/') ||
      file.split('/').includes('..') ||
      redactReviewText(line) !== line
    )
      return [];
    const location = file + ':' + start + (end === start ? '' : '–' + end);
    if (location.length > 300) return [];
    items.push({
      file,
      start: +start,
      end: +end,
      finding: { severity: level.toLowerCase(), location, consequence: title.trim(), check },
    });
  }
  return items;
}

export function reportEvents(run, history, notes) {
  const { events } = history;
  if (
    run.status !== 'complete' ||
    run.definition?.closureCapability !== 'report-v1' ||
    history.corruptRecords.length
  )
    return events;
  const steps = run.definition.steps;
  const index = steps.findIndex((s) => s.reviewCapability);
  if (index < 0 || index === steps.length - 1 || steps.filter((s) => s.reviewCapability).length !== 1)
    return events;
  const step = run.steps[index];
  const related = events.filter(
    (e) => e.runId === run.id && e.body.stepIndex === index && e.body.attempt === step.attempt,
  );
  const marker = related.findLast((e) => e.kind === 'reconciliation');
  if (!marker || related.some((e) => e.kind === 'reconciliation' && Object.hasOwn(e.body, 'findings')))
    return events;
  const scope = related.findLast((e) => e.kind === 'scope');
  if (
    !scope ||
    !scope.body.independent ||
    scope.snapshotId !== marker.snapshotId ||
    scope.body.candidateDigest !== marker.body.candidateDigest
  )
    return events;
  const initial = related.findLast((e) => e.kind === 'initial_review');
  if (
    !initial ||
    initial.body.findings.length ||
    initial.snapshotId !== marker.snapshotId ||
    initial.body.candidateDigest !== marker.body.candidateDigest ||
    initial.body.pass !== step.iteration ||
    marker.body.pass !== step.iteration ||
    related.indexOf(initial) >= related.indexOf(marker)
  )
    return events;
  const review = notes.lastWritten(run.id, index);
  const report = notes.lastWritten(run.id, steps.length - 1);
  const last = run.steps.at(-1);
  if (
    !review ||
    review.attempt !== step.attempt ||
    review.pass !== step.iteration ||
    review.content
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => /^(?:RECONCILED|NO FINDINGS|FINDING)\b/.test(line))
      .join('\n') !==
      'RECONCILED ' + step.attempt ||
    !report ||
    report.attempt !== last.attempt ||
    report.pass !== last.iteration
  )
    return events;

  const findings = entries(review.content, 'Findings by impact', true);
  const reported = entries(report.content, 'Findings', false);
  if (!findings.length || findings.length !== reported.length) return events;
  // Reports can reorder findings. Require a unique one-to-one match by severity,
  // repository path and overlapping source lines, never just the same count.
  const used = new Set();
  for (const item of findings) {
    const matches = reported.filter(
      (other) =>
        other.file === item.file &&
        other.finding.severity === item.finding.severity &&
        other.start <= item.end &&
        item.start <= other.end,
    );
    if (matches.length !== 1 || used.has(matches[0])) return events;
    used.add(matches[0]);
  }
  return events.map((e) =>
    e === marker ? { ...e, body: { ...e.body, findings: findings.map((item) => item.finding) } } : e,
  );
}
