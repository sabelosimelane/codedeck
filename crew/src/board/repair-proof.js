import { createHash } from 'node:crypto';
import path from 'node:path';
import { proofInstructions, validateRed, verifyProof } from '../../../repair-proof/index.mjs';
import { demand, isObject } from '../guard.js';
import { checkedLink } from '../turn-origin.js';
import { eventData } from './accountability.js';
import { Refused } from './errors.js';
import { PATTERNS, readRows } from './rows.js';

const key = value => typeof value === 'string' && /^[A-Za-z][A-Za-z0-9_.-]{0,63}$/.test(value);
const text = (value, limit) => typeof value === 'string' && value.trim() === value && value.length > 0
  && value.length <= limit && !/[\x00-\x1f\x7f]/.test(value) && !/^(?:none|todo|n\/a|passed|<.*>)$/i.test(value);
const canonical = value => value.toLowerCase().replace(/\s+/g, ' ');
const fields = (value, n) => isObject(value) && Object.keys(value).length === n;

export function validatePremise(value, label) {
  demand(isObject(value), label + ' requires an object');
  const reviewed = Object.hasOwn(value, 'review');
  demand(fields(value, reviewed ? 4 : 3) && key(value.key), label + ' requires a stable behavioral key');
  demand(text(value.rule, 300), label + ' requires a rule');
  const { cases, review } = value;
  demand(Array.isArray(cases) && cases.length >= 3 && cases.length <= 6, label + ' requires 3 to 6 cases');
  const names = new Set();
  for (const [i, item] of cases.entries()) {
    const at = label + '.cases[' + i + ']';
    demand(fields(item, 2) && text(item.name, 120), at + ' requires a name');
    demand(['fail','pass'].includes(item.outcome), at + ' requires a pass or fail outcome');
    demand(!names.has(canonical(item.name)), at + ' requires a distinct case');
    names.add(canonical(item.name));
  }
  demand(cases[0].outcome === 'fail' && cases.at(-1).outcome === 'pass', label + ' requires the reported failure first and a valid control last');
  if (reviewed) {
    demand(fields(review, 3), label + ' requires design review');
    for (const field of ['assumption','change','callers']) demand(text(review[field], 300), label + '.review requires ' + field);
  }
}

// Where evidence is kept: tests, fixtures and documents. Anything else may be the product.
const evidencePlaces = [/(?:^|\/)(?:docs?|tests?|__tests__|specs?|e2e|fixtures)\//i, /(?:^|\/)test_[^/]+$/i, /[._-](?:test|spec)\.[^/]+$/i, /\.(?:md|txt)$/i];

/** Evidence needs no premise, so it must not be a repair under another name. */
export function requireEvidencePaths(paths) {
  const product = paths.find(entry => !evidencePlaces.some(place => place.test(entry)));
  if (product !== undefined) {
    throw new Refused(`Evidence changes only tests, fixtures and documents, and ${product} is none. Name narrower paths, or use --activity implementation with a premise.`);
  }
}

export function requireProductPremise(piece) {
  if (piece.activity === 'evidence') {
    if (['implementation','integration'].includes(piece.classification) || piece.findings?.some(item => ['product','integration'].includes(item.category))) {
      throw new Refused('Evidence repairs nothing. Use --activity implementation with a premise for a defect of the product.');
    }
    requireEvidencePaths(piece.paths);
    if (piece.premise) throw new Refused('Add evidence without --premise: only a repair has one.');
    return;
  }
  const product = piece.repairs || ['implementation','integration'].includes(piece.classification)
    || piece.findings?.some(item => ['product','integration'].includes(item.category)) || piece.activity === 'implementation';
  if (product && !piece.premise) throw new Refused('Give --premise with a stable rule, the failure, an adjacent case and a valid control.');
  if (piece.premise && (piece.classification === 'specification' || piece.findings?.some(item => item.category === 'scope'))) {
    throw new Refused('Keep scope changes separate from a product premise.');
  }
}

function persisted(row) {
  const label = 'events row ' + row.id + ': repair_rule';
  const data = eventData(row);
  demand(fields(data,2) && (data.workflowRunId === null || (typeof data.workflowRunId === 'string' && PATTERNS.uuid.test(data.workflowRunId)))
    && PATTERNS.piece.test(row.subject) && (row.actor === 'reporter' || /^m[1-9]\d*$/.test(row.actor)), label + ' invalid origin');
  validatePremise(data.premise, label);
  return data;
}

function proofData(row) {
  const value = eventData(row);
  demand(fields(value,4) && Number.isSafeInteger(value.count) && value.count >= 3 && key(value.ruleId) && Number.isSafeInteger(value.testMs) && value.testMs >= 0
    && typeof value.revision === 'string' && PATTERNS.sha256.test(value.revision),
  'events row ' + row.id + ': repair_proof requires ruleId, testMs and revision');
  return value;
}

// A workflow can have completed a repair without ever using this board.
// Keep the execution history with the round, independent of the active brief
// file and of any later agent assignments.
const historyHash = value => createHash('sha256').update(value).digest('hex');

function parseHistory(source, workflowRunId) {
  let data;
  try {
    data = JSON.parse(source);
  } catch {
    throw new Refused('REPAIR_HISTORY must contain JSON.');
  }
  if (!fields(data,2) || typeof data.workflowRunId !== 'string' || data.workflowRunId !== workflowRunId
    || !PATTERNS.uuid.test(data.workflowRunId) || !Array.isArray(data.rules) || !data.rules.length) {
    throw new Refused('REPAIR_HISTORY requires the current workflowRunId and completed rules.');
  }
  const keys = new Set();
  for (const [i, rule] of data.rules.entries()) {
    const label = 'REPAIR_HISTORY rules[' + i + ']';
    if (!fields(rule,2) || !key(rule.key) || keys.has(rule.key) || !Array.isArray(rule.cases) || rule.cases.length < 3) {
      throw new Refused(label + ' requires a distinct key and at least three cases.');
    }
    keys.add(rule.key);
    const names = new Set();
    for (const [n, name] of rule.cases.entries()) {
      if (!text(name,120) || names.has(canonical(name))) throw new Refused(label + '.cases[' + n + '] requires a distinct case name.');
      names.add(canonical(name));
    }
  }
  return data;
}

function pinnedHistory(db, runId, round, workflowRunId) {
  const rows = readRows(db,'events',{run_id:runId,subject:String(round)})
    .filter(row => row.kind === 'repair_history' || row.kind === 'repair_history_part');
  if (!rows.length) return null;
  const [header,...parts] = rows;
  demand(header.kind === 'repair_history' && header.actor === 'service' && PATTERNS.sha256.test(header.detail)
    && parts.every((row,i) => row.kind === 'repair_history_part' && row.actor === 'service' && row.detail.length
      && row.id === header.id + i + 1),'Invalid REPAIR_HISTORY events for round ' + round);
  const payload = parts.map(row => row.detail).join('');
  demand(historyHash(payload) === header.detail,'Incomplete REPAIR_HISTORY events for round ' + round);
  return parseHistory(payload,workflowRunId);
}

export function pinHistory(db, run, brief, link, event) {
  const workflowRunId = link === null ? null : checkedLink(link).workflowRunId;
  const prior = pinnedHistory(db,run.id,run.round,workflowRunId);
  if (workflowRunId === null) return;
  const lines = brief.split(/\r?\n/).filter(line => /^REPAIR_HISTORY(?:\s|$)/.test(line));
  if (!lines.length) return;
  if (lines.length !== 1) throw new Refused('Expected one REPAIR_HISTORY record.');
  const serialized = JSON.stringify(parseHistory(lines[0].slice('REPAIR_HISTORY '.length),workflowRunId));
  if (prior) {
    if (JSON.stringify(prior) !== serialized) throw new Refused('REPAIR_HISTORY is pinned for this round.');
    return;
  }
  const write = (kind, detail) => event(run.id,'service',kind,String(run.round),detail);
  write('repair_history',historyHash(serialized));
  // Up to 1000 Unicode code points fit the 2000-character event limit,
  // including when each uses a surrogate pair.
  for (const chunk of serialized.match(/.{1,1000}/gsu)) write('repair_history_part',chunk);
}

// Only a completed repair counts as a prior success. A standalone board has its
// own namespace. A workflow may span multiple boards, tasks and assignments.
function previous(db, piece, workflowRunId, rule, before) {
  const {run_id:runId,round} = piece;
  const result = [];
  const history = pinnedHistory(db,runId,round,workflowRunId)?.rules.find(item => item.key === rule);
  if (history) result.push({id:'workflow ' + workflowRunId,rule:'verified repair',cases:history.cases.map(name => ({name}))});
  const rows = readRows(db,'events',workflowRunId === null ? {kind:'repair_rule',run_id:runId} : {kind:'repair_rule'});
  for (const row of rows) {
    if (row.id >= before) break;
    const data = persisted(row);
    if (data.workflowRunId !== workflowRunId || data.premise.key !== rule) continue;
    const [proof] = readRows(db,'events',{kind:'repair_proof',run_id:row.run_id,subject:row.subject});
    if (!proof || proof.id >= before) continue;
    demand(proofData(proof).ruleId === rule && proof.id > row.id, 'Invalid repair_proof history');
    result.push({id:row.run_id + '/' + row.subject, ...data.premise});
  }
  return result;
}

/** A rule that was repaired before is not repaired again without a look at its design. Returns the workflow. */
export function requireReview(db, piece, premise, link) {
  validatePremise(premise,'premise');
  const workflowRunId = link === null ? null : checkedLink(link).workflowRunId;
  const prior = previous(db,piece,workflowRunId,premise.key,Infinity);
  if (prior.length && !premise.review) {
    const last = prior.at(-1);
    throw new Refused('Design review required for ' + premise.key + ' after ' + last.id + ' (' + last.rule + '). '
      + 'Explain the failed assumption, structural change and all callers in premise.review before assigning another fix.');
  }
  return workflowRunId;
}

export function recordRule(db, piece, actor, premise, link, event) {
  const workflowRunId = requireReview(db,piece,premise,link);
  const detail = JSON.stringify({workflowRunId,premise});
  if (detail.length > 6500) throw new Refused('Shorten the premise to fit a repair event.');
  event(piece.run_id,actor,'repair_rule',piece.id,detail);
}

export function repairPlan(db,piece) {
  const rows = readRows(db,'events',{run_id:piece.run_id,subject:piece.id,kind:'repair_rule'});
  if (!rows.length) return null;
  demand(rows.length === 1,'Duplicate repair_rule for ' + piece.id);
  const {premise,workflowRunId} = persisted(rows[0]);
  const prior = previous(db,piece,workflowRunId,premise.key,rows[0].id);
  demand(!prior.length || premise.review,'Missing design review for ' + piece.id);
  const cases = new Map(premise.cases.map(item=>[canonical(item.name),item]));
  for (const old of prior) for (const {name} of old.cases) {
    if (!cases.has(canonical(name))) cases.set(canonical(name),{name,outcome:'pass'});
  }
  return {id:piece.run_id + '.' + piece.id, rules:[{key:premise.key,cases:[...cases.values()]}],premise};
}

export function repairGuidance(db,piece,home) {
  const plan = repairPlan(db,piece);
  if (!plan) return {};
  const {rule,review} = plan.premise;
  const design = review ? '\nDesign review: ' + JSON.stringify(review) : '';
  const script = import.meta.portable ? path.join(home, 'runs', piece.run_id, 'bin', 'crew.proof.mjs') : undefined;
  return {repairProof:rule + design + '\n' + proofInstructions(plan.id,plan.rules,null,script)};
}

export function testRepair(piece,plan,cwd) {
  if (!plan) {
    if (piece.kind === 'repair') throw new Refused('First diagnose the final check and declare a premise with crew premise --file <file>.');
    return null;
  }
  try {
    const {durationMs,revision,cases} = verifyProof({cwd,id:plan.id,rules:plan.rules});
    return {ruleId:plan.premise.key,testMs:durationMs,revision,
      cases:cases.map(({name,before,after,durationMs})=>({name,before,after,durationMs}))};
  } catch (error) {
    throw new Refused('Repair proof required for ' + piece.id + ': ' + error.message + '. See repairProof in crew status.');
  }
}

export function readProofs(journal,pieces,evidence) {
  const rules = new Map();
  const proofs = new Map();
  for (let i = 0; i < journal.length; i++) {
    const row = journal[i];
    demand(row.kind !== 'repair_result','Orphaned repair_result at events row ' + row.id);
    if (!['repair_rule','repair_proof'].includes(row.kind)) continue;
    const id = row.subject;
    const piece = pieces.get(id);
    const label = 'events row ' + row.id + ': ' + row.kind;
    demand(piece?.kind === 'repair' || piece?.created_by === 'reporter', label + ' requires an internal repair');
    if (row.kind === 'repair_rule') {
      demand(!rules.has(id) && (piece.kind === 'repair') === (row.actor !== 'reporter'), label + ' invalid or duplicate reporter');
      rules.set(id,persisted(row).premise.key);
    } else {
      const {ruleId,testMs,count} = proofData(row);
      const item = evidence.get(id);
      demand(!proofs.has(id) && rules.get(id) === ruleId && item?.by?.actor === row.actor
        && item.submitted?.id < row.id && item.merged?.id > row.id, label + ' requires a matching rule and submission');
      const cases = [];
      const names = new Set();
      for (let n=0; n<count; n++) {
        const result = journal[++i];
        demand(result?.kind === 'repair_result' && result.subject === id && result.actor === row.actor, label + ' incomplete results');
        const value = eventData(result);
        demand(fields(value,4) && text(value.name,120) && !names.has(canonical(value.name)) && ['fail','pass'].includes(value.before)
          && value.after === 'pass' && Number.isSafeInteger(value.durationMs) && value.durationMs >= 0,
        'Invalid repair_result at events row ' + result.id);
        cases.push(value);
        names.add(canonical(value.name));
      }
      demand(cases[0].before === 'fail' && cases.some(item => item.before === 'pass')
        && cases.reduce((sum,item) => sum + item.durationMs,0) === testMs, label + ' invalid cases or duration');
      proofs.set(id,{ruleId,testMs,cases});
    }
  }
  for (const id of rules.keys()) demand(pieces.get(id).status !== 'merged' || proofs.has(id),'Missing repair_proof for ' + id);
  return proofs;
}


export function parseWorkflowRepairPlan(brief) {
  if (typeof brief !== 'string') return null;
  const lines = brief.split(/\r?\n/).filter(line=>/^REPAIR_PLAN(?:\s|$)/.test(line));
  if (!lines.length) return null;
  if (lines.length !== 1) throw new Refused('Expected one REPAIR_PLAN.');
  let plan;
  try {
    plan = JSON.parse(lines[0].slice('REPAIR_PLAN '.length));
  } catch {
    throw new Refused('REPAIR_PLAN must contain valid JSON.');
  }
  if (!fields(plan,3) || !Object.hasOwn(plan,'notesDir') || !Object.hasOwn(plan,'id') || !Object.hasOwn(plan,'rules')) {
    throw new Refused('REPAIR_PLAN requires id, notesDir and rules.');
  }
  return plan;
}

// Validate the engine-provided declaration in the stored brief. Neither the
// request nor the note chooses the executable or the proof directory.
export function checkBaseline(brief, cwd) {
  const plan = parseWorkflowRepairPlan(brief);
  if (!plan) return;
  try {
    validateRed({cwd,id:plan.id,notesDir:plan.notesDir,rules:plan.rules});
  } catch (error) {
    throw new Refused('Complete the red repair proof in the run worktree before assigning fixes. ' + error.message);
  }
}

export function checkWorkflowGreenProofs(brief, cwd) {
  const plan = parseWorkflowRepairPlan(brief);
  if (!plan) return null;
  try {
    const result = verifyProof({ cwd, id: plan.id, notesDir: plan.notesDir, rules: plan.rules });
    return { ok: true, ...result };
  } catch (error) {
    return { ok: false, error: error.message };
  }
}
