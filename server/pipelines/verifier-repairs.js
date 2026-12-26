import { isUuid } from '../../shared/pipeline-definitions.mjs';
import { PREVIOUS_BUG_FIX_PROMPTS, PREVIOUS_VERIFICATION_PROMPTS, VERIFICATION_NOTE_PROMPTS } from '../../shared/workflow-templates.mjs';
import { repairFindings } from './repair-evidence.js';
import { checksAlone } from './run-progress.js';

const legacyPrompts = new Set([
  ...VERIFICATION_NOTE_PROMPTS, PREVIOUS_BUG_FIX_PROMPTS.Test, PREVIOUS_VERIFICATION_PROMPTS.unphasedBugFix,
]);

function requestsRepairs(definition, step) {
  return step.kind === 'node' && (
    checksAlone(definition, step) || step.testCapability === 'test-v1'
    || ['Tester', 'Reviewer', 'Verifier'].includes(step.role) || legacyPrompts.has(step.prompt)
  );
}

// Code samples and quotations in a handoff are not requests. Preserve the
// original record spacing for repairFindings' per-field validation.
function records(content) {
  let fence = null;
  return content.split(/\r?\n/).filter(line => {
    const marker = /^\s*(`{3,}|~{3,})(.*)$/.exec(line);
    if (fence) {
      if (marker && marker[1].startsWith(fence) && !marker[2].trim()) fence = null;
      return false;
    }
    if (marker) fence = marker[1];
    return !marker && /^\s*REPAIR(?:_ORIGIN)?(?:\s|$)/.test(line);
  });
}

function originsFor(lines, findings, attempt) {
  const ids = new Set(findings.map(finding => finding.split(' | ', 1)[0]));
  const origins = new Map();
  for (const line of lines) {
    if (!line.trimStart().startsWith('REPAIR_ORIGIN')) continue;
    const match = /^REPAIR_ORIGIN ([1-9]\d*) (\S+) ([^/\s]+)\/(P[1-9]\d*)$/.exec(line.trimStart());
    if (!match || !Number.isSafeInteger(Number(match[1])) || Number(match[1]) > attempt || !isUuid(match[3])) {
      throw new Error('REPAIR_ORIGIN requires an attempt, check ID and board UUID/piece ID');
    }
    if (Number(match[1]) < attempt) continue;
    const [, , id, boardId, pieceId] = match;
    if (!ids.has(id)) throw new Error('REPAIR_ORIGIN requires a matching current REPAIR ID');
    if (!origins.has(id)) origins.set(id, new Set());
    origins.get(id).add(boardId.toLowerCase() + '/' + pieceId);
  }
  return origins;
}

export function repairRecords(content, attempt) {
  const lines = records(content);
  const findings = repairFindings(lines.join('\n'), attempt);
  const origins = originsFor(lines, findings, attempt);
  return { findings, origins };
}

// Locations may be prose, multiple files, URLs or absolute paths. Project
// only a single relative filename, never the original text or the reason.
function fileOf(location) {
  const file = location.replace(/^\.\//, '')
    .replace(/(?::[1-9]\d*(?::[1-9]\d*|-[1-9]\d*)?|#L[1-9]\d*(?:-L[1-9]\d*)?)$/, '');
  return file.split('/').every(part => /^[\p{L}\p{N}._@+-]+$/u.test(part) && part !== '.' && part !== '..')
    ? file : null;
}

// runStore.get and noteStore.list validate the pinned definition and every
// note field. Read the full journal, since the file is overwritten on a pass.
// A FINDING or failed PROOF may mirror a REPAIR or be withdrawn during review.
// Only a REPAIR requests work from the developer.
export function verifierRepairs(run, noteStore) {
  if (!isUuid(run?.id)) throw new TypeError('Verifier repairs require a valid runId');
  if (!Array.isArray(run.definition?.steps)) throw new TypeError('Verifier repairs require pinned steps');
  if (typeof noteStore?.list !== 'function') throw new TypeError('Verifier repairs require noteStore.list');
  const requests = new Map();
  const limit = 100;
  for (let offset = 0; ; offset += limit) {
    const notes = noteStore.list(run.id, { direction: 'asc', offset, limit });
    for (const { stepIndex, attempt, pass, status, content, createdAt } of notes) {
      const step = run.definition.steps[stepIndex];
      if (!step) throw new Error(`Verifier note stepIndex ${stepIndex} is missing from run ${run.id}`);
      if (status !== 'written' || !requestsRepairs(run.definition, step)) continue;
      const { findings, origins } = repairRecords(content, attempt);
      for (const finding of findings) {
        const [findingId, location] = finding.split(' | ', 2);
        const path = fileOf(location);
        const key = [stepIndex, attempt, findingId].join(':');
        if (!requests.has(key)) requests.set(key, { stepIndex, attempt, pass, findingId, path, createdAt });
        const row = requests.get(key);
        if (row.path !== path) row.path = null;
        if (origins.has(findingId)) row.originals = [...new Set([...(row.originals ?? []), ...origins.get(findingId)])];
      }
    }
    if (notes.length < limit) return [...requests.values()];
  }
}
