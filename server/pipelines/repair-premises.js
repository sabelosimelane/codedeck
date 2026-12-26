import { posix } from 'node:path';
import { repairCases } from './repair-cases.js';
import { evidenceLocation } from './repair-accountability.js';
import { repairRecords, unfencedLines } from './verifier-repairs.js';

export const premiseInstructions = 'For product REPAIRs, name the exact repository-relative file and begin the reason with the relevant task or requirement (e.g. "Task 4.4, " or "Requirement REQ-7: "). '
  + 'When there is no such reference, add a separate line PREMISE <attempt> <check-id> <stable-id> for the violated behavior. '
  + 'Reuse the same stable ID across attempts, probes and aliases (1–64 ASCII letters, digits, dots, underscores or hyphens, starting with a letter).';

function namedPremises(content, attempt, canonical) {
  const names = new Map();
  const seen = new Set();
  for (const raw of unfencedLines(content)) {
    const line = raw.trimStart();
    if (!/^PREMISE(?:\s|$)/.test(line)) continue;
    const match = /^PREMISE ([1-9]\d*) ([\w.-]+(?:#[1-9]\d*)?) ([a-zA-Z][a-zA-Z0-9_.-]{0,63})$/.exec(line);
    if (!match || match[2].length > 64 || !Number.isSafeInteger(Number(match[1])) || Number(match[1]) > attempt)
      throw new Error('PREMISE requires a valid attempt, check ID and stable ID at attempt ' + attempt);
    if (Number(match[1]) < attempt) continue;
    const [, , id, name] = match;
    const root = canonical.get(id);
    if (!root || seen.has(id)) throw new Error('PREMISE requires a unique current REPAIR ID at attempt ' + attempt);
    if (names.has(root) && names.get(root) !== name)
      throw new Error('PREMISE aliases must share a stable ID at attempt ' + attempt);
    seen.add(id);
    names.set(root, name);
  }
  return names;
}

// Older reports use a leading numbered task list before the probe. Never
// search the command, output or narrative for numbers or matching filenames.
function references(reason) {
  const labelled = /^(?:tasks?|requirements?)\s+/i.exec(reason);
  const prefix = reason.slice(labelled?.[0].length ?? 0);
  const match = /^((?:[a-zA-Z]+-)?\d+(?:\.\d+)*(?:(?:,\s*|\s+and\s+)(?:[a-zA-Z]+-)?\d+(?:\.\d+)*)*)(?=[:,.]\s)/.exec(prefix);
  if (!match) return [];
  const ids = match[1].split(/,\s*|\s+and\s+/);
  if (!labelled && !ids.every(id => /^[1-9]\d*\.[1-9]\d*$/.test(id))) return [];
  return ids.filter(id => id.length <= 64);
}

function productPremises(content, attempt) {
  const {findings, canonical, impacts, causes} = repairRecords(content, attempt);
  const names = namedPremises(content, attempt, canonical);
  const families = new Map();
  const cases = new Map();
  if (findings.length && content.includes('CASES')) {
    const lines = unfencedLines(content).map(line=>line.trimStart()).join('\n');
    for (const item of repairCases(lines,attempt,{complete:false})) {
      cases.set(item.id, item.cases.map(probe=>probe.name));
    }
  }
  for (const finding of findings) {
    const [id, , reason] = finding.split(' | ', 3);
    const root = canonical.get(id);
    if ([id, root].some(check => ['test','evidence'].includes(impacts.get(check))
      || ['verification','infrastructure','baseline'].includes(causes.get(check)?.classification))) continue;
    const {location} = evidenceLocation([finding]);
    if (!location) continue;
    const tasks = names.has(root) ? [names.get(root)] : references(reason);
    for (const task of tasks) {
      const key = task + '@' + location;
      if (!families.has(key)) families.set(key, {key, task, location, checkIds:new Set(), probes:new Set()});
      const family = families.get(key);
      family.checkIds.add(id);
      if (cases.has(id)) for (const name of cases.get(id)) family.probes.add(name);
    }
  }
  return families;
}

// A reported location can move from a caller to a sibling implementation.
// Link only a one-to-one move of an established problem from the preceding
// accepted round. A task number or a common directory alone cannot link it.
function movedReports(previous, current, attempts, reports) {
  const signatures = family => {
    const module = posix.dirname(family.location) + '|' + posix.extname(family.location);
    return [...family.checkIds].filter(id => /^[a-zA-Z][\w-]*\./.test(id))
      .map(id => family.task + '|' + module + '|' + id.split('.')[0]);
  };
  const candidates = new Map();
  for (const old of previous.values()) {
    if (current.has(old.key) || attempts.get(old.key).length < 2) continue;
    for (const signature of signatures(old)) {
      if (!candidates.has(signature)) candidates.set(signature, new Set());
      candidates.get(signature).add(old.key);
    }
  }
  const moves = new Map();
  for (const item of current.values()) {
    if (attempts.has(item.key)) continue;
    const matches = new Set();
    for (const signature of signatures(item)) {
      if (candidates.has(signature)) for (const key of candidates.get(signature)) matches.add(key);
    }
    if (matches.size !== 1) continue;
    const [source] = matches;
    moves.set(source, moves.has(source) ? null : item.key);
  }
  for (const [source,target] of moves) {
    if (target === null) continue;
    const prior = attempts.get(source);
    attempts.set(target,[...prior]);
    for (const n of prior) reports.get(n).set(target,reports.get(n).get(source));
  }
}

// The caller supplies accepted notes for one verifier in one workflow run.
// Count each family once per attempt even if many probes expose it.
export function recurringPremises(rounds) {
  return premiseReview(rounds).families;
}

export function premiseReview(rounds) {
  if (!Array.isArray(rounds)) throw new TypeError('Expected an array of rounds');
  const attempts = new Map();
  const reports = new Map();
  let previous = 0;
  let current = new Map();
  for (const [index, round] of rounds.entries()) {
    if (!round || typeof round !== 'object' || Array.isArray(round)) throw new TypeError('Invalid round ' + index);
    const {attempt, content} = round;
    if (!Number.isSafeInteger(attempt) || attempt <= previous)
      throw new TypeError('Expected a positive increasing attempt at round ' + index);
    if (typeof content !== 'string' || !content.trim()) throw new TypeError('Expected note content at attempt ' + attempt);
    previous = attempt;
    const preceding = current;
    current = productPremises(content, attempt);
    movedReports(preceding, current, attempts, reports);
    reports.set(attempt,current);
    for (const key of current.keys()) {
      if (!attempts.has(key)) attempts.set(key, []);
      attempts.get(key).push(attempt);
    }
  }
  const families = [...current.values()].filter(family => attempts.get(family.key).length >= 2)
    .map(({key,task,location,checkIds}) => {
      const failed = attempts.get(key);
      const variants = failed.map(n => [...reports.get(n).get(key).probes]);
      return {key,task,location,checkIds:[...checkIds],attempts:failed,
        ...(variants.some(names=>names.length) && {variants})};
    });
  // Older notes may already have been overwritten in the worktree. Give
  // developers the previous probes without replaying arbitrary note text.
  const history = families.flatMap(({key, attempts}) => attempts.slice(0,-1).map(attempt =>
    'Verify ' + attempt + ' failed ' + reports.get(attempt).get(key).key + ' on ' + [...reports.get(attempt).get(key).checkIds].join(', ')));
  return {families, history:history.join('\n')};
}
