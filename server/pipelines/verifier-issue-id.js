import { createHash } from 'node:crypto';
import { isUuid } from '../../shared/pipeline-definitions.mjs';
import { CHECK_ID } from './repair-accountability.js';

// Keep the canonical check's existing review key stable across grouping and restarts.
export function verifierIssueId(workflowRunId, stepIndex, attempt, checkId) {
  if (!isUuid(workflowRunId)) throw new TypeError('Verifier issue requires a workflow run UUID');
  if (!Number.isInteger(stepIndex) || stepIndex < 0 || stepIndex > 32)
    throw new TypeError('Verifier issue requires a valid step index for ' + workflowRunId);
  if (!Number.isSafeInteger(attempt) || attempt < 1)
    throw new TypeError('Verifier issue requires a positive attempt for ' + workflowRunId);
  if (checkId !== '@remaining-tasks' && !(typeof checkId === 'string' && CHECK_ID.test(checkId)))
    throw new TypeError('Verifier issue requires a check ID for ' + workflowRunId);
  return createHash('sha256').update(JSON.stringify([workflowRunId, stepIndex, attempt, checkId])).digest('hex');
}
