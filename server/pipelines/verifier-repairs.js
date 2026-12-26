import { checkCause, CHECK_ID, evidenceLocation, evidencePath } from './repair-accountability.js';
import { isUuid } from '../../shared/pipeline-definitions.mjs';
import { UX_REVIEWER_ROLE, PREVIOUS_BUG_FIX_PROMPTS, PREVIOUS_VERIFICATION_PROMPTS, VERIFICATION_NOTE_PROMPTS } from '../../shared/workflow-templates.mjs';
import { checksAlone } from './run-progress.js';
import { REVIEW_CAPABILITIES } from './review-scope.js';
import { repairFindings } from './repair-evidence.js';
import { repairCases } from './repair-cases.js';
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

export function isVerifierStep(definition, step, index) {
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
    || ['Tester', 'Reviewer', 'Verifier', UX_REVIEWER_ROLE.name].includes(step.role) || verificationPrompts.has(step.prompt)
    || (!Object.hasOwn(definition, 'closureCapability') && !step.role && step.name === 'Verify'));
}

// Code samples and quotations in a handoff are not requests. Preserve the
// original record spacing for repairFindings' per-field validation.
export function unfencedLines(content) {
  if (typeof content !== 'string') throw new TypeError('Expected note content to be a string');
  let fence = null;
  return content.split(/\r?\n/).filter(line => {
    const marker = /^\s*(`{3,}|~{3,})(.*)$/.exec(line);
    if (fence) {
      if (marker && marker[1].startsWith(fence) && !marker[2].trim()) fence = null;
      return false;
    }
    if (marker) fence = marker[1];
    return !marker;
  });
}

function records(content) {
  return unfencedLines(content).filter(line => /^\s*(?:REPAIR(?:_ORIGIN|_CAUSE|_ALIAS)?|IMPACT|DELIVERED|CASES)(?:\s|$)/.test(line));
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

export function deliveredChecks(content, attempt) {
  const ids = new Set();
  for (const raw of records(content)) {
    const line = raw.trimStart();
    if (!line.startsWith('DELIVERED')) continue;
    const match = /^DELIVERED ([1-9]\d*) (\S+)$/.exec(line);
    if (!match || !Number.isSafeInteger(Number(match[1])) || Number(match[1]) > attempt || !CHECK_ID.test(match[2])) {
      throw new Error('DELIVERED requires a valid attempt and check ID');
    }
    if (Number(match[1]) === attempt) ids.add(match[2]);
  }
  return [...ids];
}

function causesFor(lines, findings, attempt) {
  const ids = new Set(findings.map(finding => finding.split(' | ', 1)[0]));
  const causes = new Map();
  for (const raw of lines) {
    const line = raw.trimStart();
    if (!line.startsWith('REPAIR_CAUSE')) continue;
    const match = /^REPAIR_CAUSE ([1-9]\d*) (\S+) (\S+) \| (.+)$/.exec(line);
    if (!match || !Number.isSafeInteger(Number(match[1])) || Number(match[1]) > attempt) {
      throw new Error('REPAIR_CAUSE requires an attempt, check ID, classification and reason');
    }
    if (Number(match[1]) < attempt) continue;
    const [, , checkId, classification, reason] = match;
    if (!ids.has(checkId) || causes.has(checkId)) throw new Error('REPAIR_CAUSE requires a unique current REPAIR ID');
    const cause = {checkId, classification, reason};
    try { checkCause(cause); }
    catch (error) { throw new Error('REPAIR_CAUSE ' + error.message); }
    causes.set(checkId, cause);
  }
  return causes;
}

// A CASES line naming a rule is not in itself a link. Only the exact saved
// "same rule as" form, corroborated by the referenced CASES rule, is a link.
function canonicalChecks(lines, findings, attempt, evidence, source) {
  const ids = new Set(findings.map(item=>item.split(' | ',1)[0]));
  const links = new Map();
  const rules = new Map();
  function link(id,target,historical) {
    if (!ids.has(id) || !ids.has(target) || id === target) throw new Error('REPAIR_ALIAS requires two different current REPAIR IDs');
    if (links.has(id) && links.get(id) !== target) throw new Error('Conflicting REPAIR_ALIAS targets');
    if ((historical || (rules.has(id) && rules.has(target))) && rules.get(id) !== rules.get(target)) {
      // Before the obligation journal, CASES explanations could refer to a
      // broader rule. Keep both checks independent unless the rules agree.
      // Explicit aliases, missing rules and new submissions remain strict.
      if (source === 'unpinned-note' && historical && rules.has(target)) return;
      throw new Error('REPAIR_ALIAS requires the same rule');
    }
    links.set(id,target);
  }
  if (lines.some(line=>/^\s*REPAIR_ALIAS\b|\|\s*none:\s*same rule as \S+\s*$/.test(line))) {
    const cases = repairCases(evidence,attempt,{complete:false});
    for (const item of cases) rules.set(item.id,item.rule);
    for (const item of cases) {
      const saved = /^same rule as (\S+)$/.exec(item.none);
      if (saved) link(item.id,saved[1],true);
    }
    for (const raw of lines) {
      if (!raw.trimStart().startsWith('REPAIR_ALIAS')) continue;
      const match = /^REPAIR_ALIAS ([1-9]\d*) (\S+) (\S+)$/.exec(raw.trimStart());
      if (!match || !Number.isSafeInteger(Number(match[1])) || Number(match[1]) > attempt)
        throw new Error('REPAIR_ALIAS requires an attempt, check ID and canonical ID');
      if (Number(match[1]) === attempt) link(match[2],match[3],false);
    }
  }
  const canonical = new Map();
  for (const id of ids) {
    let current = id;
    const path = new Set();
    while (links.has(current) && !canonical.has(current)) {
      if (path.has(current)) throw new Error('REPAIR_ALIAS cannot form a cycle');
      path.add(current);
      current = links.get(current);
    }
    const root = canonical.get(current) ?? current;
    canonical.set(id,root);
    for (const alias of path) canonical.set(alias,root);
  }
  return canonical;
}

function parseRepairRecords(content, attempt, source) {
  const lines = records(content);
  const evidence = lines.map(line => line.trimStart()).join('\n');
  const findings = repairFindings(evidence, attempt);
  const origins = originsFor(lines, findings, attempt);
  const impacts = findings.length ? repairImpacts(evidence, attempt) : new Map();
  return { findings, origins, impacts, causes: causesFor(lines, findings, attempt), canonical: canonicalChecks(lines,findings,attempt,evidence,source) };
}

export function repairRecords(content, attempt) {
  return parseRepairRecords(content, attempt, 'submission');
}

function proofChecks({findings,origins,impacts,causes,canonical}) {
  const grouped = new Map();
  for (const finding of findings) {
    const id = finding.split(' | ',1)[0];
    if (!grouped.has(id)) grouped.set(id,[]);
    grouped.get(id).push(finding);
  }
  return [...grouped].map(([checkId,evidence])=>({
    checkId,canonicalCheckId:canonical.get(checkId),evidence,...evidenceLocation(evidence),
    originals:[...(origins.get(checkId) ?? [])],impact:impacts.get(checkId) ?? null,attribution:causes.get(checkId) ?? null,
  }));
}

// Validate what the verifier actually saw, never the latest state of a board.
// A match makes the decision mandatory. It does not prove who introduced a bug.
function validateOrigins(checks,deliveries) {
  const sources = new Map(deliveries.map(row=>[row.id,row.paths]));
  const files = new Set(deliveries.flatMap(row=>row.paths));
  const canonical = new Map(checks.map(row=>[row.checkId,row]));
  for (const check of checks) {
    const paths = new Set(check.evidence.map(item=>evidencePath(item.split(' | ',2)[1])));
    const matches = id=>sources.get(id)?.some(path=>paths.has(path));
    for (const id of check.originals) {
      if (!matches(id)) throw new Error('REPAIR_ORIGIN '+check.checkId+' must reference a delivery for that file in this workflow');
    }
    if (check.attribution?.classification === 'unresolved') continue;
    if (!check.originals.length && check.checkId !== check.canonicalCheckId)
      check.originals = canonical.get(check.canonicalCheckId).originals.filter(matches);
    for (const path of paths) {
      if (files.has(path) && !check.originals.some(id=>sources.get(id).includes(path)))
        throw new Error('REPAIR_ORIGIN required for each delivered file in '+check.checkId+' or give REPAIR_CAUSE unresolved with a specific reason');
    }
  }
}

export function repairObligations(content,step,deliveries = null) {
  const checks = proofChecks(repairRecords(content,step.attempt));
  if (deliveries !== null) validateOrigins(checks,deliveries);
  return checks.map(({attribution,...check})=>({
    ...step,...check,classification:attribution?.classification ?? 'unresolved',
    reason:attribution?.reason ?? check.evidence[0].split(' | ').slice(2).join(' | '),
  }));
}

// Proof remains per check. Work, cost and dispatch use one entry per root.
export function groupedChecks(rows) {
  const groups = new Map();
  for (const row of rows) {
    const key = JSON.stringify([row.stepIndex,row.attempt,row.canonicalCheckId]);
    if (!groups.has(key)) groups.set(key,[]);
    groups.get(key).push(row);
  }
  return [...groups.values()].map(group=>{
    const root = group.find(row=>row.checkId === row.canonicalCheckId);
    if (!root) throw new Error('Missing canonical check in recorded checks');
    return [root,...group.filter(row=>row !== root)];
  });
}

function projectIssue(group) {
  const [{canonicalCheckId,...root}] = group;
  if (group.length === 1) return root;
  const sameFile = group.every(row=>row.location === root.location);
  const causes = group.map(row=>row.attribution).filter(cause=>cause && cause.classification !== 'unresolved');
  const cause = causes.find(item=>item.classification !== causes[0].classification)
    ? {classification:'unresolved',reason:'Conflicting recorded causes for linked checks'} : causes[0] ?? root.attribution;
  return {...root,checkIds:group.map(row=>row.checkId),location:sameFile ? root.location : null,
    line:sameFile && group.every(row=>row.line === root.line) ? root.line : null,
    attribution:cause && {...cause,checkId:canonicalCheckId},
    impact:group.some(row=>row.impact === 'product') ? 'product' : group.every(row=>row.impact === root.impact) ? root.impact : null,
    originals:[...new Set(group.flatMap(row=>row.originals))],
  };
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

  const verifiers = definition.steps.map((step, index) => isVerifierStep(definition, step, index));
  const requests = new Map();
  const pinned = new Set();
  for (const row of noteStore.verificationObligations?.(run.id) ?? []) {
    const {stepIndex,attempt,checkId,stepName,classification,reason,location,line,originals,impact,createdAt,canonicalCheckId} = row;
    if (!verifiers[stepIndex] || definition.steps[stepIndex].name !== stepName) throw new Error('Repair journal requires a pinned verifier');
    pinned.add(stepIndex+':'+attempt);
    requests.set(JSON.stringify([stepIndex,attempt,checkId]),{
      stepIndex,attempt,checkId,location,line,originals,impact,createdAt,canonicalCheckId,attribution:{checkId,classification,reason},
    });
  }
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
      if (pinned.has(stepIndex+':'+attempt)) continue;
      try {
        for (const {checkId,canonicalCheckId,location,line,attribution,impact,originals} of proofChecks(parseRepairRecords(content, attempt, 'unpinned-note'))) {
          const key = JSON.stringify([stepIndex, attempt, checkId]);
          const previous = requests.get(key);
          const sameFile = location && (!previous || previous.location === location);
          const priorRoot = previous?.canonicalCheckId;
          if (priorRoot && priorRoot !== checkId && canonicalCheckId !== checkId && priorRoot !== canonicalCheckId)
            throw new Error('Conflicting REPAIR_ALIAS history');
          requests.set(key,{
            stepIndex,attempt,checkId,canonicalCheckId:canonicalCheckId === checkId ? priorRoot ?? checkId : canonicalCheckId,
            location:sameFile ? location : null,line:sameFile && (!previous || previous.line === line) ? line : null,
            attribution:previous?.attribution ?? attribution, createdAt:previous?.createdAt ?? createdAt,
            impact:impact ?? previous?.impact ?? null, originals:[...new Set([...(previous?.originals ?? []), ...originals])],
          });
        }
      } catch (error) {
        throw new InvalidVerificationEvidence(run.id, stepIndex, attempt, error);
      }
    }
    if (notes.length < limit) break;
  }
  // Closure may demand a repair even when no line in the tester's note names it.
  // A repair already identified by that check retains its original file and evidence.
  if (noteStore.verificationCauses) {
    for (const row of noteStore.verificationCauses(run.id)) {
      const {stepIndex, stepName, attempt, createdAt, checkId, classification, reason} = row;
      if (!verifiers[stepIndex]) throw new Error('Repair journal stepIndex is not a pinned verifier');
      if (definition.steps[stepIndex].name !== stepName) throw new Error('Repair journal stepName differs from pinned step');
      const key = JSON.stringify([stepIndex, attempt, checkId]);
      if (pinned.has(stepIndex+':'+attempt) && !requests.has(key)) throw new Error('Missing recorded checks in repair journal');
      const request = requests.get(key) ?? {
        canonicalCheckId:checkId,
        stepIndex, attempt, createdAt, checkId, location:null, line:null, impact:null, originals:[],
      };
      request.attribution ??= {checkId, classification, reason};
      requests.set(key, request);
    }
  }
  return groupedChecks(requests.values()).map(projectIssue).sort((a,b) => Date.parse(a.createdAt) - Date.parse(b.createdAt));
}
