import { createDeliveryJournal } from './verification-deliveries.js';
import { repairFindings } from './repair-evidence.js';
import { isUuid } from '../../shared/pipeline-definitions.mjs';
import { isDeepStrictEqual } from 'node:util';

export const REPAIR_CLASSES = ['implementation', 'missing', 'integration', 'specification', 'verification', 'infrastructure', 'baseline', 'unresolved'];
export const CHECK_ID = /^[a-zA-Z0-9_.:#-]{1,256}$/;
const positive = value => Number.isSafeInteger(value) && value > 0;
const singleLine = (text, size) => typeof text === 'string' && text.trim() && text.length <= size && !/[\x00-\x1f\x7f]/.test(text);
function requireField(ok, field) {
  if (!ok) throw new Error('Repair journal: invalid ' + field);
}

export function checkCause(value) {
  requireField(value?.checkId === '@remaining-tasks' || (typeof value?.checkId === 'string' && CHECK_ID.test(value.checkId)), 'checkId');
  requireField(REPAIR_CLASSES.includes(value.classification), 'classification');
  requireField(singleLine(value.reason, 1000), 'reason');
}

function checkEntry(runId, row, kind, createdAt) {
  requireField(isUuid(runId), 'runId');
  requireField(Number.isInteger(row?.stepIndex) && row.stepIndex >= 0 && row.stepIndex <= 32, 'stepIndex');
  requireField(positive(row.attempt), 'attempt');
  requireField(typeof createdAt === 'string' && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,3})?(?:Z|[+-]\d\d:\d\d)$/.test(createdAt)
    && Number.isFinite(Date.parse(createdAt)), 'createdAt');
  if (kind === 'request') {
    requireField(singleLine(row.stepName, 64), 'stepName');
    checkCause(row);
  } else {
    requireField(positive(row.pass) && row.pass <= 100, 'pass');
    requireField(isUuid(row.agentId), 'agentId');
    requireField(positive(row.agentRevision) || (row.agentRevision === null && row.teamId === null), 'agentRevision');
    requireField(row.teamId === null || isUuid(row.teamId), 'teamId');
    requireField(row.teamId === null ? row.teamRevision === null : positive(row.teamRevision), 'teamRevision');
    requireField(Array.isArray(row.checkIds) && row.checkIds.every(id => typeof id === 'string' && CHECK_ID.test(id))
      && new Set(row.checkIds).size === row.checkIds.length, 'checkIds');
  }
  return { ...row, createdAt };
}

export function evidencePath(raw) {
  return raw.replace(/^\.\//, '').replace(/(?::[1-9]\d*(?::[1-9]\d*|-[1-9]\d*)?|#L[1-9]\d*(?:-L[1-9]\d*)?)$/, '');
}

// Project a location only when every observation identifies the same file and line.
export function evidenceLocation(evidence) {
  let location = null, line = null;
  for (const [index, item] of evidence.entries()) {
    const raw = item.split(' | ', 2)[1];
    const part = /(?::|#L)([1-9]\d*)(?::[1-9]\d*|-L?[1-9]\d*)?$/.exec(raw);
    const path = evidencePath(raw);
    const safe = path.split('/').every(piece => /^[\p{L}\p{N}._@+-]+$/u.test(piece) && piece !== '.' && piece !== '..');
    const number = Number(part?.[1]);
    if (!safe || (index && path !== location)) return {location:null, line:null};
    location = path;
    line = Number.isSafeInteger(number) && (!index || line === number) ? number : null;
  }
  return {location, line};
}

const fields = new Set(['stepIndex','stepName','attempt','candidateDigest','checkId','canonicalCheckId','classification','reason',
  'evidence','location','line','impact','originals']);

function checkBatch(runId, rows, createdAt) {
  requireField(Array.isArray(rows) && rows.length > 0, 'obligations');
  const checks = new Map();
  for (const row of rows) {
    checkEntry(runId,row,'request',createdAt);
    requireField(Object.keys(row).every(key=>fields.has(key)), 'unknown obligation field');
    requireField(row.stepIndex === rows[0].stepIndex && row.stepName === rows[0].stepName && row.attempt === rows[0].attempt, 'attempt identity');
    requireField(row.candidateDigest === rows[0].candidateDigest && (row.candidateDigest === null ||
      (typeof row.candidateDigest === 'string' && /^[a-f0-9]{64}$/.test(row.candidateDigest))), 'candidateDigest');
    requireField(!checks.has(row.checkId), 'duplicate checkId');
    checks.set(row.checkId,row.canonicalCheckId);
    requireField(Array.isArray(row.evidence) && row.evidence.every(line=>typeof line === 'string' && line.startsWith(row.checkId+' | ')), 'evidence');
    try {
      const normalized = repairFindings(row.evidence.map(item=>'REPAIR 1 '+item).join('\n'), 1);
      requireField(isDeepStrictEqual(normalized,row.evidence), 'evidence');
    } catch { throw new Error('Repair journal: invalid evidence for '+row.checkId); }
    const {location,line} = evidenceLocation(row.evidence);
    requireField(row.location === location, 'location');
    requireField(row.line === line, 'line');
    requireField([null,'product','test','evidence'].includes(row.impact), 'impact');
    requireField(Array.isArray(row.originals) && new Set(row.originals).size === row.originals.length
      && row.originals.every(value=>typeof value === 'string' && isUuid(value.slice(0,36)) && /^\/P[1-9]\d*$/.test(value.slice(36))), 'originals');
    if (!row.evidence.length) requireField(row.checkId === row.canonicalCheckId && !row.originals.length && row.impact === null, 'closure evidence');
  }
  for (const root of checks.values()) requireField(checks.has(root) && checks.get(root) === root,'canonicalCheckId');
  return rows;
}

// Keep owner snapshots separate from editable definitions and private reasons
// separate from public audit summaries. Retrying a transition never reassigns it.
export function createRepairJournal(db, now) {
  db.exec(`CREATE TABLE IF NOT EXISTS pipeline_developer_handoffs (
    run_id TEXT NOT NULL, step_index INTEGER NOT NULL, attempt INTEGER NOT NULL, pass INTEGER NOT NULL,
    agent_id TEXT NOT NULL, agent_revision INTEGER, team_id TEXT, team_revision INTEGER,
    check_ids TEXT NOT NULL, created_at TEXT NOT NULL, PRIMARY KEY(run_id,step_index,attempt,pass)
  );
  CREATE TABLE IF NOT EXISTS pipeline_verification_causes (
    run_id TEXT NOT NULL, step_index INTEGER NOT NULL, step_name TEXT NOT NULL, attempt INTEGER NOT NULL,
    check_id TEXT NOT NULL, classification TEXT NOT NULL, reason TEXT NOT NULL, created_at TEXT NOT NULL,
    PRIMARY KEY(run_id,step_index,attempt,check_id)
  );
  CREATE TABLE IF NOT EXISTS pipeline_verification_obligations (
    run_id TEXT NOT NULL, step_index INTEGER NOT NULL, attempt INTEGER NOT NULL, obligations TEXT NOT NULL,
    created_at TEXT NOT NULL, dispatched_at TEXT, PRIMARY KEY(run_id,step_index,attempt)
  );`);
  const handoff = db.prepare('INSERT INTO pipeline_developer_handoffs VALUES (?,?,?,?,?,?,?,?,?,?) ON CONFLICT DO NOTHING');
  const request = db.prepare('INSERT INTO pipeline_verification_causes VALUES (?,?,?,?,?,?,?,?) ON CONFLICT DO NOTHING');
  const owners = db.prepare('SELECT * FROM pipeline_developer_handoffs WHERE run_id=? ORDER BY created_at,rowid');
  const causes = db.prepare('SELECT * FROM pipeline_verification_causes WHERE run_id=? ORDER BY created_at,rowid');
  function developerHandoffs(runId) {
    requireField(isUuid(runId), 'runId');
    return owners.all(runId).map(row => {
      let checkIds;
      try { checkIds = JSON.parse(row.check_ids); }
      catch { throw new Error('Repair journal: invalid checkIds'); }
      return checkEntry(row.run_id, {stepIndex:row.step_index, attempt:row.attempt, pass:row.pass,
        agentId:row.agent_id, agentRevision:row.agent_revision, teamId:row.team_id, teamRevision:row.team_revision,
        checkIds}, 'handoff', row.created_at);
    });
  }
  const batches = db.prepare('SELECT * FROM pipeline_verification_obligations WHERE run_id=? ORDER BY created_at,rowid');
  const batch = db.prepare('SELECT * FROM pipeline_verification_obligations WHERE run_id=? AND step_index=? AND attempt=?');
  const insert = db.prepare('INSERT INTO pipeline_verification_obligations VALUES (?,?,?,?,?,NULL)');
  function unpack(record) {
    let rows;
    try { rows = JSON.parse(record.obligations); }
    catch { throw new Error('Repair journal: invalid obligations'); }
    checkBatch(record.run_id,rows,record.created_at);
    requireField(record.step_index === rows[0].stepIndex && record.attempt === rows[0].attempt, 'attempt identity');
    if (record.dispatched_at !== null) checkEntry(record.run_id,rows[0],'request',record.dispatched_at);
    return rows;
  }
  function pinCause(runId,row,stamp) {
    checkEntry(runId,row,'request',stamp);
    request.run(runId,row.stepIndex,row.stepName,row.attempt,row.checkId,row.classification,row.reason,stamp);
  }
  const pinBatch = db.transaction((runId,rows,closure=false)=>{
    const stamp = now();
    checkBatch(runId,rows,stamp);
    const {stepIndex,attempt} = rows[0];
    const prior = batch.get(runId,stepIndex,attempt);
    if (prior) {
      const recorded = unpack(prior);
      if (!closure) {
        requireField(isDeepStrictEqual(recorded.filter(row=>row.evidence.length),rows), 'obligation identity');
        return;
      }
      // Closure may add a missing check but must never replace the verifier's findings.
      rows = rows.filter(row=>!recorded.some(existing=>existing.checkId === row.checkId));
      if (!rows.length) return;
      requireField(prior.dispatched_at === null, 'dispatched obligation identity');
      checkBatch(runId,[...recorded,...rows],stamp);
      db.prepare('UPDATE pipeline_verification_obligations SET obligations=? WHERE run_id=? AND step_index=? AND attempt=?')
        .run(JSON.stringify([...recorded,...rows]),runId,stepIndex,attempt);
    } else {
      insert.run(runId,stepIndex,attempt,JSON.stringify(rows),stamp);
    }
    for (const row of rows) pinCause(runId,row,stamp);
  });
  const markVerificationDispatched = db.transaction((runId,stepIndex,attempt,checkIds)=>{
    requireField(isUuid(runId),'runId');
    requireField(Number.isInteger(stepIndex) && stepIndex >= 0 && stepIndex <= 32,'stepIndex');
    requireField(positive(attempt),'attempt');
    const record = batch.get(runId,stepIndex,attempt);
    requireField(record && Array.isArray(checkIds),'recorded checks');
    const rows = unpack(record);
    requireField(isDeepStrictEqual(rows.map(row=>row.checkId).sort(),[...checkIds].sort()),'recorded checks');
    if (record.dispatched_at === null) {
      const stamp = now();
      checkEntry(runId,rows[0],'request',stamp);
      db.prepare('UPDATE pipeline_verification_obligations SET dispatched_at=? WHERE run_id=? AND step_index=? AND attempt=?')
        .run(stamp,runId,stepIndex,attempt);
    }
  });
  return {
    ...createDeliveryJournal(db,now),
    developerHandoffs,
    pinDeveloperHandoff(runId, value) {
      const row = checkEntry(runId, value, 'handoff', now());
      const {changes} = handoff.run(runId,row.stepIndex,row.attempt,row.pass,row.agentId,row.agentRevision,
        row.teamId,row.teamRevision,JSON.stringify(row.checkIds),row.createdAt);
      if (!changes) {
        const prior = developerHandoffs(runId).find(item => item.stepIndex === row.stepIndex && item.attempt === row.attempt && item.pass === row.pass);
        requireField(prior && isDeepStrictEqual({...row,createdAt:prior.createdAt}, prior), 'handoff identity');
      }
    },
    pinVerification(runId, value) {
      if (Array.isArray(value)) pinBatch(runId,value);
      else pinCause(runId,value,now());
    },
    pinClosureRepairs(runId,step,repairs) {
      requireField(Array.isArray(repairs),'repairs');
      pinBatch(runId,repairs.map(({checkId,classification,reason})=>({
        ...step,checkId,canonicalCheckId:checkId,classification,reason,
        location:null,line:null,originals:[],impact:null,evidence:[],
      })),true);
    },
    markVerificationDispatched,
    verificationObligations(runId) {
      requireField(isUuid(runId),'runId');
      return batches.all(runId).flatMap(record=>unpack(record).map(row=>({
        ...row,createdAt:record.created_at,dispatchedAt:record.dispatched_at,
      })));
    },
    verificationCauses(runId) {
      requireField(isUuid(runId), 'runId');
      return causes.all(runId).map(row => checkEntry(row.run_id, {stepIndex:row.step_index,stepName:row.step_name,
        attempt:row.attempt,checkId:row.check_id,classification:row.classification,reason:row.reason},'request',row.created_at));
    },
  };
}
