import {parseLaunchCommand} from '../../shared/agent-presets.mjs';
import { isAbsolute } from 'node:path';
import { isUuid } from '../../shared/pipeline-definitions.mjs';

// signal_held is no longer written; it stays so the rows written while it was stay readable.
const kinds = new Set(('created start step_running turn_started pass_limit needs_input input_received step_complete approval_requested approve send_back loop_back limit_reached limit_cleared error stop continue resume terminal_reopened agent_restarted agent_switched quota_takeover owner_checks_settled finish_open interrupted prompt_submitted prompt_unclaimed work_observed disposition_requested signal_premature evidence_correction review_handoff signal_held signal_accepted observation_unavailable observation_restored verification_report build_receipt check_passed check_repairs check_empty verifier_queued verifier_ready').split(' '));
function check(field, valid) {
  if (!valid) throw new TypeError(`Invalid run audit ${field}`);
}

export function checkAuditTiming(row) {
  check('event', row !== null && typeof row === 'object' && !Array.isArray(row));
  check('stepIndex', Number.isInteger(row.stepIndex) && row.stepIndex >= 0 && row.stepIndex <= 32);
  check('kind', kinds.has(row.kind));
  check('detail', row.detail === null || (typeof row.detail === 'string' && row.detail.length <= 2000));
  check('createdAt', typeof row.createdAt === 'string' && Number.isFinite(Date.parse(row.createdAt)));
}

function checked(row) {
  checkAuditTiming(row);
  check('runId', isUuid(row.runId));
  for (const key of ['attempt','pass']) check(key, Number.isSafeInteger(row[key]) && row[key] >= 0);
  for (const key of ['host','agentName']) check(key, typeof row[key] === 'string' && row[key].trim() !== '');
  check('worktreePath', typeof row.worktreePath === 'string' && isAbsolute(row.worktreePath));
  for (const key of ['sessionId','model','effort']) check(key, row[key] === null || (typeof row[key] === 'string' && row[key].trim() !== ''));
  return row;
}

function checkStoredEvent(row) {
  check('id', Number.isSafeInteger(row.id) && row.id > 0);
  checked(row);
}

// The retry is journalled on the attempt that ended, and names the next attempt.
export function testRetryKind(detail, attempt) {
  if (detail?.startsWith('Test progress retry ' + attempt + ' ')) return 'progress';
  if (detail?.startsWith('Test correction retry ' + attempt + ' ')) return 'correction';
  return null;
}

export function createRunAudit(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS pipeline_run_audit(
    id INTEGER PRIMARY KEY, runId TEXT NOT NULL, stepIndex INTEGER NOT NULL, attempt INTEGER NOT NULL, pass INTEGER NOT NULL,
    host TEXT NOT NULL, worktreePath TEXT NOT NULL, sessionId TEXT, agentName TEXT NOT NULL,
    model TEXT, effort TEXT, kind TEXT NOT NULL, detail TEXT, createdAt TEXT NOT NULL);
    CREATE INDEX IF NOT EXISTS pipeline_audit_run ON pipeline_run_audit(runId,stepIndex,id);`);
  const append = db.prepare(`INSERT INTO pipeline_run_audit(runId,stepIndex,attempt,pass,host,worktreePath,sessionId,agentName,model,effort,kind,detail,createdAt)
    VALUES(@runId,@stepIndex,@attempt,@pass,@host,@worktreePath,@sessionId,@agentName,@model,@effort,@kind,@detail,@createdAt)`);
  // The consecutive progress window resets on a stop. A premise history spans
  // owner decisions and keeps all accepted rounds for the same verifier.
  function acceptedAttempts(runId, stepIndex, limit) {
    check('runId',isUuid(runId));
    check('stepIndex',Number.isInteger(stepIndex) && stepIndex >= 0 && stepIndex <= 32);
    const rows = db.prepare(`SELECT * FROM pipeline_run_audit WHERE runId=? AND stepIndex=?
      AND kind IN ('loop_back','limit_reached','stop') ORDER BY id DESC`).iterate(runId,stepIndex);
    const attempts = [];
    for (const row of rows) {
      checked(row);
      if (row.kind === 'stop') {
        if (limit !== null) break;
        continue;
      }
      // A controller retry consumes a round, but has no accepted judgement.
      if (testRetryKind(row.detail, row.attempt + 1)) continue;
      attempts.push(row.attempt);
      if (attempts.length === limit) break;
    }
    return attempts.reverse();
  }
  return {
    append(run, event, createdAt) {
      const stepIndex = run.currentStepIndex;
      const step = run.steps[stepIndex];
      const agent = run.definition.steps[stepIndex].agent;
      // Store only an explicit model or effort option. Launch commands may contain credentials.
      const preset = parseLaunchCommand(agent.launchCommand);
      const model = preset?.model || null;
      const effort = preset?.effort || null;
      append.run(checked({runId:run.id,stepIndex,attempt:step.attempt,pass:step.iteration,host:run.host,worktreePath:run.worktreePath,
        sessionId:step.sessionId,agentName:agent.name,model,effort,kind:event.kind,detail:event.detail,createdAt}));
    },
    verificationAttempts(runId,stepIndex,limit) {
      check('limit',Number.isInteger(limit) && limit >= 1 && limit <= 100);
      return acceptedAttempts(runId, stepIndex, limit);
    },
    acceptedVerificationAttempts(runId, stepIndex) {
      return acceptedAttempts(runId, stepIndex, null);
    },
    // Resumes and agent restarts change the executing attempt, not the assignment.
    repairAssignmentAttempt(runId, stepIndex) {
      check('runId', isUuid(runId));
      check('stepIndex', Number.isInteger(stepIndex) && stepIndex >= 0 && stepIndex <= 32);
      const start = db.prepare(`SELECT * FROM pipeline_run_audit WHERE runId=? AND stepIndex=?
        AND kind='start' ORDER BY id DESC LIMIT 1`).get(runId, stepIndex);
      if (!start) throw new Error(`Missing run audit start for run ${runId} step ${stepIndex}`);
      checkStoredEvent(start);
      check('start attempt', start.attempt > 0);
      return start.attempt;
    },
    acceptedRepairContinue(runId, stepIndex, attempt, pass) {
      check('runId', isUuid(runId));
      check('stepIndex', Number.isInteger(stepIndex) && stepIndex >= 0 && stepIndex <= 32);
      check('attempt', Number.isSafeInteger(attempt) && attempt > 0);
      check('pass', Number.isSafeInteger(pass) && pass > 0);
      // Read the run's tail before checking coordinates. Newer activity anywhere
      // in the run invalidates an earlier failed handoff.
      const rows = db.prepare('SELECT * FROM pipeline_run_audit WHERE runId=? ORDER BY id DESC LIMIT 2').all(runId);
      rows.forEach(checkStoredEvent);
      const [failure, signal] = rows;
      return failure?.kind === 'error' && signal?.kind === 'signal_accepted' && signal.detail === 'CONTINUE'
        && rows.every(row => row.stepIndex === stepIndex && row.attempt === attempt && row.pass === pass);
    },
    timingEvents(runId) {
      check('runId',isUuid(runId));
      return db.prepare('SELECT stepIndex, kind, detail, createdAt FROM pipeline_run_audit WHERE runId=? ORDER BY id').all(runId);
    },
    lastDetail(runId,stepIndex,kind) {
      check('runId',isUuid(runId));
      check('stepIndex',Number.isInteger(stepIndex) && stepIndex >= 0 && stepIndex <= 32);
      check('kind',kinds.has(kind));
      return db.prepare('SELECT detail FROM pipeline_run_audit WHERE runId=? AND stepIndex=? AND kind=? ORDER BY id DESC LIMIT 1').get(runId,stepIndex,kind)?.detail ?? null;
    },
    lastDetailOf(runId,stepIndex,ofKinds) {
      check('runId',isUuid(runId));
      check('stepIndex',Number.isInteger(stepIndex) && stepIndex >= 0 && stepIndex <= 32);
      if (!Array.isArray(ofKinds) || ofKinds.length === 0 || !ofKinds.every(kind => kinds.has(kind))) throw new TypeError('Invalid run audit kinds');
      const placeholders = ofKinds.map(() => '?').join(',');
      return db.prepare(`SELECT detail FROM pipeline_run_audit WHERE runId=? AND stepIndex=? AND kind IN (${placeholders}) ORDER BY id DESC LIMIT 1`).get(runId,stepIndex,...ofKinds)?.detail ?? null;
    },
    // The most recent of these kinds for the run, whichever step it was filed under.
    lastKindOf(runId,ofKinds) {
      check('runId',isUuid(runId));
      if (!Array.isArray(ofKinds) || ofKinds.length === 0 || !ofKinds.every(kind => kinds.has(kind))) throw new TypeError('Invalid run audit kinds');
      const placeholders = ofKinds.map(() => '?').join(',');
      return db.prepare(`SELECT kind FROM pipeline_run_audit WHERE runId=? AND kind IN (${placeholders}) ORDER BY id DESC LIMIT 1`).get(runId,...ofKinds)?.kind ?? null;
    },
    page(runId, {page,size,direction,stepIndex}) {
      check('runId',isUuid(runId));
      check('page',Number.isSafeInteger(page) && page >= 0 && page <= 100000);
      check('size',Number.isInteger(size) && size >= 1 && size <= 100);
      check('direction',['asc','desc'].includes(direction));
      check('stepIndex',stepIndex === null || (Number.isInteger(stepIndex) && stepIndex >= 0 && stepIndex <= 32));
      const where = 'WHERE runId = ?' + (stepIndex === null ? '' : ' AND stepIndex = ?');
      const params = stepIndex === null ? [runId] : [runId,stepIndex];
      const total = db.prepare(`SELECT count(*) AS n FROM pipeline_run_audit ${where}`).get(...params).n;
      const data = db.prepare(`SELECT * FROM pipeline_run_audit ${where} ORDER BY id ${direction} LIMIT ? OFFSET ?`).all(...params,size,page*size);
      data.forEach(checkStoredEvent);
      return {data,page:{currentPage:page,size,totalElements:total,totalPages:Math.ceil(total/size),hasNextPage:(page+1)*size<total}};
    },
  };
}
