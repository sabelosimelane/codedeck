import { designPauseAssessments, repairClasses } from '../../shared/crew-quality.mjs';
import { isUuid } from '../../shared/pipeline-definitions.mjs';
import { CrewSettingsError } from '../crew-settings.js';

const piece = (value) =>
  typeof value === 'string' &&
  value.length <= 64 &&
  isUuid(value.slice(0, 36)) &&
  /^\/P[1-9]\d*$/.test(value.slice(36));
const step = (value) =>
  typeof value === 'string' &&
  /^step\/(?:[0-9]|[12][0-9]|3[0-2])\/[1-9]\d*$/.test(value) &&
  Number.isSafeInteger(Number(value.split('/')[2]));
const fields = ['workflowRunId', 'crewRunId', 'repairId', 'classification', 'originals', 'reason', 'version', 'designPause'];
export function validateReview(value) {
  const errors = [];
  const check = (ok, name, detail) => {
    if (!ok) errors.push(name + ': ' + detail);
  };
  const obj = value && typeof value === 'object' && !Array.isArray(value);
  check(
    obj && Object.keys(value).every((key) => fields.includes(key)),
    'body',
    'Supply a review with only known fields',
  );
  const { workflowRunId, crewRunId, repairId, classification, originals, reason, version } = obj ? value : {};
  check(workflowRunId === null || isUuid(workflowRunId), 'workflowRunId', 'Use a workflow UUID or null');
  check(crewRunId === null || isUuid(crewRunId), 'crewRunId', 'Use a board UUID or null');
  check((workflowRunId === null) !== (crewRunId === null), 'scope', 'Supply exactly one run ID');
  check(
    piece(repairId) || (typeof repairId === 'string' && /^[a-f0-9]{64}$/.test(repairId)),
    'repairId',
    'Use a recorded repair ID',
  );
  const assessed = obj && Object.hasOwn(value, 'designPause');
  if (assessed) {
    check(isUuid(workflowRunId) && typeof repairId === 'string' && /^[a-f0-9]{64}$/.test(repairId) &&
      designPauseAssessments.includes(value.designPause), 'designPause',
    'Choose useful or unnecessary only for a verifier repair');
  }
  check(repairClasses.includes(classification), 'classification', 'Choose a repair classification');
  const noTarget = ['baseline', 'infrastructure', 'unresolved'].includes(classification);
  check(
    Array.isArray(originals) &&
      originals.length <= 1000 &&
      new Set(originals).size === originals.length &&
      (noTarget
        ? originals.length === 0
        : originals.length > 0 && (originals.every(piece) || (originals.length === 1 && (
          step(originals[0]) || (classification === 'missing' && piece(repairId) &&
            originals[0] === repairId.slice(0, 36) + '/P0')
        )))),
    'originals',
    'Name distinct original pieces or one earlier step and attempt. Leave exceptions and unresolved cases empty',
  );
  check(
    typeof reason === 'string' &&
      reason.trim() &&
      reason.length <= 1000 &&
      !/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(reason),
    'reason',
    'Supply evidence in 1–1000 characters',
  );
  check(
    Number.isSafeInteger(version) && version >= 0 && version < Number.MAX_SAFE_INTEGER,
    'version',
    'Use the displayed review version',
  );
  if (errors.length) throw new CrewSettingsError('Invalid repair review', 400, errors);
  return { workflowRunId, crewRunId, repairId, classification, originals, reason, version,
    ...(assessed && { designPause: value.designPause }) };
}

// Append-only. A correction never overwrites the source finding or earlier decisions.
export function createRepairReviews(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS repair_reviews (
    repair_id TEXT NOT NULL, version INTEGER NOT NULL, decision TEXT NOT NULL,
    recorded_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, PRIMARY KEY(repair_id,version)
  )`);
  const read = db.prepare(
    'SELECT version,decision FROM repair_reviews WHERE repair_id=? ORDER BY version DESC LIMIT 1',
  );
  const insert = db.prepare('INSERT INTO repair_reviews(repair_id,version,decision) VALUES (?,?,?)');
  function latest(id) {
    const row = read.get(id);
    if (!row) return null;
    let decision;
    try {
      decision = validateReview(JSON.parse(row.decision));
    } catch {
      throw new Error('Invalid stored review for repair ' + id);
    }
    if (decision.repairId !== id || row.version !== decision.version + 1)
      throw new Error('Invalid stored review identity for repair ' + id);
    return { ...decision, version: row.version };
  }
  const save = db.transaction((value) => {
    const review = validateReview(value);
    const { repairId, version } = review;
    if ((latest(repairId)?.version ?? 0) !== version)
      throw new CrewSettingsError('This repair was reviewed elsewhere. Refresh before saving.', 409);
    insert.run(repairId, version + 1, JSON.stringify(review));
    return { version: version + 1 };
  });
  // A board with a reviewed cross-board link needs its workflow's evidence
  // even when no verifier has written a note yet. Resolve the latest version
  // again when counting, so superseded decisions cannot contribute.
  const referenced = db.prepare(
    'SELECT 1 FROM repair_reviews WHERE instr(decision, ?) AND instr(decision, ?) LIMIT 1',
  );
  return {
    latest,
    save: save.immediate,
    references: (workflow, board) => Boolean(referenced.get(workflow, board + '/P')),
  };
}
