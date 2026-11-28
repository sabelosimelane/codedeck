/**
 * Pure eval-run verdicts (Spec §8.4, §5.5). No agent, no repository, no clock:
 * the run engine's ending goes in, a stored state and reason come out.
 */

const SIGNALS = ['COMPLETE', 'CONTINUE'];
const OUTCOMES = ['pass', 'fail'];
const TICKS = ['ticked', 'unticked'];

function fail(field, message) {
  throw new Error(`eval scoring: ${field} ${message}`);
}

function checkSignal(value, field) {
  if (value !== null && !SIGNALS.includes(value)) fail(field, 'must be COMPLETE, CONTINUE or null');
  return value;
}

/**
 * The verdict for a run whose step ran: the first reason that applies wins, in
 * the order `time_limit`, `asked_owner`, `agent_failed`, `signal_mismatch`,
 * `check_failed`, `tick_mismatch` (Spec §8.4). A `cancelled` flag short-circuits
 * everything: the owner cancelled the batch, so nothing about the agent is said.
 */
export function scoreEvalRun(input) {
  if (input === null || typeof input !== 'object' || Array.isArray(input)) fail('input', 'must be an object');
  const { signal, expectedSignal, timeExceeded, askedOwner, stepFailed, checks, ticks, cancelled } = input;
  checkSignal(signal, 'signal');
  if (expectedSignal !== null && expectedSignal !== undefined) checkSignal(expectedSignal, 'expectedSignal');
  for (const field of ['timeExceeded', 'askedOwner', 'stepFailed']) {
    if (typeof input[field] !== 'boolean') fail(field, 'must be true or false');
  }
  if (!Array.isArray(checks)) fail('checks', 'must be a list');
  for (const [index, check] of checks.entries()) {
    const at = `checks[${index}]`;
    if (check === null || typeof check !== 'object' || Array.isArray(check)) fail(at, 'must be an object');
    if (typeof check.checkId !== 'string' || !check.checkId) fail(at, 'must name its check');
    if (!OUTCOMES.includes(check.expected)) fail(at, 'expected must be pass or fail');
    if (typeof check.required !== 'boolean') fail(at, 'required must be true or false');
    if (!OUTCOMES.includes(check.observed)) fail(at, 'observed must be pass or fail');
  }
  if (!Array.isArray(ticks)) fail('ticks', 'must be a list');
  for (const [index, tick] of ticks.entries()) {
    const at = `ticks[${index}]`;
    if (tick === null || typeof tick !== 'object' || Array.isArray(tick)) fail(at, 'must be an object');
    if (typeof tick.task !== 'string' || !tick.task) fail(at, 'must name its task');
    if (!TICKS.includes(tick.expected)) fail(at, 'expected must be ticked or unticked');
    if (tick.actual !== null && !TICKS.includes(tick.actual)) fail(at, 'actual must be ticked, unticked or null when the task was not found');
  }

  if (cancelled === true) return { state: 'cancelled', reason: 'cancelled' };
  if (timeExceeded === true) return { state: 'failed', reason: 'time_limit' };
  if (askedOwner === true) return { state: 'failed', reason: 'asked_owner' };
  if (stepFailed === true) return { state: 'failed', reason: 'agent_failed' };
  const accepted = expectedSignal ?? null;
  if (signal === null || (accepted !== null && signal !== accepted)) return { state: 'failed', reason: 'signal_mismatch' };
  if (checks.some((check) => check.required && check.observed !== check.expected)) {
    return { state: 'failed', reason: 'check_failed' };
  }
  if (ticks.some((tick) => tick.actual !== tick.expected)) return { state: 'failed', reason: 'tick_mismatch' };
  return { state: 'passed', reason: null };
}

/**
 * What a pipeline run's ending means before any score is read. A CLI dialog, an
 * agent that never took the prompt, a quota refusal and a failed Setup end the
 * eval run in `error`; a backend restart during the run is `interrupted`. Null
 * when the run reached its step and can be scored (Spec §5.5, §8.4).
 */
export function mapPipelineEnding(input = {}) {
  if (input === null || typeof input !== 'object' || Array.isArray(input)) fail('input', 'must be an object');
  const { setupFailed = false, dialog = false, promptTaken = true, quotaRefused = false, interrupted = false } = input;
  if (setupFailed === true) return { state: 'error', reason: 'setup_failed' };
  if (dialog === true) return { state: 'error', reason: 'agent_dialog' };
  if (promptTaken !== true || quotaRefused === true) return { state: 'error', reason: 'agent_unavailable' };
  if (interrupted === true) return { state: 'error', reason: 'interrupted' };
  return null;
}
