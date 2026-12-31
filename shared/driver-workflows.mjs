// Driver workflows: a second path beside pipeline workflows. The driver follows an outline
// and opens the workers that outline names. For now there is one built-in, Defect fix.
import { AGENT_PRESETS, launchCommandAtEffort, launchCommandEfforts, parseLaunchCommand } from './agent-presets.mjs';
import { isUuid } from './pipeline-definitions.mjs';
import { DRIVER_LIMITS, effortError, normalizeText, parseDriverPreset, storedEffortError, uuidError } from './terminal-driver.mjs';

const WORKER_EFFORTS = Object.freeze([...new Set(AGENT_PRESETS.flatMap(preset => preset.efforts))]);
const workerStoredEffortError = effort => (
  effort === null || WORKER_EFFORTS.includes(effort) ? null : 'Must be a known effort or null'
);

export const DRIVER_WORKFLOW_IDS = Object.freeze(['defect-fix']);
export const TASK_DRIVER_WORKER_ROLES = Object.freeze(['investigator', 'fixer', 'reviewer']);
export const TASK_DRIVER_ROLES = Object.freeze(['driver', ...TASK_DRIVER_WORKER_ROLES]);
export const TASK_DRIVER_STATES = Object.freeze(['driving', 'stopped']);
export const TASK_DRIVER_ACTIVITIES = Object.freeze(['waiting_for_agent', 'deciding', 'sending', 'launching', 'blocked']);
export const TASK_DRIVER_ACTIONS = Object.freeze(['open_worker', 'prompt', 'close_worker', 'accept_review', 'ask_owner', 'done']);
export const TASK_DRIVER_STOP_REASONS = Object.freeze(['owner', 'end_state_reached', 'session_ended', 'driver_failed', 'task_ended']);
export const TASK_DRIVER_WORKER_STATUSES = Object.freeze(['idle', 'launching', 'working', 'settled', 'closed']);

export const DEFECT_FIX_OUTLINE = [
  'Investigate at max effort. Look at the code and form a hypothesis. Then check logs and, if this looks like a regression, the past commits that could have caused it. If logs or history contradict the hypothesis, or leave it thin, dig further. Repeat until the cause and the permanent remedy are solid. Do not start the fix before that.',
  'Then start the fixer at the nominated medium effort. Hand over the confirmed cause and the intended permanent fix. The fix must be permanent, with tests that would have caught this regression.',
  'Then open the reviewer in its own terminal. Give it the original bug and the bar that this must never happen again. Do not give it the investigator or fixer story as truth. If the review fails, send that report back to the fixer and review again.',
  'Only after the reviewer accepts: commit, ship, and deploy. This outline names those steps and says not to involve the owner, so they may be approved once the work is verified. A failed check still stops the ship.',
].join('\n\n');

export const DEFECT_FIX = Object.freeze({
  id: 'defect-fix',
  name: 'Defect fix',
  description: 'Investigate the cause, fix it permanently, review independently, then ship.',
  outline: DEFECT_FIX_OUTLINE,
  roles: Object.freeze([
    Object.freeze({ id: 'driver', name: 'Driver', defaultEffort: null, decisionMaker: true }),
    Object.freeze({ id: 'investigator', name: 'Investigator', defaultEffort: 'max', decisionMaker: false }),
    Object.freeze({ id: 'fixer', name: 'Fixer', defaultEffort: 'medium', decisionMaker: false }),
    Object.freeze({ id: 'reviewer', name: 'Reviewer', defaultEffort: 'high', decisionMaker: false }),
  ]),
});

const WORKFLOWS = Object.freeze([DEFECT_FIX]);

export function listDriverWorkflows() {
  return WORKFLOWS.map(workflow => ({
    id: workflow.id,
    name: workflow.name,
    description: workflow.description,
    outline: workflow.outline,
    roles: workflow.roles.map(role => ({ ...role })),
  }));
}

export function getDriverWorkflow(id) {
  return WORKFLOWS.find(workflow => workflow.id === id) ?? null;
}

const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);

function roleChoiceErrors(field, value, { decisionMaker }) {
  if (!isObject(value)) return [{ field, message: 'Choose an agent and effort' }];
  const errors = [];
  const allowed = ['agentId', 'effort', 'agentRevision'];
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) errors.push({ field: `${field}.${key}`, message: 'Unexpected field' });
  }
  const idError = uuidError(value.agentId);
  if (idError) errors.push({ field: `${field}.agentId`, message: idError });
  const effortProblem = decisionMaker ? storedEffortError(value.effort) : workerStoredEffortError(value.effort);
  if (effortProblem) errors.push({ field: `${field}.effort`, message: effortProblem });
  if (!Number.isSafeInteger(value.agentRevision) || value.agentRevision < 1) {
    errors.push({ field: `${field}.agentRevision`, message: 'Must be a whole number of 1 or more' });
  }
  return errors;
}

/** Every fault of a Start body. */
export function taskDriverStartErrors(body) {
  if (!isObject(body)) return [{ field: 'body', message: 'Send a JSON object' }];
  const errors = [];
  const known = ['taskId', 'workflowId', 'objective', 'driver', 'investigator', 'fixer', 'reviewer'];
  for (const key of Object.keys(body)) {
    if (!known.includes(key)) errors.push({ field: key, message: 'Unexpected field' });
  }
  if (!isUuid(body.taskId)) errors.push({ field: 'taskId', message: 'Must be a UUID' });
  if (!DRIVER_WORKFLOW_IDS.includes(body.workflowId)) errors.push({ field: 'workflowId', message: 'Choose Defect fix' });
  const objective = normalizeText('objective', body.objective);
  if (objective.error) errors.push({ field: 'objective', message: objective.error });
  errors.push(...roleChoiceErrors('driver', body.driver, { decisionMaker: true }));
  for (const role of TASK_DRIVER_WORKER_ROLES) errors.push(...roleChoiceErrors(role, body[role], { decisionMaker: false }));
  return errors;
}

export function workerLaunch(agent, effort) {
  if (effort === null) return { command: agent.launchCommand, errors: [] };
  return launchCommandAtEffort(agent.launchCommand, effort);
}

export function workerEffortError(agent, effort) {
  if (effort === null) return null;
  const efforts = launchCommandEfforts(agent.launchCommand);
  if (efforts.length === 0) return 'Effort overrides require a preset launch command';
  return efforts.includes(effort) ? null : 'Choose an effort this agent accepts, or null for the CLI default';
}

export function driverChoiceError(agent, effort) {
  if (agent === null) return 'Choose an existing agent';
  const preset = parseDriverPreset(agent.launchCommand);
  if (preset === null) return 'Choose a Claude Code or Codex preset without an effort in the command';
  return effortError(preset.provider, effort);
}

export { DRIVER_LIMITS, parseLaunchCommand };
