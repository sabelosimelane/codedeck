import { validateRepairProof } from '../../shared/repair-proof.mjs';
import { isDeepStrictEqual } from 'node:util';
import { isUuid } from '../../shared/pipeline-definitions.mjs';

function requireField(valid, name) {
  if (!valid) throw new Error('Premise proof requires valid ' + name);
}
const index = value => Number.isInteger(value) && value >= 0 && value <= 32;
const positive = value => Number.isSafeInteger(value) && value > 0;
const printable = (value, max) => typeof value === 'string' && value.trim() && value.length <= max && !/[\x00-\x1f\x7f]/.test(value);

function validate(item) {
  validateRepairProof(item,requireField);
  requireField(index(item.stepIndex),'stepIndex');
  requireField(positive(item.attempt),'attempt');
  requireField(index(item.verifierIndex) && item.verifierIndex > item.stepIndex,'verifierIndex');
  requireField(positive(item.verifierAttempt),'verifierAttempt');
  requireField(Array.isArray(item.checkIds) && item.checkIds.length && item.checkIds.every(id=>printable(id,64) && /^[\w.-]+(?:#[1-9]\d*)?$/.test(id))
    && new Set(item.checkIds).size === item.checkIds.length,'checkIds');
  requireField(typeof item.revision === 'string' && /^[a-f0-9]{64}$/.test(item.revision),'revision');
  requireField(Object.keys(item).length === 9,'proof fields');
}
function timestamp(value) {
  requireField(typeof value === 'string' && /^\d{4}-\d\d-\d\dT/.test(value) && Number.isFinite(Date.parse(value)),'createdAt');
  return value;
}

// The developer and verifier attempt keys join to the immutable assignment
// and original delivery journals. Never copy the current team's settings.
export function createPremiseProofStore(db, now) {
  db.exec(`CREATE TABLE IF NOT EXISTS pipeline_premise_proofs (
    run_id TEXT NOT NULL, step_index INTEGER NOT NULL, attempt INTEGER NOT NULL, rule_id TEXT NOT NULL,
    data TEXT NOT NULL, created_at TEXT NOT NULL, PRIMARY KEY(run_id,step_index,attempt,rule_id))`);
  const list = db.prepare('SELECT * FROM pipeline_premise_proofs WHERE run_id=? ORDER BY rowid');
  const add = db.prepare('INSERT INTO pipeline_premise_proofs VALUES (?,?,?,?,?,?)');
  function premiseProofs(runId) {
    requireField(isUuid(runId),'runId');
    return list.all(runId).map(row=>{
      requireField(typeof row.data === 'string','data');
      const item = JSON.parse(row.data);
      validate(item);
      requireField(row.run_id === runId && row.step_index === item.stepIndex && row.attempt === item.attempt && row.rule_id === item.ruleId,'journal identity');
      return {...item,createdAt:timestamp(row.created_at)};
    });
  }
  const pinPremiseProofs = db.transaction((runId,items)=>{
    const saved = premiseProofs(runId);
    requireField(Array.isArray(items) && items.length,'proof batch');
    const time = timestamp(now());
    for (const item of items) {
      validate(item);
      const match = saved.find(old=>old.stepIndex === item.stepIndex && old.attempt === item.attempt && old.ruleId === item.ruleId);
      if (match) {
        const {createdAt,...old} = match;
        if (!isDeepStrictEqual(old,item)) throw new Error('Premise proof changed for ' + item.ruleId);
      } else add.run(runId,item.stepIndex,item.attempt,item.ruleId,JSON.stringify(item),time);
    }
  });
  return {premiseProofs,pinPremiseProofs};
}
