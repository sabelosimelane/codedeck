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
  return {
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
      const row = checkEntry(runId, value, 'request', now());
      request.run(runId,row.stepIndex,row.stepName,row.attempt,row.checkId,row.classification,row.reason,row.createdAt);
    },
    verificationCauses(runId) {
      requireField(isUuid(runId), 'runId');
      return causes.all(runId).map(row => checkEntry(row.run_id, {stepIndex:row.step_index,stepName:row.step_name,
        attempt:row.attempt,checkId:row.check_id,classification:row.classification,reason:row.reason},'request',row.created_at));
    },
  };
}
