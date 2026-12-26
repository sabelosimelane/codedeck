import { createHash } from 'node:crypto';
import { demand, isObject } from '../guard.js';
import { Refused } from './errors.js';
import { PATTERNS } from './rows.js';

export const classifications = ['implementation', 'missing', 'integration', 'specification', 'verification',
  'infrastructure', 'baseline', 'unresolved'];
const nonblank = value => typeof value === 'string' && value.trim().length > 0 && !value.includes('\0');
const validReason = value => nonblank(value) && value.length <= 1000;

// The member command and the board enforce the same choice. Only the board
// knows who authenticated, and whether a cited piece actually merged.
export function repairProblem(input) {
  const { classification, reason, checkId, repairs, findings } = input;
  if (findings !== undefined) {
    if (repairs !== undefined) return 'findings and repairs cannot be combined';
    if (!classifications.includes(classification)) return 'findings require an explicit classification';
    if (classification === 'implementation' && !findings.every(item => item.originalIds.length)) {
      return 'implementation findings require a proven origin for every location';
    }
    if (!validReason(reason)) return 'reason requires 1 to 1000 nonblank characters';
  } else if (repairs !== undefined) {
    if (!Array.isArray(repairs) || !repairs.length || new Set(repairs).size !== repairs.length) return 'repairs must be distinct';
    if (classification !== undefined && !['implementation', 'integration'].includes(classification)) {
      return 'repairs require implementation or integration classification';
    }
    if (reason !== undefined && !validReason(reason)) return 'reason requires 1 to 1000 nonblank characters';
  } else {
    if (!classifications.includes(classification) || classification === 'implementation') {
      return 'Use --repairs P1,P2 for known origins or --classification missing|integration|specification|verification|infrastructure|baseline|unresolved --reason "<evidence>"';
    }
    if (!validReason(reason)) return 'reason requires 1 to 1000 nonblank characters';
  }
  if (checkId !== undefined && !(typeof checkId === 'string' && PATTERNS.unit.test(checkId) && input.covers.includes(checkId))) {
    return 'checkId must be a covered unit';
  }
  return null;
}

export const hasAttribution = input => ['premise', 'repairs', 'findings', 'classification', 'reason', 'checkId'].some(field => Object.hasOwn(input, field));

export function reporterAttribution(input) {
  const problem = repairProblem(input);
  if (problem) throw new Refused(problem);
  // A linked repair already has a required goal. Keep older reporter commands
  // that send explicit origins valid, even across a coordinator restart.
  const reason = input.reason ?? input.goal.trim().slice(0, 1000);
  if (!validReason(reason)) throw new Refused('A linked repair needs evidence in --goal or --reason');
  return { classification: input.classification ?? 'implementation', reason, checkId: input.checkId ?? null };
}

export function failedCheckAttribution(check) {
  demand(isObject(check) && check.passed === false, 'repair requires a failed final check');
  demand(nonblank(check.command), 'failed final check requires command');
  demand(nonblank(check.ended), 'failed final check requires exit evidence');
  demand(typeof check.output === 'string', 'failed final check requires text output, which may be empty');
  // No developer is implicated by the mere failure of an integrated check.
  return {
    classification: 'unresolved', checkId: createHash('sha256').update(check.command).digest('hex'),
    reason: (check.ended + '\n' + check.output.replaceAll('\0', '')).trim().slice(0, 1000),
  };
}

export function eventData(event) {
  try {
    return JSON.parse(event.detail);
  } catch {
    throw new Error(`events row ${event.id}: ${event.kind} detail must be JSON`);
  }
}

export function readAttribution(event, units, originals, findings) {
  const detail = eventData(event);
  const value = findings ? detail.attribution : detail;
  const label = `events row ${event.id}: repair attribution`;
  demand(isObject(value) && Object.keys(value).length === 3, label + ' must contain exactly three fields');
  const { classification, reason, checkId } = value;
  const consistent = findings
    ? classification !== 'implementation' || findings.every(item => item.originalIds.length)
    : originals.length ? ['implementation', 'integration'].includes(classification) : classification !== 'implementation';
  demand(classifications.includes(classification) && consistent, label + ' classification must agree with the cited origins');
  demand(validReason(reason), label + ' requires a nonblank reason up to 1000 characters');
  if (event.actor === 'service') {
    demand(classification === 'unresolved' && typeof checkId === 'string' && PATTERNS.sha256.test(checkId),
      label + ' requires an unresolved failed check and check fingerprint');
  } else {
    demand(event.actor === 'reporter' && (checkId === null || (typeof checkId === 'string' && units.includes(checkId))),
      label + ' checkId must be a covered unit or null');
  }
  return value;
}

export function changedRange(range, paths, label) {
  demand(Array.isArray(range) && range.length === 3, label + ' requires a changed range');
  const [file, from, to] = range;
  demand(Number.isSafeInteger(file) && file >= 0 && file < paths.length, label + ' requires a changed file index');
  demand(Number.isSafeInteger(from) && from > 0, label + ' requires a positive changed start line');
  demand(Number.isSafeInteger(to) && to >= from, label + ' requires an ordered changed end line');
  return { path: paths[file], from, to };
}
