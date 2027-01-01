import { validateHandoffState, safeLine, MAX_HANDOFF_PROMPTS, MAX_UNCHANGED_PROMPTS } from './terminal-handoff-state.js';
import { redactReviewText } from './cli-naming-client.js';
import { SECRET_PATH_RE } from './pipelines/safe-doc-reader.js';
import { createHash, randomUUID } from 'node:crypto';
import { stripVTControlCharacters } from 'node:util';
import { agentPluginsOffErrors } from '../shared/pipeline-definitions.mjs';

// needs_input is a paused iteration: it keeps listening for the agent's next signal.
const ACTIVE = new Set(['running', 'resetting', 'needs_input']);
const QUIET_MS = 1000;
const SUBMIT_DELAY_MS = 100;
const MAX_OUTPUT = 65536;
const MAX_BAD_IDENTIFIER_RETRIES = 1;
const HANDOFF_ACTIONS = new Set(['correct', 'advance', 'wait', 'blocked', 'restart']);
// How late a timer may fire and still count as on time. Later than this, the machine slept.
const SUSPENDED_TIMER_MS = 5000;
function validReportPath(value) {
  return safeLine(value, 512) && !SECRET_PATH_RE.test(value)
    && /^(?:\.codedeck\/runs\/[a-f0-9]{8}\/)?[\w-][\w.-]*(?:\/[\w-][\w.-]*)*$/.test(value);
}

function safeReason(value) {
  return redactReviewText(value.replace(/[\x00-\x1f\x7f-\x9f]/g, ' ')).trim().slice(0, 2000);
}

// The shape `issueIdentifier` gives: eight hex digits, a dash, a base-36 count. An unknown
// identifier of another shape is quoted text whose words joined once spaces were removed
// (`[[CDW: plus iteration identifier plus :COMPLETE]]`), not an attempt at this pass's signal.
const IDENTIFIER_SHAPE = /^[0-9a-f]{8}-[0-9a-z]+$/;
// How long a declined COMPLETE is not checked again when the same text is redrawn.
const CONFIRM_AGAIN_MS = 2000;
// Cursor-positioning CSI sequences (CUP, CUU, CUD, CUF, CUB, CNL, CPL, CHA, HVP) jump over
// existing cells on a 2D TUI screen; bytes before and after a cursor jump are not contiguous text.
const CURSOR_MOVEMENT_CSI = /\x1b\[\d*(?:;\d*)*[ABCDEFGHf]/g;
// `resetFirst` clears the agent's context before the first pass, for a terminal whose agent
// already worked. `guidance` is one more sentence or two of instruction for every pass.
// A step's guidance names every repository of its task with its path, so it has room for several.
export const GUIDANCE_MAX = 4000;
export const WORKFLOW_COMMAND_MAX = 16384;
const START_FIELDS = ['requestId', 'command', 'resetCommand', 'maxIterations', 'resetFirst', 'guidance', 'startAfterPass', 'ownerContext'];

function withoutWorkflowPluginsLine(body) {
  const prefix = 'CodeDeck workflow plugins off:';
  if (!body.startsWith(prefix)) return body;
  const end = body.indexOf('\n');
  if (end < 0) throw new Error('Workflow plugin metadata requires a line ending.');
  let plugins;
  try { plugins = JSON.parse(body.slice(prefix.length, end)); }
  catch { throw new Error('Workflow plugin metadata requires a JSON list.'); }
  const [issue] = agentPluginsOffErrors(plugins);
  if (issue) throw new TypeError(`Invalid workflow ${issue.field}: ${issue.message}`);
  if (body.slice(0, end) !== `${prefix} ${JSON.stringify(plugins)}`) throw new Error('Workflow plugin metadata must use compact JSON.');
  return body.slice(end + 1);
}

function validateStart(request) {
  if (!request || typeof request !== 'object' || Array.isArray(request)) throw new Error('Workflow start requires an object.');
  for (const field of Object.keys(request)) {
    if (!START_FIELDS.includes(field)) throw new Error('Workflow start contains an unknown field.');
  }
  const { requestId, command, resetCommand, maxIterations, resetFirst, guidance, startAfterPass, ownerContext } = request;
  if (resetFirst !== undefined && typeof resetFirst !== 'boolean') throw new Error('Workflow resetFirst must be true or false.');
  if (guidance !== undefined && (typeof guidance !== 'string' || !guidance.trim() || guidance.length > GUIDANCE_MAX || /[\x00-\x1f\x7f]/.test(guidance))) {
    throw new Error(`Workflow guidance must contain 1–${GUIDANCE_MAX} characters on one line without terminal control codes.`);
  }
  if (typeof requestId !== 'string' || !/^[\w-]{1,128}$/.test(requestId)) throw new Error('Workflow requestId must contain 1–128 letters, digits, underscores or hyphens.');
  // The host frame travels with the request across reattachment. Only the matching
  // attempt can carry it outside the user's command budget.
  const frame = `CodeDeck workflow attempt: ${requestId}\n`;
  const body = typeof command === 'string' && /^run-[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}-(?:0|[1-9]\d*)-[1-9]\d*$/.test(requestId)
    && command.startsWith(frame) ? withoutWorkflowPluginsLine(command.slice(frame.length)) : command;
  if (typeof body !== 'string' || !body.trim() || body.length > WORKFLOW_COMMAND_MAX || /[\x00-\x08\x0b-\x1f\x7f]/.test(body)) throw new Error('Workflow command must contain 1–16384 characters without terminal control codes.');
  if (typeof resetCommand !== 'string' || !resetCommand.trim() || resetCommand.length > 256 || /[\x00-\x1f\x7f]/.test(resetCommand)) throw new Error('Workflow resetCommand must contain 1–256 characters on one line without terminal control codes.');
  if (maxIterations !== undefined && (!Number.isInteger(maxIterations) || maxIterations < 1 || maxIterations > 100)) {
    throw new Error('Workflow maxIterations must be an integer from 1 to 100.');
  }
  if (startAfterPass !== undefined && (!Number.isInteger(startAfterPass) || startAfterPass < 1
    || maxIterations === undefined || startAfterPass >= maxIterations)) {
    throw new Error('Workflow startAfterPass must identify a completed pass below the iteration limit.');
  }
  if (ownerContext !== undefined && (typeof ownerContext !== 'string' || !ownerContext.trim()
    || ownerContext.length > 8200 || /[\x00-\x09\x0b-\x1f\x7f]/.test(ownerContext))) {
    throw new Error('Workflow ownerContext must be recorded owner feedback or an answer.');
  }
}

// Focus reports, mouse events, cursor keys and terminal query replies are not an answer.
// Keep parser state across websocket chunks because OSC replies often contain printable bytes.
function answerText(data, state) {
  let visible = '';
  for (let i = 0; i < data.length; i += 1) {
    const char = data[i];
    if (state.mode === 'normal') {
      if (char === '\x1b') state.mode = 'escape';
      else visible += char;
    } else if (state.mode === 'escape') {
      if (char === '[') state.mode = 'csi';
      else if (char === ']') state.mode = 'osc';
      else if (char === 'P' || char === '^' || char === '_') state.mode = 'string';
      else if (char === 'O') state.mode = 'ss3';
      else state.mode = 'normal';
    } else if (state.mode === 'csi') {
      if (char >= '@' && char <= '~') state.mode = 'normal';
    } else if (state.mode === 'ss3') {
      state.mode = 'normal';
    } else if (state.mode === 'osc') {
      if (char === '\x07') state.mode = 'normal';
      else if (char === '\x1b') state.mode = 'osc_escape';
    } else if (state.mode === 'osc_escape') {
      state.mode = char === '\\' ? 'normal' : char === '\x1b' ? 'osc_escape' : 'osc';
    } else if (state.mode === 'string') {
      if (char === '\x1b') state.mode = 'string_escape';
    } else if (state.mode === 'string_escape') {
      state.mode = char === '\\' ? 'normal' : char === '\x1b' ? 'string_escape' : 'string';
    }
  }
  return visible;
}

/** Opens the standing instruction of every workflow pass; it marks a CLI conversation as a workflow step. */
export const WORKFLOW_INSTRUCTION = 'CodeDeck workflow instruction: perform one pass of the command above.';

/** What is typed into the agent for one pass: the step's prompt, the standing instruction, and the step's guidance. */
export function buildPrompt(command, identifier, guidance) {
  // Never include an assembled marker: terminal echo must not match a result.
  return `${command}\n\n${WORKFLOW_INSTRUCTION} As your final output, emit exactly one signal, only after all work and tools for this pass have finished. Use CONTINUE if this pass finished and the overall requested task still has work remaining. Use COMPLETE only if the entire requested task is finished. Use NEEDS_INPUT if you need an answer, permission, or encounter a problem that prevents continuation. Before a NEEDS_INPUT signal, state what you need: print the questions marker on a line of its own, then a numbered list with one short question per item, each followed by Recommended: and the answer you recommend. If a question has choices, list each choice on its own line under the question as a) ..., b) ... in order through f) (at most 6 choices); start Recommended: with the chosen letter in parentheses, like (b), followed by why. A question without choices has no lettered lines. Write nothing else between the questions marker and the signal. Do not reset context yourself. Do not print a signal as an example or while explaining this instruction.${guidance === undefined ? '' : ` ${guidance}`}\nIteration identifier: ${identifier}\nCopy the iteration identifier verbatim; do not reconstruct or invent it. Construct the signal by joining these parts without spaces: opening [[CDW: ; the iteration identifier ; a colon ; the chosen uppercase status ; closing ]] . Construct the questions marker the same way, with QUESTIONS in place of the status.`;
}

/** Reminder typed into the agent when it mistypes the iteration identifier in its final signal. */
// The signal is described in parts, so the typed text cannot itself read as a signal.
// The correction may quote the agent's own note: control characters (an ESC that ends the
// bracketed paste, a carriage return that submits it) are removed before it is typed.
function buildCorrectionPrompt(correction, identifier) {
  const text = correction.replace(/[\x00-\x1f\x7f-\x9f]/g, '').trim();
  return `${text} Then emit your final signal again using the iteration identifier ${identifier}. Construct it by joining these parts without spaces: opening [[CDW: ; ${identifier} ; a colon ; your chosen uppercase status (CONTINUE, COMPLETE, or NEEDS_INPUT) ; closing ]] .`;
}

function buildBadIdentifierPrompt(identifier) {
  // Never include an assembled marker: terminal echo must not match a result.
  return `CodeDeck: the signal identifier you emitted did not match the current iteration. Do not redo any work — emit your final signal again using the exact iteration identifier ${identifier}. Construct the signal by joining these parts without spaces: opening [[CDW: ; ${identifier} ; a colon ; your chosen uppercase status (CONTINUE, COMPLETE, or NEEDS_INPUT) ; closing ]] .`;
}

// Agents are told to emit [[CDW:<id>:<STATUS>]]. A CLI that renders its answer as markdown
// (OpenCode) shows [[x]] as a link, [x], so the screen may hold one bracket on each side.
// A linked terminal can resume a parked question before the next PTY read.
// In that case both the question and its resume are already in the same buffer.
function quotaResume(text, status, identifier, request, pendingIdentifier) {
  if (pendingIdentifier != null || !identifier
    || !request?.command.startsWith('CodeDeck workflow attempt: ' + request.requestId + '\n')) return null;
  const wake = [...text.matchAll(/\[\[CDW:([\w-]+):QUOTA_RESUMED:([1-9]\d*)\]\]/g)]
    .findLast(match => match[1] === identifier);
  if (!wake || !Number.isSafeInteger(Number(wake[2])) || (status !== 'needs_input'
    && !text.slice(0, wake.index).includes('[[CDW:' + identifier + ':NEEDS_INPUT]]'))) return null;
  return { end: wake.index + wake[0].length, count: Number(wake[2]) };
}

/**
 * Find the last signal in captured terminal screen text that belongs to the active pass.
 * Signals from earlier passes or other runs in the same terminal are ignored.
 */
export function findPassSignal(screenText, { status, phase, identifier, passIdentifiers, request, pendingIdentifier, quotaWake = 0 } = {}) {
  if (typeof screenText !== 'string' || !screenText) return null;
  if (!ACTIVE.has(status) || phase !== 'waiting') return null;
  const known = passIdentifiers instanceof Set ? passIdentifiers : new Set(Array.isArray(passIdentifiers) ? passIdentifiers : []);
  const text = stripVTControlCharacters(screenText).replace(/\s/g, '');
  const wake = quotaResume(text, status, identifier, request, pendingIdentifier);
  const resumed = wake && wake.count > quotaWake ? wake.count : 0;
  const matches = [...text.slice(wake?.end ?? 0).matchAll(/\[\[?CDW:([\w-]+):(CONTINUE|COMPLETE|NEEDS_INPUT)\]\]?/g)]
    .filter(candidate => !(!resumed && status === 'needs_input' && candidate[1] === identifier && candidate[2] === 'NEEDS_INPUT'))
    .filter(candidate => (candidate[2] === 'NEEDS_INPUT' ? candidate[1] === identifier : known.has(candidate[1])));
  const last = matches.at(-1);
  if (last) return { id: last[1], signal: last[2], ...(resumed && { resumed }) };
  return resumed ? { id: identifier, signal: 'QUOTA_RESUMED:' + resumed } : null;
}

/** A terminal session owns a loop in backend memory, independently of its browser socket. */
function requireTimeouts({ resetTimeoutMs, handoffIdleMs }) {
  if (!Number.isInteger(resetTimeoutMs) || resetTimeoutMs <= 0) throw new Error('Workflow resetTimeoutMs must be a positive integer.');
  if (!Number.isInteger(handoffIdleMs) || handoffIdleMs <= 0) throw new Error('Workflow handoffIdleMs must be a positive integer.');
}

export function createTerminalWorkflow({ write, notify, resetTimeoutMs, handoffIdleMs }) {
  if (typeof write !== 'function') throw new Error('Workflow write must be a function.');
  if (typeof notify !== 'function') throw new Error('Workflow notify must be a function.');
  requireTimeouts({ resetTimeoutMs, handoffIdleMs });
  // Until the run engine names a source, the values given at creation apply.
  let readTimeouts = null;
  // How long a reset may take to settle; how long an agent asked for its final signal may stay
  // idle before the handoff fails (the clock restarts whenever the agent is seen working).
  const timeouts = () => {
    if (readTimeouts === null) return { resetTimeoutMs, handoffIdleMs };
    const value = readTimeouts();
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Workflow timeouts must be an object.');
    for (const field of Object.keys(value)) {
      if (!['resetTimeoutMs', 'handoffIdleMs'].includes(field)) throw new Error(`Workflow timeouts contain an unknown field: ${field}.`);
    }
    requireTimeouts(value);
    return value;
  };
  const armReset = () => {
    const ms = timeouts().resetTimeoutMs;
    resetTimer = setTimeout(() => finish('error', `Reset did not settle within ${ms / 1000} seconds. Check the terminal before starting again.`), ms);
  };
  let status = 'stopped';
  let error = null;
  let request = null;
  let identifier = null;
  // Every identifier given out in the pass in progress, and one composed into an answer not yet submitted.
  let passIdentifiers = new Set();
  let pendingIdentifier = null;
  let quotaWake = 0;
  let rawOutput = '';
  let phase = 'waiting';
  let pass = 0;
  let badIdentifierRetries = 0;
  let workObserved = false;
  let askedForInput = false;
  let acceptedSignal = null;
  // The pass ended on a signal that was accepted, and nothing started or stopped since: reopen() may go on with it.
  let endedAccepted = false;
  let handoffDeadline = null;
  let handoffTimer;
  // The last unrecognised signal identifier seen in this pass, so a failure can name it.
  let unrecognisedIdentifier = null;
  // Unknown identifiers on screen before this pass's prompt was submitted: left there by an
  // earlier pass that a restarted backend no longer knows of, so never this pass's answer.
  const leftoverIdentifiers = new Set();
  let audit = null;
  function armHandoffDeadline() {
    clearTimeout(handoffTimer);
    handoffTimer = setTimeout(() => {
      // A timer that fires long after it was due did not run on time: the machine was asleep
      // (a closed lid), and so was the agent. That is not the agent being idle, so the idle
      // time starts again from the moment the machine is awake.
      if (Date.now() - handoffDeadline > SUSPENDED_TIMER_MS) {
        handoffDeadline = Date.now() + timeouts().handoffIdleMs;
        armHandoffDeadline();
        return;
      }
      finish('error', 'Handoff timed out after the agent finished. Check its final disposition before resuming.'
        + (unrecognisedIdentifier === null ? '' : ` The last signal it gave used identifier ${unrecognisedIdentifier}, not ${identifier}.`)
        + (lastDecline === null ? '' : ` The last check of its final signal declined it: ${lastDecline}`));
    }, Math.max(0, handoffDeadline - Date.now()));
  }
  function requestDisposition(seenIdentifier = null) {
    workObserved = true;
    badIdentifierRetries = 1;
    rawOutput = '';
    clearTimeout(enterTimer);
    handoffDeadline = Date.now() + timeouts().handoffIdleMs;
    armHandoffDeadline();
    audit?.('disposition_requested', seenIdentifier === null
      ? 'Idle or invalid final signal; requested disposition only'
      : `Unrecognised signal identifier ${seenIdentifier}; requested disposition only`);
    publish();
    pasteAndSubmit(buildBadIdentifierPrompt(identifier));
  }
  let limitReached = false;
  let quietTimer;
  // Checked before every repeat pass (a run's attachment copies); not part of the replayed request.
  let beforePass = null;
  let beforeDispatch = null;
  // Asked before a COMPLETE or CONTINUE is accepted: an agent that shows its reasoning can spell
  // out the signal it means to give before its work is done. While the answer is no, the pass goes on.
  let confirmSignal = null;
  let confirming = false;
  let confirmAgainAt = 0;
  let prematureReported = false;
  let recovery = null;
  // Why the check last declined this pass's signal: the reason a handoff timeout gives.
  let lastDecline = null;
  let replaying = false;
  let resetTimer;
  let enterTimer;
  let promptSubmitted = false;
  const inputParser = { mode: 'normal' };
  const requests = new Map();
  const issuedIdentifiers = new Set();

  const snapshot = () => ({
    status,
    active: ACTIVE.has(status),
    error,
    requestId: request?.requestId ?? null,
    iteration: pass,
    limitReached,
  });
  const publish = () => notify(snapshot());
  function cancelTimers() {
    clearTimeout(handoffTimer);
    clearTimeout(quietTimer);
    clearTimeout(resetTimer);
    clearTimeout(enterTimer);
  }
  function finish(nextStatus, message = null, { reachedLimit = false, accepted = false } = {}) {
    cancelTimers();
    endedAccepted = accepted;
    status = nextStatus;
    error = message;
    limitReached = reachedLimit;
    identifier = null;
    rawOutput = '';
    phase = 'waiting';
    publish();
  }
  function submit(text) {
    try {
      write(text);
      return true;
    } catch {
      finish('error', 'Terminal submission failed. Check the terminal before starting again.');
      return false;
    }
  }
  function pasteAndSubmit(text, onSubmitted) {
    if (submit(`\x1b[200~${text}\x1b[201~`)) {
      enterTimer = setTimeout(() => { if (submit('\r')) onSubmitted?.(); }, SUBMIT_DELAY_MS);
    }
  }
  // Short enough to copy; the counter prevents reuse within this session.
  function issueIdentifier() {
    const issued = `${randomUUID().slice(0, 8)}-${(issuedIdentifiers.size + 1).toString(36)}`;
    issuedIdentifiers.add(issued);
    return issued;
  }
  function yieldDispatch() {
    if (pass <= (request.startAfterPass ?? 0) || beforeDispatch === null) return false;
    try {
      if (!beforeDispatch(pass)) return false;
      finish('stopped');
    } catch (err) {
      finish('error', String(err?.message || err).slice(0, 2000));
    }
    return true;
  }
  function formatPassPrompt() {
    const command = request.ownerContext === undefined ? request.command
      : `${request.command}\n\n${request.ownerContext}`;
    return buildPrompt(command, identifier, request.guidance);
  }
  function iteration() {
    if (yieldDispatch()) return;
    cancelTimers();
    status = 'running';
    phase = 'waiting';
    pass += 1;
    promptSubmitted = false;
    workObserved = false;
    askedForInput = false;
    acceptedSignal = null;
    handoffDeadline = null;
    badIdentifierRetries = 0;
    confirming = false;
    confirmAgainAt = 0;
    prematureReported = false;
    recovery = null;
    lastDecline = null;
    unrecognisedIdentifier = null;
    identifier = issueIdentifier();
    quotaWake = 0;
    passIdentifiers = new Set([identifier]);
    pendingIdentifier = null;
    rawOutput = '';
    publish();
    pasteAndSubmit(formatPassPrompt(), () => {
      promptSubmitted = true;
      audit?.('prompt_submitted', 'Controller submitted terminal input');
    });
  }
  function reset() {
    if (yieldDispatch()) return;
    phase = 'reset_output';
    rawOutput = '';
    armReset();
    // Boundaries prevent paste heuristics; a separate Enter lets TUIs process
    // the paste before handling submission.
    pasteAndSubmit(request.resetCommand);
  }
  function scheduleQuiet(action) {
    clearTimeout(quietTimer);
    quietTimer = setTimeout(action, QUIET_MS);
  }

  function exportState() {
    if (!ACTIVE.has(status) || !request) return null;
    return {
      request: { ...request },
      status,
      phase,
      pass,
      identifier,
      passIdentifiers: [...passIdentifiers],
      issuedIdentifiers: [...issuedIdentifiers],
      workObserved,
      askedForInput,
      ...(promptSubmitted && { promptSubmitted }),
      ...(quotaWake && phase === 'waiting' && { quotaWake }),
      handoffDeadline,
      ...(pendingIdentifier && { pendingIdentifier }),
      ...(recovery && { handoffRecovery: { ...recovery } }),
      ...(acceptedSignal && { acceptedSignal }),
    };
  }
  function startBeforePassReset() {
    if (beforePass === null) {
      phase = 'before_reset';
      publish();
      scheduleQuiet(reset);
      return;
    }
    // Nothing reaches the agent until the check passes; a Stop or new start meanwhile wins.
    phase = 'checking';
    publish();
    const checking = request;
    const current = () => request === checking && status === 'resetting' && phase === 'checking';
    Promise.resolve().then(() => current() ? beforePass() : undefined).then((answer) => {
      if (!current()) return;
      // The work of this step is done although the agent asked for another pass.
      if (answer?.complete === true) {
        finish('complete');
        return;
      }
      if (answer !== undefined) {
        finish('error', 'Workflow beforePass must answer nothing or { complete: true }.');
        return;
      }
      phase = 'before_reset';
      publish();
      scheduleQuiet(reset);
    }, (err) => {
      if (!current()) return;
      finish('error', String(err?.message || err || 'The check before the next pass failed.').slice(0, 2000));
    });
  }

  function endPass(id, signal) {
    clearTimeout(enterTimer);
    rawOutput = '';
    if (!acceptedSignal) {
      acceptedSignal = { id, signal };
      audit?.('signal_accepted', signal);
    }
    acceptedSignal = null;
    clearTimeout(handoffTimer);
    handoffDeadline = null;
    if (signal === 'COMPLETE') finish('complete', null, { accepted: true });
    else if (signal === 'NEEDS_INPUT') {
      // Keep the identifier: after the user answers, the agent finishes this pass.
      askedForInput = true;
      status = 'needs_input';
      publish();
    } else if (request.maxIterations !== undefined && pass >= request.maxIterations) {
      finish('stopped', null, { reachedLimit: true, accepted: true });
    } else {
      identifier = null;
      status = 'resetting';
      startBeforePassReset();
    }
  }
  // Retire the previous ID before publishing so a redraw, even after reattachment,
  // can neither close this step nor exhaust the correction budget.
  function sendCorrection(answer) {
    const advance = answer.action === 'advance' || (answer.action === undefined && answer.followUp);
    const stage = answer.stage ?? (advance ? 'handoff' : 'evidence');
    // A report can shrink even when the first reported problem stays the same.
    const digest = createHash('sha256').update(answer.report ?? answer.correction).digest('hex');
    const unchanged = recovery?.stage === stage && recovery.reason === lastDecline && recovery.digest === digest;
    const repeats = unchanged ? recovery.repeats + 1 : 1;
    const count = (recovery?.count ?? 0) + 1;
    if (repeats > MAX_UNCHANGED_PROMPTS || count > MAX_HANDOFF_PROMPTS) {
      const stop = repeats > MAX_UNCHANGED_PROMPTS ? 'made no progress' : 'reached the correction limit';
      finish('error', ('Handoff ' + stop + ' during ' + stage + '. ' + lastDecline).slice(0, 2000));
      return;
    }
    recovery = { count, repeats, stage, reason: lastDecline, digest };
    identifier = issueIdentifier();
    quotaWake = 0;
    passIdentifiers = new Set([identifier]);
    confirmAgainAt = 0;
    prematureReported = false;
    badIdentifierRetries = 0;
    unrecognisedIdentifier = null;
    workObserved = true;
    rawOutput = '';
    clearTimeout(enterTimer);
    handoffDeadline = Date.now() + timeouts().handoffIdleMs;
    armHandoffDeadline();
    audit?.(advance ? 'review_handoff' : 'evidence_correction', lastDecline);
    publish();
    const correction = answer.reportPath === undefined ? answer.correction
      : 'Read the complete handoff instructions in ' + answer.reportPath
        + ' and address them.';
    pasteAndSubmit(buildCorrectionPrompt(correction, identifier));
  }

  function confirmBeforeEnding(id, signal) {
    // An unanswered question can share the pass identifier with a redraw.
    // Do not reserve the check until the pass can actually be confirmed.
    if (status !== 'running' || confirming || Date.now() < confirmAgainAt) return;
    confirming = true;
    const checking = request;
    const checkedPass = pass;
    const current = () => request === checking && pass === checkedPass && status === 'running' && phase === 'waiting';
    // Stop and a replacement start can happen before either promise callback.
    // Only this request may call its check or release its confirmation lock.
    Promise.resolve().then(() => current() ? confirmSignal(checkedPass, signal) : undefined).then((answer) => {
      if (!current()) return;
      confirming = false;
      if (!answer || typeof answer !== 'object' || typeof answer.ok !== 'boolean') {
        finish('error', 'Workflow confirmSignal must answer { ok, reason }.');
        return;
      }
      if (answer.ok) {
        if (answer.action !== undefined && answer.action !== 'accept') {
          finish('error', 'Workflow confirmSignal approval conflicts with its action.');
          return;
        }
        endPass(id, signal);
        return;
      }
      if (typeof answer.reason !== 'string' || !answer.reason.trim()) {
        finish('error', 'Workflow confirmSignal must give a reason when it declines a signal.');
        return;
      }
      confirmAgainAt = Date.now() + CONFIRM_AGAIN_MS;
      lastDecline = safeReason(answer.reason);
      if (!lastDecline) {
        finish('error', 'Workflow confirmSignal needs a readable reason.');
        return;
      }
      if (answer.action !== undefined && !HANDOFF_ACTIONS.has(answer.action)) {
        finish('error', 'Workflow confirmSignal action is invalid.');
        return;
      }
      if (answer.stage !== undefined && !safeLine(answer.stage, 128)) {
        finish('error', 'Workflow confirmSignal stage is invalid.');
        return;
      }
      if (answer.report !== undefined && (typeof answer.report !== 'string' || !answer.report.trim())) {
        finish('error', 'Workflow confirmSignal report must contain text.');
        return;
      }
      if (answer.reportPath !== undefined && !validReportPath(answer.reportPath)) {
        finish('error', 'Workflow confirmSignal reportPath must be a safe project-relative file.');
        return;
      }
      if (answer.followUp !== undefined && (answer.followUp !== true || typeof answer.correction !== 'string' || !answer.correction.trim())) {
        finish('error', 'Workflow confirmSignal followUp must be true and come with its text as correction.');
        return;
      }
      if (answer.action === 'blocked' || answer.action === 'restart') {
        finish('error', lastDecline);
        return;
      }
      if (answer.correction !== undefined || answer.action === 'advance' || answer.action === 'correct') {
        if (typeof answer.correction !== 'string' || !answer.correction.trim() || answer.action === 'wait') {
          finish('error', 'Workflow confirmSignal must give a correction as text for a prompt only.');
          return;
        }
        if (answer.reportPath === undefined && answer.correction.length > GUIDANCE_MAX) {
          finish('error', 'Handoff correction exceeds ' + GUIDANCE_MAX + ' characters. Supply a complete report before resuming. ' + lastDecline);
          return;
        }
        sendCorrection(answer);
        return;
      }
      if (!prematureReported) {
        prematureReported = true;
        audit?.('signal_premature', lastDecline);
      }
    }, (err) => {
      if (!current()) return;
      confirming = false;
      finish('error', String(err?.message || err || 'The check of the final signal failed.').slice(0, 2000));
    });
  }

  return {
    snapshot,
    setAudit(observer) {
      if (observer !== null && typeof observer !== 'function') throw new Error('Workflow audit observer must be a function or null.');
      audit = observer;
    },
    /** Serializable state of the active pass for backend-restart recovery, or null when inactive. */
    exportState,
    /**
     * The workflow of a terminal outlives one run, so the run engine gives it the owner's
     * settings to read. They are read each time a timer is set, so a change reaches the next
     * reset or handoff, also between passes of one step.
     */
    readTimeoutsFrom(read) {
      if (typeof read !== 'function') throw new Error('Workflow timeouts source must be a function.');
      readTimeouts = read;
    },
    /** The identifier the agent copies into its signal for the pass in progress, or null. */
    signalIdentifier: () => identifier,
    submittedPass: () => status === 'running' && phase === 'waiting' && promptSubmitted && !acceptedSignal ? identifier : null,
    /**
     * Hydrate an in-flight pass after a backend restart without re-sending the prompt or
     * resetting the agent.
     */
    reattach(savedState, options = {}) {
      if (!savedState || typeof savedState !== 'object' || Array.isArray(savedState)) {
        throw new Error('Workflow reattach requires a state object.');
      }
      validateStart(savedState.request);
      if (!ACTIVE.has(savedState.status)) throw new Error('Workflow reattach status must be active.');
      if (!['waiting', 'before_reset', 'reset_output', 'checking'].includes(savedState.phase)) {
        throw new Error('Workflow reattach phase is invalid.');
      }
      if (!Number.isInteger(savedState.pass) || savedState.pass < 0) {
        throw new Error('Workflow reattach pass must be a nonnegative integer.');
      }
      validateHandoffState(savedState);
      if (savedState.handoffRecovery && typeof options?.confirmSignal !== 'function')
        throw new Error('Workflow reattach requires confirmSignal to resume a handoff.');
      if (!options || typeof options !== 'object' || Array.isArray(options)) throw new Error('Workflow reattach options must be an object.');
      for (const field of Object.keys(options)) {
        if (!['beforePass', 'beforeDispatch', 'confirmSignal'].includes(field)) throw new Error('Workflow reattach contains an unknown option.');
      }
      if (options.beforePass !== undefined && typeof options.beforePass !== 'function') throw new Error('Workflow beforePass must be a function.');
      if (options.beforeDispatch !== undefined && typeof options.beforeDispatch !== 'function') throw new Error('Workflow beforeDispatch must be a function.');
      if (options.confirmSignal !== undefined && typeof options.confirmSignal !== 'function') throw new Error('Workflow confirmSignal must be a function.');
      if (ACTIVE.has(status)) throw new Error('A workflow is already running in this terminal.');

      cancelTimers();
      recovery = savedState.handoffRecovery ? { ...savedState.handoffRecovery } : null;
      lastDecline = recovery?.reason ?? null;
      confirming = false;
      confirmAgainAt = 0;
      prematureReported = false;
      request = { ...savedState.request };
      beforePass = options.beforePass ?? null;
      beforeDispatch = options.beforeDispatch ?? null;
      confirmSignal = options.confirmSignal ?? null;
      requests.set(request.requestId, request);
      error = null;
      limitReached = false;
      status = savedState.status;
      phase = savedState.phase;
      pass = savedState.pass;
      badIdentifierRetries = 0;
      askedForInput = savedState.askedForInput ?? (savedState.status === 'needs_input' || savedState.passIdentifiers.length > 1);
      workObserved = savedState.workObserved ?? false;
      promptSubmitted = savedState.promptSubmitted === true;
      handoffDeadline = savedState.handoffDeadline ?? null;
      if (handoffDeadline !== null) {
        badIdentifierRetries = 1;
        armHandoffDeadline();
      }
      identifier = savedState.identifier;
      quotaWake = savedState.quotaWake ?? 0;
      passIdentifiers = new Set(savedState.passIdentifiers);
      leftoverIdentifiers.clear();
      issuedIdentifiers.clear();
      for (const id of savedState.issuedIdentifiers) issuedIdentifiers.add(id);
      acceptedSignal = savedState.acceptedSignal ?? null;
      pendingIdentifier = savedState.pendingIdentifier ?? null;
      rawOutput = '';

      if (status === 'resetting') {
        if (phase === 'reset_output') {
          armReset();
          scheduleQuiet(iteration);
        } else {
          startBeforePassReset();
        }
      }
    },
    /**
     * Inspect captured terminal scrollback on startup recovery for a signal belonging to this
     * pass. Signals from earlier passes or other runs in the same terminal are ignored.
     * @returns {boolean} true if a matching signal was found and processed
     */
    replayScreen(screenText) {
      if (typeof screenText !== 'string') throw new Error('Workflow replayScreen must be a string.');
      const match = acceptedSignal ?? findPassSignal(screenText, {
        status, phase, identifier, passIdentifiers, request, pendingIdentifier, quotaWake,
      });
      if (!match) return false;
      rawOutput = '';
      // The screen read again is not new output: it must not keep a handoff deadline from expiring.
      replaying = true;
      try {
        const resume = match.resumed ? `[[CDW:${identifier}:QUOTA_RESUMED:${match.resumed}]]` : '';
        // If the question and wake both arrived offline, replay their verified order
        // so output records the wake number before announcing a later question.
        const question = status === 'running' && (resume || match.signal.startsWith('QUOTA_RESUMED:'))
          ? `[[CDW:${identifier}:NEEDS_INPUT]]` : '';
        this.output(question + resume + `[[CDW:${match.id}:${match.signal}]]`);
      } finally {
        replaying = false;
      }
      return true;
    },
    start(input, options = {}) {
      validateStart(input);
      if (!options || typeof options !== 'object' || Array.isArray(options)) throw new Error('Workflow start options must be an object.');
      for (const field of Object.keys(options)) {
        if (!['beforePass', 'beforeDispatch', 'confirmSignal', 'initialScreen'].includes(field)) throw new Error('Workflow start contains an unknown option.');
      }
      if (options.beforePass !== undefined && typeof options.beforePass !== 'function') throw new Error('Workflow beforePass must be a function.');
      if (options.beforeDispatch !== undefined && typeof options.beforeDispatch !== 'function') throw new Error('Workflow beforeDispatch must be a function.');
      if (options.confirmSignal !== undefined && typeof options.confirmSignal !== 'function') throw new Error('Workflow confirmSignal must be a function.');
      if (Object.hasOwn(options, 'initialScreen') && (!Array.isArray(options.initialScreen)
        || Array.from(options.initialScreen).some(line => typeof line !== 'string'))) {
        throw new Error('Workflow initialScreen must be an array of text lines.');
      }
      const previous = requests.get(input.requestId);
      if (previous) {
        if (
          previous.command !== input.command
          || previous.resetCommand !== input.resetCommand
          || previous.maxIterations !== input.maxIterations
          || (previous.resetFirst ?? false) !== (input.resetFirst ?? false)
          || previous.guidance !== input.guidance
          || previous.startAfterPass !== input.startAfterPass
          || previous.ownerContext !== input.ownerContext
        ) throw new Error('Workflow requestId was already used with different commands.');
        publish();
        return;
      }
      if (ACTIVE.has(status)) throw new Error('A workflow is already running in this terminal.');
      // Bound retained idempotency keys for this session; never silently evict one.
      if (requests.size >= 1000) throw new Error('Workflow request limit reached. Open a new terminal to start another workflow.');
      // A new controller can inherit a screen full of old signals after a
      // backend restart. Remember only their IDs, never the terminal contents.
      leftoverIdentifiers.clear();
      if (options.initialScreen) {
        const screen = stripVTControlCharacters(options.initialScreen.join('')).replace(/\s/g, '');
        for (const [, id] of screen.matchAll(/\[\[?CDW:([\w-]+):(?:CONTINUE|COMPLETE|NEEDS_INPUT)\]\]?/g)) {
          if (IDENTIFIER_SHAPE.test(id)) leftoverIdentifiers.add(id);
        }
      }
      request = { ...input };
      beforePass = options.beforePass ?? null;
      beforeDispatch = options.beforeDispatch ?? null;
      confirmSignal = options.confirmSignal ?? null;
      requests.set(request.requestId, request);
      error = null;
      limitReached = false;
      pass = input.startAfterPass ?? 0;
      pendingIdentifier = null;
      recovery = null;
      lastDecline = null;
      handoffDeadline = null;
      if (request.resetFirst === true) {
        // The agent in this terminal has context from earlier work: clear it, then start pass 1.
        cancelTimers();
        status = 'resetting';
        phase = 'reset_output';
        identifier = null;
        publish();
        reset();
      } else {
        iteration();
      }
    },
    stop() { finish('stopped'); },
    /**
     * Goes on with the pass that just ended, with a correction: what its accepted signal stood on no longer
     * holds. It is a correction like any other, under a new identifier and within the same limits.
     */
    reopen({ stage, reason, correction, reportPath } = {}) {
      for (const [field, value] of Object.entries({ stage, reason, correction })) {
        if (typeof value !== 'string' || !value.trim()) throw new Error(`Workflow reopen needs a ${field}.`);
      }
      if (reportPath !== undefined && !validReportPath(reportPath)) throw new Error('Workflow reopen reportPath must be a safe project-relative file.');
      if (reportPath === undefined && correction.length > GUIDANCE_MAX) throw new Error(`Workflow reopen correction exceeds ${GUIDANCE_MAX} characters.`);
      if (!endedAccepted || ACTIVE.has(status)) throw new Error('Only a pass that ended with an accepted signal can be opened again.');
      endedAccepted = false;
      status = 'running';
      phase = 'waiting';
      error = null;
      limitReached = false;
      lastDecline = safeReason(reason);
      sendCorrection({ action: 'correct', stage, correction, reportPath });
    },
    /**
     * Pastes and submits the prompt of the pass in progress again, under the same identifier.
     * For a prompt the agent's CLI did not take (it was cleared, or was still starting): the
     * caller decides from the screen that the agent never began the pass.
     */
    observeTurn(turn, screen) {
      if (!['working', 'idle'].includes(turn) || typeof screen !== 'string') throw new Error('Workflow turn observation requires a working or idle turn and screen text.');
      if (status !== 'running' || phase !== 'waiting') return false;
      if (turn === 'working' && !workObserved) {
        workObserved = true;
        audit?.('work_observed', null);
        publish();
      } else if (turn === 'working' && handoffDeadline !== null) {
        // The agent went back to work after being asked for its signal: not idle, so not timed out.
        handoffDeadline = Date.now() + timeouts().handoffIdleMs;
        armHandoffDeadline();
        publish();
      } else if (turn === 'idle' && handoffDeadline === null) {
        // A fast turn may finish between polls. A near-ID can request a correction,
        // but can never authorize a state transition.
        if (!workObserved) {
          const candidates = screen.matchAll(/\[\[?CDW[;:]([\w-]+)[;:](?:CONTINUE|COMPLETE|NEEDS_INPUT)\]\]?/g);
          const belongs = [...candidates].some(([, id]) => id.length === identifier.length
            && (id === identifier || !issuedIdentifiers.has(id))
            && [...id].filter((letter, i) => letter !== identifier[i]).length <= 1);
          // A new Muse footer below this pass's echoed prompt is evidence even
          // when both the working sample and the final signal were missed.
          const prompt = 'Iteration identifier: ' + identifier;
          const promptAt = screen.lastIndexOf(prompt);
          const finished = promptAt >= 0 && /^\s*◆ Worked for [^\n·]+ · [^\n·]+ · \d{1,2}\/[a-z]{3}\s*$/im.test(screen.slice(promptAt + prompt.length));
          if (!belongs && !finished) return askedForInput;
        }
        requestDisposition();
      }
      return workObserved || askedForInput;
    },
    /** The pass's prompt was sent and the agent has neither worked on it nor asked for input. */
    promptUntaken() {
      return status === 'running' && identifier !== null && !workObserved && !askedForInput;
    },
    /** Presses Enter on a prompt left in the agent's input box, as `resubmit` does without pasting. */
    submitDraft() {
      if (workObserved || askedForInput) throw new Error('Cannot submit a draft after work was observed.');
      if (status !== 'running' || identifier === null) {
        throw new Error('A draft can be submitted only while a pass is running.');
      }
      clearTimeout(enterTimer);
      if (submit('\r')) audit?.('prompt_submitted', 'Controller pressed Enter on an unsent prompt');
    },
    resubmit() {
      if (workObserved || askedForInput) throw new Error('Cannot resend a prompt after work was observed.');
      if (status !== 'running' || identifier === null) {
        throw new Error('The prompt can be sent again only while a pass is running.');
      }
      clearTimeout(enterTimer);
      pasteAndSubmit(formatPassPrompt(), () => audit?.('prompt_submitted', 'Controller submitted terminal input'));
    },
    /**
     * What to type for the agent as the answer to its request: the answer, and a new identifier
     * for the rest of the pass. The terminal can send the answered request again at any time (a
     * browser pane attaching or resizing redraws the screen); under the old identifier it is
     * recognised as old, and only a request under the new one is the agent asking again.
     */
    answerText(answer) {
      if (typeof answer !== 'string' || !answer.trim()) throw new Error('Workflow answer must be a non-empty string.');
      if (status !== 'needs_input') throw new Error('The agent is not waiting for an answer.');
      pendingIdentifier ??= issueIdentifier();
      return `${answer}\n\nCodeDeck: from here on in this pass, use the iteration identifier ${pendingIdentifier} in your signal and your questions marker, in place of the earlier one.`;
    },
    input(data) {
      if (typeof data !== 'string') throw new Error('Workflow input must be a string.');
      if (status !== 'needs_input') return;
      const text = answerText(data, inputParser);
      if (!/[^\x00-\x1f\x7f]|\r/.test(text)) return;
      if (pendingIdentifier !== null) {
        identifier = pendingIdentifier;
        quotaWake = 0;
        passIdentifiers.add(identifier);
        pendingIdentifier = null;
        badIdentifierRetries = 0;
      }
      status = 'running';
      workObserved = false;
      badIdentifierRetries = 0;
      rawOutput = '';
      publish();
    },
    output(data) {
      if (typeof data !== 'string') throw new Error('Workflow output must be a string.');
      if (!ACTIVE.has(status) || !data) return;
      if (phase === 'checking') return;
      if (phase === 'before_reset') {
        scheduleQuiet(reset);
        return;
      }
      if (phase === 'reset_output') {
        scheduleQuiet(iteration);
        return;
      }
      const visible = stripVTControlCharacters(data).trim();
      const redraw = recovery && visible.replace(/\[\[?CDW:([\w-]+):(CONTINUE|COMPLETE|NEEDS_INPUT)\]\]?/g,
        (marker, id) => issuedIdentifiers.has(id) && !passIdentifiers.has(id) ? '' : marker).trim() === '';
      if (status === 'running' && handoffDeadline !== null && !replaying && visible && !redraw) {
        // An agent asked for its signal that is still writing has not finished: the handoff
        // fails only once it has been quiet for the whole idle time.
        handoffDeadline = Date.now() + timeouts().handoffIdleMs;
        armHandoffDeadline();
      }
      // Retain raw chunks until stripping so split escape sequences are handled.
      rawOutput = (rawOutput + data).slice(-MAX_OUTPUT);
      let text = stripVTControlCharacters(rawOutput.replace(CURSOR_MOVEMENT_CSI, '\0')).replace(/\s/g, '');
      // Skip the answered question. A result after the wake still needs confirmation.
      const wake = quotaResume(text, status, identifier, request, pendingIdentifier);
      if (wake) {
        text = text.slice(wake.end);
        rawOutput = text;
      }
      if (wake && wake.count > quotaWake) {
        clearTimeout(enterTimer);
        clearTimeout(handoffTimer);
        handoffDeadline = null;
        quotaWake = wake.count;
        askedForInput = true;
        workObserved = true;
        status = 'running';
        publish();
      }
      // Known older signals can be redrawn by the terminal. An unknown ID is
      // an invalid result, not a reason to wait forever or accept a near match.
      const candidates = [...text.matchAll(/\[\[?CDW:([\w-]+):(CONTINUE|COMPLETE|NEEDS_INPUT)\]\]?/g)]
        .filter(candidate => !(status === 'needs_input' && candidate[1] === identifier && candidate[2] === 'NEEDS_INPUT'))
        .filter(candidate => passIdentifiers.has(candidate[1]) || !leftoverIdentifiers.has(candidate[1]));
      if (status === 'running' && !promptSubmitted && !workObserved) {
        // A redraw can contain several old iterations in the same chunk.
        for (const [, id] of candidates) {
          if (!issuedIdentifiers.has(id) && IDENTIFIER_SHAPE.test(id)) leftoverIdentifiers.add(id);
        }
      }
      const match = candidates
        // A request for input counts only under the current identifier: under an earlier one of
        // this pass it is the answered request, redrawn. The end of the pass counts under any of them.
        .find(candidate => (candidate[2] === 'NEEDS_INPUT' ? candidate[1] === identifier : passIdentifiers.has(candidate[1]))
          || (!issuedIdentifiers.has(candidate[1]) && !leftoverIdentifiers.has(candidate[1]) && IDENTIFIER_SHAPE.test(candidate[1])));
      if (!match) return;
      if (!issuedIdentifiers.has(match[1])) {
        const repeated = match[1] === unrecognisedIdentifier;
        unrecognisedIdentifier = match[1];
        if (status === 'running' && identifier !== null && badIdentifierRetries < MAX_BAD_IDENTIFIER_RETRIES) {
          requestDisposition(match[1]);
          return;
        }
        // The terminal redraws what is on screen, so the same text can arrive again before the
        // agent has read the correction. The handoff deadline decides once the agent stays idle;
        // a different wrong identifier is the agent's answer, and fails below.
        if (repeated && status === 'running' && handoffDeadline !== null) {
          rawOutput = '';
          return;
        }
        finish('error', `Workflow signal identifier ${match[1]} does not match the current iteration. The agent may have copied it incorrectly. Check the terminal, then start the workflow again.`);
        return;
      }
      if ((match[2] === 'COMPLETE' || match[2] === 'CONTINUE') && confirmSignal !== null) {
        confirmBeforeEnding(match[1], match[2]);
        return;
      }
      endPass(match[1], match[2]);
      // A split resume may already have begun after the question.
      if (match[2] === 'NEEDS_INPUT') rawOutput = text.slice(match.index + match[0].length);
    },
  };
}
