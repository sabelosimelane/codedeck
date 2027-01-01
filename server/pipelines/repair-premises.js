import { posix } from 'node:path';
import { repairCases } from './repair-cases.js';
import { evidenceLocation } from './repair-accountability.js';
import { repairRecords, unfencedLines } from './verifier-repairs.js';

export const premiseInstructions = 'For product REPAIRs, name the exact repository-relative file and begin the reason with the relevant task or requirement (e.g. "Task 4.4, " or "Requirement REQ-7: "). '
  + 'Also add a separate line PREMISE <attempt> <check-id> <stable-id> for the violated behavior. '
  + 'Reuse the same stable ID across attempts, probes and aliases, even when the task or file changes (1–64 ASCII letters, digits, dots, underscores or hyphens, starting with a letter).';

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
  const {scope} = matrix(content,attempt,canonical,causes);
  const families = new Map();
  const cases = new Map();
  if (findings.length && content.includes('CASES')) {
    const lines = unfencedLines(content).map(line=>line.trimStart()).join('\n');
    for (const item of repairCases(lines,attempt,{complete:false})) {
      cases.set(item.id, item);
    }
  }
  for (const finding of findings) {
    const [id, , reason] = finding.split(' | ', 3);
    const root = canonical.get(id);
    if (scope.has(root) || [id, root].some(check => ['test','evidence'].includes(impacts.get(check))
      || ['verification','infrastructure','baseline'].includes(causes.get(check)?.classification))) continue;
    const {location} = evidenceLocation([finding]);
    if (!location) continue;
    const refs = references(reason);
    const tasks = names.has(root) ? [names.get(root)] : refs;
    for (const task of tasks) {
      const key = task + '@' + location;
      if (!families.has(key)) families.set(key, {
        attempt, key, task, location, named:names.has(root), refs:new Set(), checkIds:new Set(), probes:new Set(), evidence:[],
      });
      const family = families.get(key);
      family.checkIds.add(id);
      for (const ref of family.named ? refs : [task]) family.refs.add(ref);
      const item = cases.get(id);
      if (!item) continue;
      for (const probe of item.cases) family.probes.add(probe.name);
      if (id === root && item.cases.length) family.evidence.push(caseEvidence(item));
    }
  }
  return families;
}

// Legacy notes lack a stable behavior ID. Match only structured evidence
// from a single canonical check. Prose, passing controls and aliases cannot
// supply the common failure.
const generic = new Set('also always case check does every fail failed false first from have into must never only pass passed require required requires should test that then this true valid when will with'.split(' '));
function terms(text) {
  return new Set(text.toLowerCase().split(/[^a-z0-9]+/).filter(t => t.length >= 4 && !generic.has(t)));
}

function caseEvidence({id,rule,cases}) {
  const subject = /^[\w-]+(?:\.[\w-]+)*\.([a-zA-Z][a-zA-Z0-9]*)$/.exec(id)?.[1].toLowerCase();
  const failures = cases.filter(c=>c.outcome === 'fail').map(c=>c.name);
  return {subject, rule:terms(rule), failures:terms(failures.join(' '))};
}

function sharedFailure(a, b) {
  const subject = a.subject;
  return subject && subject === b.subject && a.rule.has(subject) && b.rule.has(subject)
    && [...a.rule].some(word => word !== subject && b.rule.has(word))
    && [...a.failures].some(word => word !== subject && b.failures.has(word));
}

function sameRule(prior, item, adjacent) {
  const named = prior.find(report=>report.named);
  if (named && item.named) return named.task === item.task;
  if (prior.some(report=>report.key === item.key)) return true;
  const old = prior.at(-1);
  if (!adjacent) return false;
  const sameTask = [...old.refs].some(ref=>item.refs.has(ref));
  if (sameTask && old.location === item.location) return true;
  if (posix.dirname(old.location) !== posix.dirname(item.location)
    || posix.extname(old.location) !== posix.extname(item.location)) return false;
  if (!sameTask) return old.evidence.some(a => item.evidence.some(b => sharedFailure(a,b)));
  // For a same-task move to a sibling file, retain the established rule
  // only when a dotted check namespace survives the move.
  return prior.length >= 2 && [...old.checkIds].some(id => {
    const prefix = /^[a-zA-Z][\w-]*\./.exec(id)?.[0];
    return prefix && [...item.checkIds].some(check=>check.startsWith(prefix));
  });
}

// Pair only unique predecessors and successors. Move the history so a
// subsequent return to an earlier location cannot resurrect a stale copy.
function movedReports(previous, current, attempts) {
  const moves = new Map();
  for (const item of current.values()) {
    if (attempts.has(item.key)) continue;
    const matches = [];
    for (const [key,prior] of attempts) {
      if (current.has(key)) continue;
      if (sameRule(prior,item,previous.has(key))) matches.push(key);
    }
    for (const source of matches) {
      moves.set(source, matches.length === 1 && !moves.has(source) ? item.key : null);
    }
  }
  for (const [source,target] of moves) {
    if (target === null) continue;
    const prior = attempts.get(source);
    attempts.delete(source);
    attempts.set(target,prior);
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
    movedReports(preceding, current, attempts);
    for (const key of current.keys()) {
      if (!attempts.has(key)) attempts.set(key, []);
      attempts.get(key).push(current.get(key));
    }
  }
  const families = [...current.values()].filter(family => attempts.get(family.key).length >= 2)
    .map(({key,task,location,checkIds}) => {
      const failed = attempts.get(key);
      const variants = failed.map(report => [...report.probes]);
      return {key,task,location,checkIds:[...checkIds],attempts:failed.map(report=>report.attempt),
        ...(variants.some(names=>names.length) && {variants})};
    });
  // Older notes may already have been overwritten in the worktree. Give
  // developers the previous probes without replaying arbitrary note text.
  const label = report => report.named && report.refs.size
    ? report.key + ' (task ' + [...report.refs].join(', ') + ')' : report.key;
  const history = families.flatMap(({key}) => attempts.get(key).slice(0,-1).map(report =>
    'Verify ' + report.attempt + ' failed ' + label(report) + ' on ' + [...report.checkIds].join(', ')));
  const summary = families.map(({key}) => {
    const chain = attempts.get(key);
    const labels = chain.map(label).filter((value,i,list)=>value !== list[i-1]);
    return labels.join(' → ') + ' (Verify ' + chain.map(report=>report.attempt).join(', ') + ')';
  }).join(', ');
  return {families, history:history.join('\n'), summary};
}

export function probeInstruction(attempt) {
  if (!Number.isSafeInteger(attempt) || attempt < 1) throw new Error('Expected positive probe attempt');
  return `First repair v1. For every canonical product REPAIR, PREMISE is required. Use a behavioral ID independent of task, file, check, author and team. Add PROBES ${attempt} <check-id> | <text|state|boundary|path|policy> | <all affected callers and actions> | <what changes between cases>. Generate concrete CASES before dispatch. First the reported failure, then a distinct adjacent input or caller, last a working control. No none for a product root. Keep aliases under the same root. For text vary equivalent wording, formatting, ordering and size across the boundary. For state vary the input at the last wait before each action. Include repository checks triggered by changed files. Only for a changed requirement give REPAIR_CAUSE specification and SCOPE ${attempt} <check-id> | <what was newly requested>. Keep an independent adjacent case out of the developer brief and probe it yourself on return. You own comprehensive verification.`;
}

function matrix(content, attempt, canonical, causes) {
  const probes = new Map();
  const scope = new Set();
  for (const raw of unfencedLines(content)) {
    const line = raw.trimStart();
    if (!/^(PROBES|SCOPE)(?:\s|$)/.test(line)) continue;
    const [head,...fields] = line.split('|').map(s=>s.trim());
    const match = /^(PROBES|SCOPE) ([1-9]\d*) ([\w.-]+(?:#[1-9]\d*)?)$/.exec(head);
    if (!match || +match[2] > attempt || /[\x00-\x1f\x7f]/.test(line)) throw new Error('Invalid PROBES or SCOPE record');
    if (+match[2] < attempt) continue;
    const [,kind,,id] = match;
    if (canonical.get(id) !== id || probes.has(id) || scope.has(id)) throw new Error(kind+' requires a unique current canonical check ID');
    const property = (i,name)=>{
      const value = fields[i];
      if (!value || value.length > 300 || /^(?:none|unknown|todo|n\/a|<.*>)$/i.test(value)) throw new Error(kind+' requires concrete '+name+' for '+id);
      return value;
    };
    if (kind === 'SCOPE') {
      if (causes.get(id)?.classification !== 'specification' || fields.length !== 1) throw new Error('SCOPE requires a specification change for '+id);
      property(0,'scope change');
      scope.add(id);
    } else {
      if (fields.length !== 3 || !['text','state','boundary','path','policy'].includes(fields[0])) throw new Error('Invalid PROBES axis for '+id);
      probes.set(id,{axis:fields[0],actions:property(1,'actions'),change:property(2,'change')});
    }
  }
  return {probes,scope};
}

// One plan per exact behavioral ID. Prose similarity never merges proofs.
export const caseIdentity = name=>name.normalize('NFKC').trim().replace(/\s+/g,' ').toLowerCase();
export function repairPlan(content, attempt) {
  const {canonical,impacts,causes} = repairRecords(content,attempt);
  const names = namedPremises(content,attempt,canonical);
  const {probes,scope} = matrix(content,attempt,canonical,causes);
  const lines = unfencedLines(content).map(line=>line.trimStart()).join('\n');
  const cases = new Map(repairCases(lines,attempt,{complete:false}).map(item=>[item.id,item]));
  const plans = [];
  for (const root of new Set(canonical.values())) {
    const checkIds = [root,...[...canonical.keys()].filter(id=>id !== root && canonical.get(id) === root)];
    if (scope.has(root) || ['test','evidence'].includes(impacts.get(root))
      || ['verification','infrastructure','baseline'].includes(causes.get(root)?.classification)) {
      if (checkIds.slice(1).some(id=>impacts.get(id)==='product' || ['implementation','integration'].includes(causes.get(id)?.classification)))
        throw new Error('A product alias needs a product root for '+root);
      continue;
    }
    if (!cases.has(root)) throw new Error('Add a CASES line for each product REPAIR: '+root);
    const key = names.get(root);
    if (!key) throw new Error('Missing PREMISE for '+root);
    if (plans.some(p=>p.key === key)) throw new Error('Use REPAIR_ALIAS for checks sharing PREMISE '+key);
    if (!probes.has(root)) throw new Error('Missing PROBES for '+root);
    const item = cases.get(root);
    if (!item || item.cases.length < 3 || item.cases[0].outcome !== 'fail') throw new Error('CASES needs an original failure, neighbor and control for '+root);
    if (item.cases.at(-1).outcome !== 'pass') throw new Error('CASES must end with a passing control for '+root);
    const all = checkIds.flatMap(id=>cases.get(id)?.cases ?? []);
    const labels = all.map(c=>caseIdentity(c.name));
    if (new Set(labels).size !== labels.length) throw new Error('Give distinct CASES for '+root);
    plans.push({key,checkIds,...probes.get(root),rule:item.rule,cases:all});
  }
  return plans;
}

// Earlier fixed examples are controls on this baseline, unless explicitly
// reproduced as failing again. Current failures keep their actual outcome.
export function unionRepairs(plans, prior) {
  return plans.map(plan=>{
    const cases = new Map(plan.cases.map(c=>[caseIdentity(c.name),c]));
    for (const proof of prior) if (proof.ruleId === plan.key) {
      for (const {name} of proof.cases) if (!cases.has(caseIdentity(name))) cases.set(caseIdentity(name),{name,outcome:'pass'});
    }
    return {...plan,cases:[...cases.values()]};
  });
}

function structuredRecord(content, prefix, names) {
  const found = unfencedLines(content).map(s=>s.trim()).filter(line=>line.split('|')[0].trim()===prefix);
  if (found.length !== 1 || /[\x00-\x1f\x7f]/.test(found[0])) throw new Error('Give exactly one '+prefix+' | '+names.join(' | '));
  const [, ...values] = found[0].split('|').map(s=>s.trim());
  if (values.length !== names.length) throw new Error('Required '+prefix+' | '+names.join(' | '));
  for (const [i,name] of names.entries()) if (!values[i] || values[i].length>1000 || /^(?:todo|none|n\/a|<.*>)$/i.test(values[i]))
    throw new Error(prefix+' needs a concrete '+name);
  return values;
}

export function requireDesign(content,attempt,repeated) {
  for (const key of repeated) {
    const fields = structuredRecord(content,'REDESIGN '+attempt+' '+key,['earlier assumption','structural change','all affected callers']);
    if (new Set(fields).size !== 3) throw new Error('Explain each REDESIGN field separately for '+key);
  }
}

export const MAX_HOLDOUT_CASE = 120;
export function requireHoldouts(content,attempt,prior) {
  for (const key of new Set(prior.map(p=>p.ruleId))) {
    const [name,status] = structuredRecord(content,'HOLDOUT '+attempt+' '+key,['independent case','pass']);
    if (name.length > MAX_HOLDOUT_CASE)
      throw new Error(`HOLDOUT ${attempt} ${key} independent case is ${name.length} characters. The limit is ${MAX_HOLDOUT_CASE}.`);
    if (prior.some(p=>p.ruleId === key && p.cases.some(c=>caseIdentity(c.name) === caseIdentity(name))))
      throw new Error('HOLDOUT needs a distinct independent case for '+key);
    if (status !== 'pass') throw new Error('Report a failing HOLDOUT as a REPAIR for '+key);
  }
}
