import { isUuid } from '../../shared/pipeline-definitions.mjs';
import { PREVIOUS_BUG_FIX_PROMPTS, PREVIOUS_VERIFICATION_PROMPTS, VERIFICATION_NOTE_PROMPTS } from '../../shared/workflow-templates.mjs';
import { checksAlone } from './run-progress.js';
import { REVIEW_CAPABILITIES } from './review-scope.js';
import { repairFindings } from './repair-evidence.js';
import { repairImpacts } from './repair-impact.js';

export class InvalidVerificationEvidence extends Error {
  constructor(id, stepIndex, attempt, cause) {
    const detail = 'Invalid verifier evidence in run ' + id + ', step ' + (stepIndex + 1) + ', attempt ' + attempt + '.';
    super(detail + ' ' + cause.message, { cause });
    this.detail = detail;
  }
}

const verificationPrompts = new Set([
  ...VERIFICATION_NOTE_PROMPTS,
  PREVIOUS_BUG_FIX_PROMPTS.Test,
  PREVIOUS_VERIFICATION_PROMPTS.unphasedBugFix,
]);

function isVerifier(definition, step, index) {
  const field = 'verification requests: steps[' + index + '].';
  if (!['setup', 'node'].includes(step?.kind)) throw new TypeError(field + 'kind is invalid');
  if (typeof step.name !== 'string' || !step.name.trim()) throw new TypeError(field + 'name is required');
  if (typeof step.role !== 'string') throw new TypeError(field + 'role must be a string');
  if (typeof step.prompt !== 'string' || !step.prompt.trim()) throw new TypeError(field + 'prompt is required');
  if (Object.hasOwn(step, 'testCapability') && step.testCapability !== 'test-v1') {
    throw new TypeError(field + 'testCapability is invalid');
  }
  if (Object.hasOwn(step, 'reviewCapability') && !REVIEW_CAPABILITIES.includes(step.reviewCapability)) {
    throw new TypeError(field + 'reviewCapability is invalid');
  }
  // Follow the run engine's pinned verification protocol. Old custom Verify steps
  // may predate both the capability and the Tester role.
  return step.kind === 'node' && (checksAlone(definition, step) || step.testCapability === 'test-v1'
    || ['Tester', 'Reviewer', 'Verifier'].includes(step.role) || verificationPrompts.has(step.prompt)
    || (!Object.hasOwn(definition, 'closureCapability') && !step.role && step.name === 'Verify'));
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
    return !marker && /^\s*(?:REPAIR(?:_ORIGIN)?|IMPACT)(?:\s|$)/.test(line);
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
  const evidence = lines.map(line => line.trimStart()).join('\n');
  const findings = repairFindings(evidence, attempt);
  const origins = originsFor(lines, findings, attempt);
  const impacts = findings.length ? repairImpacts(evidence, attempt) : new Map();
  return { findings, origins, impacts };
}

// Locations may be prose, multiple files, URLs or absolute paths. Project
// only a single relative filename, never the original text or the reason.
function fileOf(location) {
  const file = location.replace(/^\.\//, '')
    .replace(/(?::[1-9]\d*(?::[1-9]\d*|-[1-9]\d*)?|#L[1-9]\d*(?:-L[1-9]\d*)?)$/, '');
  return file.split('/').every(part => /^[\p{L}\p{N}._@+-]+$/u.test(part) && part !== '.' && part !== '..')
    ? file : null;
}

/**
 * Read the history, including superseded verification attempts. The note store validates
 * every persisted field on hydration. A changed explanation or copied line is not a new
 * request. A single check can affect multiple files, so only project an unambiguous path.
 */
export function verifierRepairs(run, noteStore) {
  if (!isUuid(run?.id)) throw new TypeError('verification requests: runId must be a UUID');
  const { definition } = run;
  if (!Array.isArray(definition?.steps) || !definition.steps.length) {
    throw new TypeError('verification requests: definition.steps is required');
  }
  if (Object.hasOwn(definition, 'closureCapability')
    && !['delivery-v1', 'report-v1', 'planning-v1'].includes(definition.closureCapability)) {
    throw new TypeError('verification requests: closureCapability is invalid');
  }
  if (typeof noteStore?.list !== 'function') throw new TypeError('verification requests: noteStore.list is required');

  const verifiers = definition.steps.map((step, index) => isVerifier(definition, step, index));
  const requests = new Map();
  const limit = 100;
  for (let offset = 0; ; offset += limit) {
    const notes = noteStore.list(run.id, { offset, limit, direction: 'asc' });
    for (const note of notes) {
      const { stepIndex, attempt, content, createdAt } = note;
      const step = definition.steps[stepIndex];
      if (note.runId !== run.id) throw new Error('verification note ' + note.id + ' runId differs from its run');
      if (!step) throw new Error('verification note ' + note.id + ' stepIndex is missing from the pinned steps');
      if (note.stepName !== step.name) throw new Error('verification note ' + note.id + ' stepName differs from its pinned step');
      if (note.status !== 'written' || !verifiers[stepIndex]) continue;
      let findings, impacts, origins;
      try {
        ({ findings, impacts, origins } = repairRecords(content, attempt));
      } catch (error) {
        throw new InvalidVerificationEvidence(run.id, stepIndex, attempt, error);
      }
      for (const finding of findings) {
        const [checkId, rawLocation] = finding.split(' | ', 2);
        const location = fileOf(rawLocation);
        const key = JSON.stringify([stepIndex, attempt, checkId]);
        const previous = requests.get(key);
        requests.set(key, {
          stepIndex, attempt, checkId,
          location: previous && previous.location !== location ? null : location,
          createdAt: previous?.createdAt ?? createdAt,
          impact: impacts.get(checkId) ?? previous?.impact ?? null,
          originals: [...new Set([...(previous?.originals ?? []), ...(origins.get(checkId) ?? [])])],
        });
      }
    }
    if (notes.length < limit) return [...requests.values()];
  }
}
