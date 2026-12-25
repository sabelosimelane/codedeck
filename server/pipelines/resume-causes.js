import { isUuid } from '../../shared/pipeline-definitions.mjs';
import { parseResumeCause, RESUME_CAUSE_KINDS } from '../../shared/resume-cause.mjs';

const DAY_MS = 86_400_000;
export const RESUME_CAUSES_MIN_DAYS = 1;
export const RESUME_CAUSES_MAX_DAYS = 90;
/** Rows written before a Resume recorded its cause. */
const UNRECORDED = 'unrecorded';
export const RESUME_CAUSE_ROWS = [...RESUME_CAUSE_KINDS, UNRECORDED];

function fail(message) {
  throw new TypeError(`resume causes: ${message}`);
}

/** The stored row with its cause's kind. A failure names the row, never what the row says. */
function checkedResume(row, since, end) {
  const where = `audit row ${row.id}`;
  if (!isUuid(row.runId)) fail(`${where} has an invalid runId`);
  const time = typeof row.createdAt === 'string' ? Date.parse(row.createdAt) : NaN;
  if (!Number.isFinite(time)) fail(`${where} has an invalid createdAt`);
  if (time < since || time > end) return null;
  let cause;
  try {
    cause = parseResumeCause(row.detail);
  } catch (error) {
    fail(`${where} has an invalid detail (${error.message})`);
  }
  return { runId: row.runId, createdAt: row.createdAt, time, kind: cause?.kind ?? UNRECORDED };
}

/**
 * How often the owner resumed a run within a window, by what it was resumed from.
 * Read-only and composed on request from the run audit; a cause nobody resumed from has zeroes.
 */
export function createResumeCauses(db, { now = () => new Date() } = {}) {
  if (!db) throw new Error('resume causes: a database handle is required');
  if (typeof now !== 'function') throw new Error('resume causes: now must be a function');

  return {
    list({ days, kind } = {}) {
      if (!Number.isSafeInteger(days) || days < RESUME_CAUSES_MIN_DAYS || days > RESUME_CAUSES_MAX_DAYS) {
        fail(`days must be a whole number from ${RESUME_CAUSES_MIN_DAYS} to ${RESUME_CAUSES_MAX_DAYS}`);
      }
      if (kind !== undefined && !RESUME_CAUSE_ROWS.includes(kind)) fail(`kind must be one of ${RESUME_CAUSE_ROWS.join(', ')}`);
      const end = Date.parse(now().toISOString());
      const since = end - days * DAY_MS;
      // Validate with the audit reader's clock format before testing membership by instant.
      const resumes = [];
      const rows = db.prepare(`
        SELECT a.id, a.runId, a.detail, a.createdAt
        FROM pipeline_run_audit a JOIN pipeline_runs r ON r.id = a.runId
        WHERE a.kind = 'resume' AND r.purpose <> 'eval'
        ORDER BY a.id`).iterate();
      for (const row of rows) {
        const resume = checkedResume(row, since, end);
        if (resume) resumes.push(resume);
      }

      return RESUME_CAUSE_ROWS.filter(row => kind === undefined || row === kind).map(row => {
        const matching = resumes.filter(resume => resume.kind === row);
        return {
          kind: row,
          windowDays: days,
          resumes: matching.length,
          runs: new Set(matching.map(resume => resume.runId)).size,
          lastResumedAt: matching.reduce((last, item) => !last || item.time > last.time ? item : last, null)?.createdAt ?? null,
        };
      });
    },
  };
}
