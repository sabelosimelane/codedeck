import { caseIdentity, repairPlan } from './repair-premises.js';
import { repairRecords, unfencedLines } from './verifier-repairs.js';

// The owner is shown no more of a description than this.
const SHORT_RISK = 120;

function recoveryPlan(content, attempt) {
  // Saved notes that predate named product rules cannot be routed by the ledger.
  if (!unfencedLines(content).some(line => line.trimStart().startsWith('PREMISE ' + attempt + ' '))) return [];
  return repairPlan(content, attempt);
}

function passedHoldouts(content, attempt, failing) {
  const prefix = 'HOLDOUT ' + attempt + ' ';
  const verified = new Set();
  for (const raw of unfencedLines(content)) {
    const line = raw.trim();
    if (!line.startsWith(prefix)) continue;
    const fields = line.slice(prefix.length).split('|').map(value => value.trim());
    const [key, name, outcome] = fields;
    if (fields.length === 3 && /^[a-zA-Z][a-zA-Z0-9_.-]{0,63}$/.test(key)
      && name.length > 0 && name.length <= 120 && outcome === 'pass' && !failing.has(key)) verified.add(key);
  }
  return [...verified];
}

export function recoveryLine({run,objectiveId,stepIndex,attempt,content,checks,issueIds,prior}) {
  if (run.purpose !== 'work' || run.definition.adaptive?.intent !== 'deliver') return '';
  const plans = recoveryPlan(content, attempt);
  const byId = new Map(checks.map(check => [check.checkId, check]));
  const rules = plans.map(({key,checkIds,cases}) => {
    const [root] = checkIds;
    const check = byId.get(root);
    const issueId = issueIds.get(root);
    if (!check || !issueId) throw new Error('Missing recorded repair issue for check ' + root);
    const previous = prior.get(key);
    const risk = previous?.risk ?? check.evidence[0].split(' | ').slice(2).join(' | ');
    const examples = new Map((previous?.cases ?? []).map(item => [caseIdentity(item.name),item]));
    for (const item of cases) examples.delete(caseIdentity(item.name));
    return {key,checkIds,issueIds:[issueId],risk,cases:[...cases,...examples.values()],prior:previous?.prior ?? null};
  });
  const verified = passedHoldouts(content, attempt, new Set(rules.map(rule => rule.key)));
  if (!rules.length && !verified.length) return '';
  if (!objectiveId) throw new Error('Missing objective for adaptive recovery of run ' + run.id);
  return '\nREPAIR_RECOVERY ' + JSON.stringify({version:1,workflowRunId:run.id,objectiveId,stepIndex,attempt,rules,verified});
}

/** The same record with each description cut short. Current findings keep their full text in the repair brief. */
export function shortenRisks(line) {
  const prefix = '\nREPAIR_RECOVERY ';
  if (!line.startsWith(prefix)) throw new Error('Expected a REPAIR_RECOVERY record to shorten');
  const record = JSON.parse(line.slice(prefix.length));
  const rules = record.rules.map(rule => rule.risk === null || rule.risk.length <= SHORT_RISK ? rule
    : {...rule,risk:rule.risk.slice(0, SHORT_RISK - 1).replace(/[\uD800-\uDBFF]$/, '') + '…'});
  return prefix + JSON.stringify({...record,rules});
}

export function bounded({adaptive,content,attempt}) {
  if (!adaptive || content === null) return false;
  const {canonical} = repairRecords(content, attempt);
  return canonical.size > 0 && recoveryPlan(content, attempt)
    .reduce((count, plan) => count + plan.checkIds.length, 0) === canonical.size;
}

export function earlierRecovery(records) {
  const chains = new Map();
  const byKey = new Map();
  for (const {body: record} of records) {
    const {boardId,subject,kind,body} = record;
    const id = JSON.stringify([boardId,subject]);
    if (kind === 'repair_chain') {
      const previous = byKey.get(body.key);
      const keys = new Set(previous?.keys);
      keys.add(body.key);
      const chain = {
        keys,episode:body.episode,used:body.used,failed:[...body.priorFailed],
        risk:previous?.risk ?? body.risk,cases:new Map(previous?.cases),
        attempts:new Map(),pendingApproach:null,verified:false,
      };
      chains.set(id,chain);
      for (const key of keys) byKey.set(key,chain);
      continue;
    }
    const chain = chains.get(id);
    if (!chain) continue;
    if (kind === 'repair_link' && body.type === 'alias') {
      chain.keys.add(body.value);
      byKey.set(body.value,chain);
    } else if (kind === 'repair_example') {
      const {name,outcome} = body;
      chain.cases.set(caseIdentity(name),{name,outcome});
    } else if (kind === 'repair_attempt') {
      if (chain.attempts.has(body.n)) continue;
      chain.attempts.set(body.n,{stage:body.stage,approach:chain.pendingApproach,result:null});
      chain.pendingApproach = null;
      if (body.stage !== 'owner') chain.used = Math.max(chain.used,body.n);
    } else if (kind === 'repair_diagnosis') {
      const latest = [...chain.attempts.values()].at(-1);
      if (latest && (latest.result === null || latest.result === 'merged')) latest.approach = body.approach;
      else chain.pendingApproach = body.approach;
    } else if (kind === 'repair_outcome') {
      chain.verified ||= body.result === 'verified';
      const attempt = chain.attempts.get(body.n);
      if (!attempt || attempt.result === body.result) continue;
      attempt.result = body.result;
      if (attempt.approach !== null && ['failed','unable'].includes(body.result)) {
        const {stage,approach} = attempt;
        chain.failed.push({stage,approach});
      }
    }
  }
  return new Map([...byKey].map(([key,{episode,used,failed,risk,cases,verified}]) => [
    key,{prior:verified ? {episode:episode + 1,used:0,failed:[]} : {episode,used,failed},
      risk,cases:[...cases.values()]},
  ]));
}
