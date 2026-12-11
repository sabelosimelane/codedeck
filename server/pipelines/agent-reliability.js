import { isUuid } from '../../shared/pipeline-definitions.mjs';
import {
  lostPromptRate,
  reliabilityVerdict,
  UNSENT_DRAFT_OBSERVATION,
} from '../../shared/agent-reliability.mjs';

const DAY_MS = 86_400_000;
export const RELIABILITY_MIN_DAYS = 1;
export const RELIABILITY_MAX_DAYS = 90;
const KINDS = ['prompt_submitted', 'prompt_unclaimed', 'agent_restarted'];

function fail(message, cause) {
  throw new TypeError(`agent reliability: ${message}`, cause === undefined ? undefined : { cause });
}

function checkedAgent(row) {
  if (!isUuid(row.id)) fail(`stored agent has an invalid id`);
  if (typeof row.name !== 'string' || row.name.trim() === '') fail(`stored agent ${row.id} has no name`);
  if (!Number.isSafeInteger(row.revision) || row.revision < 1) fail(`stored agent ${row.id} has an invalid revision`);
  return row;
}

function checkedEvent(row) {
  const where = `audit row ${row.id}`;
  if (!isUuid(row.runId)) fail(`${where} has an invalid runId`);
  for (const key of ['stepIndex', 'attempt', 'pass']) {
    if (!Number.isSafeInteger(row[key]) || row[key] < 0) fail(`${where} has an invalid ${key}`);
  }
  if (!KINDS.includes(row.kind)) fail(`${where} has an unexpected kind`);
  if (row.detail !== null && typeof row.detail !== 'string') fail(`${where} has an invalid detail`);
  if (typeof row.createdAt !== 'string' || !Number.isFinite(Date.parse(row.createdAt))) fail(`${where} has an invalid createdAt`);
  let assignment;
  try {
    assignment = JSON.parse(row.assignment);
  } catch (error) {
    fail(`the attempt of ${where} has an unreadable assignment`, error);
  }
  if (!assignment || typeof assignment !== 'object') fail(`the attempt of ${where} has no assignment`);
  if (!isUuid(assignment.agentId)) fail(`the attempt of ${where} has an invalid agentId`);
  if (!Number.isSafeInteger(assignment.agentRevision) || assignment.agentRevision < 1) {
    fail(`the attempt of ${where} has an invalid agentRevision`);
  }
  return { ...row, agentId: assignment.agentId, agentRevision: assignment.agentRevision };
}

/**
 * Per saved agent, how it took the prompts of the workflow passes it ran within a window.
 * Read-only and composed on request from the run audit and the attempts' recorded agents.
 */
export function createAgentReliability(db, { now = () => new Date() } = {}) {
  if (!db) throw new Error('agent reliability: a database handle is required');
  if (typeof now !== 'function') throw new Error('agent reliability: now must be a function');
  const agents = db.prepare('SELECT id, name, revision FROM pipeline_agents ORDER BY id');
  const events = db.prepare(`
    SELECT a.id, a.runId, a.stepIndex, a.attempt, a.pass, a.kind, a.detail, a.createdAt, t.assignment
    FROM pipeline_run_audit a
    JOIN team_run_attempts t ON t.run_id = a.runId AND t.step_index = a.stepIndex AND t.attempt = a.attempt
    JOIN pipeline_runs r ON r.id = a.runId
    WHERE a.kind IN (${KINDS.map(() => '?').join(',')}) AND a.createdAt >= ? AND r.purpose <> 'eval'
    ORDER BY a.id`);

  return {
    list({ days, agentId } = {}) {
      if (!Number.isSafeInteger(days) || days < RELIABILITY_MIN_DAYS || days > RELIABILITY_MAX_DAYS) {
        fail(`days must be a whole number from ${RELIABILITY_MIN_DAYS} to ${RELIABILITY_MAX_DAYS}`);
      }
      if (agentId !== undefined && !isUuid(agentId)) fail('agentId must be a UUID');
      const since = new Date(now().getTime() - days * DAY_MS).toISOString();
      const saved = agents.all().map(checkedAgent).filter(agent => agentId === undefined || agent.id === agentId);
      const tally = new Map(saved.map(agent => [agent.id, {
        agent, passes: new Set(), lost: new Set(), drafts: new Set(), runs: new Set(), restarts: 0, lastActiveAt: null,
      }]));

      for (const event of events.all(...KINDS, since).map(checkedEvent)) {
        const entry = tally.get(event.agentId);
        if (!entry || event.agentRevision !== entry.agent.revision) continue;
        const pass = `${event.runId}:${event.stepIndex}:${event.attempt}:${event.pass}`;
        if (event.kind === 'prompt_submitted') entry.passes.add(pass);
        else if (event.kind === 'agent_restarted') entry.restarts += 1;
        else if (event.detail?.startsWith(UNSENT_DRAFT_OBSERVATION)) entry.drafts.add(pass);
        else entry.lost.add(pass);
        entry.runs.add(event.runId);
        if (entry.lastActiveAt === null || event.createdAt > entry.lastActiveAt) entry.lastActiveAt = event.createdAt;
      }

      return [...tally.values()].map(({ agent, passes, lost, drafts, runs, restarts, lastActiveAt }) => {
        // A lost or unsent prompt always belongs to a pass whose prompt was submitted.
        const lostPrompts = [...lost].filter(pass => passes.has(pass)).length;
        return {
          agentId: agent.id,
          agentName: agent.name,
          agentRevision: agent.revision,
          windowDays: days,
          passes: passes.size,
          lostPrompts,
          lostPromptRate: lostPromptRate(passes.size, lostPrompts),
          unsentDrafts: [...drafts].filter(pass => passes.has(pass)).length,
          restarts,
          runs: runs.size,
          lastActiveAt,
          verdict: reliabilityVerdict({ passes: passes.size, lostPrompts }),
        };
      });
    },
  };
}
