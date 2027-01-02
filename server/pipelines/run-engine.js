import { bounded, earlierRecovery, recoveryLine } from './adaptive-recovery.js';
import { createRemoteVerification } from './remote-verification.js';
import { checkVerifierEligibility, classifyVerificationFailure } from './adaptive-verification.js';
import { checkProof, repairHistory, proofBrief, proofMarker, proofTask, rejectedAttemptCase } from './proof-dispatch.js';
import { premiseReview, premiseInstructions, probeInstruction, repairPlan, requireHoldouts, MAX_HOLDOUT_CASE } from './repair-premises.js';
import { regressionInstructions, validateRegression } from './premise-regression.js';
import { REPAIR_BUDGET_MS, REPAIR_BUDGET_STOP } from './repair-budget.js';
import { tryHeavyVerify } from './heavy-verify.js';
import { stalledVerification } from './verification-progress.js';
import { testRetryKind } from './run-audit.js';
import { passLimitFor, resolveRoundLimits } from '../../shared/round-limits.mjs';
import { plannedCheckSteps } from '../../shared/pipeline-definitions.mjs';
import { parseLaunchCommand } from '../../shared/agent-presets.mjs';
import { newlyBuiltPhases, nextTurn, settlePass } from './developer-turns.js';
import { checkAtStart, checkResult, reopenedBy } from './planned-checks.js';
import { MAINTENANCE_STOP, onlyMaintenance } from './repair-impact.js';
import { formatResumeCause } from '../../shared/resume-cause.mjs';
import { repairTransferInstruction, repairTransferDispatch } from './repair-transfer.js';
import { repairCases, repairCasesDispatch, repairCasesInstruction } from './repair-cases.js';
import { TEST_TIMING_GUIDANCE, parseTestTimings } from './test-timing.js';
import path from 'node:path';
import { deliveryDefinition, isDelivery, inspectClosure } from './closure-protocol.js';
import { createHash } from 'node:crypto';
import { shellQuote } from '../command-runner.js';
import { isDeepStrictEqual } from 'node:util';
import { verifierIssueId } from './verifier-issue-id.js';
import { deliveryBrief } from './verification-deliveries.js';
import { repairRecords, repairObligations, groupedChecks, deliveredChecks, isVerifierStep } from './verification-requests.js';
import { REPAIR_CLASSES } from './repair-accountability.js';
import { MAX_REPAIR_PATH, MAX_REPAIR_REASON, describeRepairDispatch } from './repair-evidence.js';
import { parseSuiteLines, inspectClosingEvidence, checksAlone, isVerificationStep, loopProgressCount } from './run-progress.js';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { inspectCommitWorktree as inspectGitWorktree, runGit } from './run-worktree.js';
import { VERIFICATION_NOTE_PROMPTS, PREVIOUS_BUG_FIX_PROMPTS, PREVIOUS_VERIFICATION_PROMPTS } from '../../shared/workflow-templates.mjs';
/**
 * Per-run promise-chain executor (Spec §8.3–§8.9).
 * All I/O (worktree, session, attach, workflow, readiness) is injected.
 * Status transitions go through run-machine.applyEvent — never inside notify.
 */

import { developmentNode, remainingDeveloper, applyDevelopmentAssignment } from './development-assignment.js';
import { applyEvent, computeActions, grantNamesPause, progressForAgent, repairHandoffToken } from './run-machine.js';
import { findPassSignal, WORKFLOW_COMMAND_MAX } from '../terminal-workflow.js';
import { applySkillPrefix } from './skill-prefix.js';
import { extractQuestions } from './input-request.js';
import { asksOnly, isProtected, mixesAuthority } from '../../shared/owner-questions.mjs';
import { protectsDecisions } from './owner-decisions.js';
import { buildStepGuidance } from './step-guidance.js';
import { coveredList } from './review-scope.js';
import { planEarlierTerminalMuting, planRunTerminalMuting } from './run-terminal-muting.js';
import { notePath, writeCommitNote as defaultWriteCommitNote, prepare as defaultPrepareNotes, readNote as defaultReadNote, statCheckSupport as defaultStatCheckSupport, readInitialReview as defaultReadInitialReview, writeFeedback as defaultWriteFeedback, writeBrief as defaultWriteBrief } from './run-notes.js';
import { listAttachmentCopiesAtRisk as defaultListAttachmentsAtRisk, verifyAttachmentCopies as defaultVerifyAttachments } from './attachment-verify.js';
import { ACCEPT_RECOMMENDATIONS_ANSWER, AUTONOMOUS_REPAIR_HOLD_ANSWER, MAX_AUTONOMOUS_HOLD_RETRIES, VERIFY_ALONE_ANSWER, isRoundsPerPhase, liveAgentChangeTiming, countedRounds, loopLimitReached, NO_PROGRESS_ROUNDS, restartPhaseBudget, settlePhaseBudget, validateRunTimeouts } from '../../shared/pipeline-definitions.mjs';
import { UNSENT_DRAFT_OBSERVATION } from '../../shared/agent-reliability.mjs';
import { stepCapturesPlan, captureGeneratedPlan } from './quality-service.js';
import { COVERAGE_PREFIX, openHandoffChannel } from './handoff-channel.js';
import { isKnownSuiteFailure, prepareTest } from './test-protocol.js';
import { inspectTestProofs } from './test-proof.js';
import { createReviewProtocol, createLocalManifest, createLocalReviewCandidate } from './review-protocol.js';
import { readRunPlanBreakdown } from './run-progress.js';
import { leanLaunchCommand } from './lean-launch.js';

// A run keeps the definition it started with, so a run begun before Bug fix was phased still verifies.
const verificationPrompts = new Set([
  ...VERIFICATION_NOTE_PROMPTS,
  PREVIOUS_BUG_FIX_PROMPTS.Test,
  PREVIOUS_VERIFICATION_PROMPTS.unphasedBugFix,
]);
// How often one pass of a review or verification step is answered when it asks: an agent still asking after that is not helped by another answer.
const MAX_ANSWERS_PER_PASS = 3;
// Grants nothing and names no question: a request that is not bound to a declared one has no answer.
const UNBOUND_ANSWER = 'CodeDeck did not answer this request, and nothing in it was approved: it is not bound to a declared question. Declare each question as your instructions say, list only declared ones and in the declared words, and ask again; or go on with what needs no decision of the owner.';
const VERIFY_YOURSELF = 'Nobody answers or decides during this run, so make your best attempt to verify each of these yourself now. '
  + 'Set up what it needs on this machine: a throw-away database or container on 127.0.0.1, test data, a test sign-in, a browser, an emulator or simulator, a local stand-in for an outside service. '
  + 'Run it and replace its PROOF with what you saw. For a flaky check, make the comparison with the base. '
  + 'Keep the outcome only where no agent here can do it (a physical device, a real account or recipient, production), and let the disposition say what you tried, what you verified instead, and exactly what the owner should do and expect. '
  + 'Then signal COMPLETE: CodeDeck lists it for the owner to check after the run, never as passed.';
const listed = names => names.slice(0, 12).join(', ') + (names.length > 12 ? ' and ' + (names.length - 12) + ' more' : '');
const DEFAULT_POLL_MS = 1000;
const DEFAULT_ENTER_DELAY_MS = 100;
const CLEAR_KEY_DELAY_MS = 20;
const DEFAULT_DIALOG_POLL_MS = 2000;
const AIDER_WORKFLOW_SCRIPT = fileURLToPath(new URL('../../scripts/aider-workflow.py', import.meta.url));

function workflowLaunchCommand(agent, host, agentPluginsOff) {
  const command = agent.launchCommand;
  // Aider's yes-always option declines shell commands that require explicit approval.
  // In a local workflow only, opting in to that option also enables the autonomous adapter.
  if (host !== 'local' || !/^(?:command[ \t]+)?aider(?=[ \t])/u.test(command)
      || !/(?:^|[ \t])--yes-always(?:[ \t]|$)/u.test(command)) return leanLaunchCommand(command, agentPluginsOff);
  return command.replace(/^(?:command[ \t]+)?aider/u, `command python3 ${shellQuote(AIDER_WORKFLOW_SCRIPT)}`);
}

// The lost-prompt grace (lostPromptSeconds in the owner's settings) is capped at this while the
// agent's screen still shows only its empty welcome.
const EMPTY_WELCOME_PICKUP_MS = 4000;
// Readings of an unchanged shell, after a launch, that mean the launch command never arrived.
const LAUNCH_LOST_READINGS = 3;
// Consecutive dialog readings required before pausing a running step, preventing transient TUI redraw flaps.
const DIALOG_DEBOUNCE_READINGS = 2;
// Consecutive exited/closed readings required before failing a running step mid-pass.
const EXIT_DEBOUNCE_READINGS = 2;
// An agent between two steps of its turn can show an idle prompt for a moment (Muse has no live
// status line then). Its turn counts as over only once the idle screen stops changing.
const IDLE_SETTLE_READINGS = 5;
const INTERRUPTIBLE_RUN_STATUSES = new Set(['pending', 'running', 'needs_input']);

/**
 * Whether a launch command written into a terminal never reached its shell: the screen is the
 * one it showed before the launch, or the command appears nowhere on it (it would be echoed).
 * Whitespace is ignored, since a long command wraps across lines.
 */
function launchNeverArrived(state, before, launchCommand) {
  const screen = Array.isArray(state?.lines) ? state.lines.join('\n') : '';
  if (before !== null && screen === before) return true;
  const flat = text => text.replace(/\s/g, '');
  return !flat(screen).includes(flat(launchCommand));
}
// The program a launch command runs ("command opencode mini …" runs opencode), when the shell on
// screen said it cannot find it: bash prints "opencode: command not found", zsh "command not found: opencode".
function launchProgramNotFound(state, launchCommand) {
  if (typeof launchCommand !== 'string') return null;
  const words = launchCommand.trim().split(/\s+/).filter(word => !/^[A-Za-z_][A-Za-z0-9_]*=/.test(word));
  const program = words[0] === 'command' ? words[1] : words[0];
  if (!program) return null;
  // Only output after the latest echo of the launch command counts: a "not found" left on screen by
  // an earlier attempt says nothing about this one. Whitespace is ignored, since a long command wraps.
  const flat = text => text.replace(/\s/g, '');
  const screen = flat((Array.isArray(state?.lines) ? state.lines : []).map(String).join('\n'));
  const command = flat(launchCommand);
  const notFound = [flat(`${program}: command not found`), flat(`command not found: ${program}`)];
  let since = 0;
  for (let at = screen.indexOf(command); at !== -1; at = screen.indexOf(command, at + 1)) {
    const inMessage = notFound.some(message => {
      const offset = message.indexOf(command);
      return offset !== -1 && screen.startsWith(message, at - offset);
    });
    if (!inMessage) since = at + command.length;
  }
  const after = screen.slice(since);
  return notFound.some(message => after.includes(message)) ? program : null;
}
// What a run can be waiting on when the owner stops it, and the events after which it no longer is.
const RESUMABLE_WAITS = ['limit_reached', 'needs_input', 'interrupted'];
const WAIT_ENDS = ['start', 'step_running', 'input_received', 'continue', 'limit_cleared', 'error', 'resume', 'terminal_reopened',
  'agent_restarted', 'agent_switched', 'quota_takeover'];
const ACTIVE_RUN_STATUSES = new Set(['pending', 'running', 'needs_input', 'limit_paused', 'awaiting_approval']);

/**
 * A grant names the pause it spends. A missing grant (from a client that predates
 * pause-bound grants) means the current pause. A grant for any other pause is refused,
 * so a duplicate click, a restart, or a stale request cannot spend a second extension.
 */
function checkGrantMatches(run, grant) {
  if (grant === undefined) return;
  if (!grantNamesPause(grant, run)) {
    const err = new Error('That pause is no longer current. Review the run before trying again.');
    err.code = 'ACTION_REFUSED';
    throw err;
  }
}
/** A plan's current phase as the progress reader names it, or null once every task is ticked. */
function isLoopPhase(phase) {
  return phase === null || (typeof phase === 'object' && Number.isSafeInteger(phase.position) && phase.position >= 1
    && Number.isSafeInteger(phase.number) && phase.number >= 0 && typeof phase.title === 'string' && phase.title.length <= 120);
}

/** A grant raises the step's allowance by one round or pass, which may not pass one hundred. */
function checkGrantRoom(run) {
  const repeat = run.definition.steps[run.currentStepIndex]?.repeat;
  const paused = run.steps[run.currentStepIndex];
  if (repeat?.mode === 'until_complete' && repeat.max + (paused.extraRounds ?? 0) + 1 > 100) {
    const err = new Error('This step has run the most passes a workflow step may run (100). Stop the run instead.');
    err.code = 'ACTION_REFUSED';
    throw err;
  }
  if (repeat?.mode === 'loop_back' && paused.limit === 'phase' && paused.phaseBudget.granted + repeat.roundsPerPhase > 100) {
    const err = new Error('This phase has run the most extra rounds a workflow step may run (100). Stop the run instead.');
    err.code = 'ACTION_REFUSED';
    throw err;
  }
  if (repeat?.mode === 'loop_back' && paused.limit !== 'phase' && (paused.extraRounds ?? 0) + 1 > 100) {
    const err = new Error('This step has run the most extra rounds a workflow step may run (100). Stop the run instead.');
    err.code = 'ACTION_REFUSED';
    throw err;
  }
}
// Execution reasons that say the agent, or a sub-agent it started, is in the middle of a turn.
const AGENT_AT_WORK = new Set(['agent_working', 'agent_delegated']);

// A step that loops back does one pass per round; its `max` counts rounds, not passes.
function maxIterationsFor(run, stepIndex) {
  const { repeat } = run.definition.steps[stepIndex];
  if (repeat?.mode === 'until_complete') return repeat.max + (run.steps[stepIndex].extraRounds ?? 0);
  return 1;
}

// This exact prefix is present in the persisted command of every Test attempt
// that received the structured handoff contract, including across restarts.
function repairInstruction(attempt) {
  return `\nFor CONTINUE put one line per buildable check in your note: REPAIR ${attempt} <check-id> | <file path> | <observed failure or outstanding task>.`;
}

function terminalGoneMessage(stepName) {
  return `The terminal of step ${stepName} is no longer available. Resume the run to continue in a new terminal.`;
}

function delay(ms, setTimeoutFn) {
  return new Promise(resolve => {
    setTimeoutFn(resolve, ms);
  });
}

function readinessTimeoutMessage(agentName, state, timeoutMs) {
  const reason = state?.executionReason ?? 'unknown';
  const foreground = state?.foregroundCommand ?? 'unknown';
  const seconds = Math.round(timeoutMs / 1000);
  return `Agent ${agentName} did not become ready within ${seconds} seconds (last reason: ${reason}, foreground: ${foreground}).`;
}

/** `repository` is named when the run's task has more than one worktree to tell apart. */
function setupDirtyMessage(paths, repository) {
  const listed = paths.slice(0, 20).join('\n');
  return `Setup left uncommitted changes in the worktree${repository ? ` of ${repository}` : ''}${listed ? `\n${listed}` : ''}`.slice(0, 2000);
}

export function createRunEngine({
  runStore,
  developmentPolicy,
  recoveryHolds,
  // What may be answered for the owner in a run that protects their decisions (owner-decisions.js).
  ownerDecisions,
  verificationDeliveries,
  verificationLockDir,
  createWorktree,
  startSession,
  attachBackground,
  createWorkflow,
  classifyReadiness,
  readExecutionState,
  readScreen,
  readProgressCount,
  readProgress = async () => null,
  decisionStore,
  noteStore,
  reviewStore,
  phaseRoundStore,
  prepareNotes = defaultPrepareNotes,
  readNote = defaultReadNote,
  statCheckSupport = defaultStatCheckSupport,
  readGradleReceipts,
  writeFeedback = defaultWriteFeedback,
  writeBrief = defaultWriteBrief,
  writeCommitNote = defaultWriteCommitNote,
  verifyAttachments = defaultVerifyAttachments,
  listAttachmentsAtRisk = defaultListAttachmentsAtRisk,
  answerStore,
  terminalAvailable,
  setTerminalMuted,
  listWorktreeTerminals,
  // Starts the terminal of an agent that takes no input again with a fresh shell, ending the agent.
  restartAgentTerminal,
  // Types a line into a terminal's pane directly, not through an attachment, and presses Enter.
  typeIntoTerminal,
  // What a terminal's pane and its attachments are doing, for the log.
  inspectTerminal,
  // Whether a terminal's pane is inside a folder: a step returns only to a terminal in its worktree.
  terminalInFolder,
  // Told what a step wrote once its note is stored; nothing it does can affect the run.
  onNoteWritten = () => {},
  removeWorktree = async () => ({ ok: true }),
  listDirtyPaths = async () => [],
  inspectCommitWorktree = entry => inspectGitWorktree(entry, execFile),
  // Where a run may work and read: the worktrees of its task and the project's other repositories.
  // Left out, a run has only its own worktree.
  fingerprintSources,
  listRunPlaces = async () => undefined,
  pathExists = async () => true,
  canReclaimReleasedTaskWorktree = () => false,
  qualityFs,
  resolveHostTools,
  // The independent closing Review (Spec §5.2); built from the run's quality store when left out.
  reviewProtocol: injectedReviewProtocol,
  now = () => new Date().toISOString(),
  setTimeout: setTimeoutFn = setTimeout,
  readTimeouts,
  // The plugins the owner switched off for the agents a run starts, read at each launch.
  readAgentPluginsOff,
  readRoundLimits,
  readinessPollMs = DEFAULT_POLL_MS,
  readinessTimeoutMs,
  launchEnterDelayMs = DEFAULT_ENTER_DELAY_MS,
  dialogPollMs = DEFAULT_DIALOG_POLL_MS,
  promptPickupMs,
} = {}) {
  if (!runStore) throw new Error('createRunEngine: runStore is required');
  if (verificationDeliveries !== undefined && typeof verificationDeliveries !== 'function')
    throw new TypeError('createRunEngine: verificationDeliveries must be a function');
  if (developmentPolicy !== undefined) {
    for (const method of ['select', 'checkRoot', 'owns']) {
      if (typeof developmentPolicy?.[method] !== 'function') throw new Error('createRunEngine: developmentPolicy.' + method + ' must be a function');
    }
  }
  if (typeof createWorktree !== 'function') throw new Error('createRunEngine: createWorktree is required');
  if (typeof startSession !== 'function') throw new Error('createRunEngine: startSession is required');
  if (typeof attachBackground !== 'function') throw new Error('createRunEngine: attachBackground is required');
  if (typeof createWorkflow !== 'function') throw new Error('createRunEngine: createWorkflow is required');
  if (typeof classifyReadiness !== 'function') throw new Error('createRunEngine: classifyReadiness is required');
  if (typeof readExecutionState !== 'function') throw new Error('createRunEngine: readExecutionState is required');
  if (typeof canReclaimReleasedTaskWorktree !== 'function') throw new TypeError('createRunEngine: canReclaimReleasedTaskWorktree must be a function');
  if (typeof readScreen !== 'function') throw new Error('createRunEngine: readScreen is required');
  if (typeof inspectCommitWorktree !== 'function') throw new TypeError('createRunEngine: inspectCommitWorktree must be a function');
  if (typeof readProgress !== 'function') throw new TypeError('createRunEngine: readProgress must be a function');
  if (typeof readProgressCount !== 'function') throw new Error('createRunEngine: readProgressCount is required');
  const candidateOptions = {
    qualityStore: runStore.quality,
    listRunPlaces: async (run, options) => (await listRunPlaces(run, options))
      ?? { worktrees: [{ repository: path.basename(run.worktreePath), path: run.worktreePath, baseCommit: run.baseCommit ?? null }] },
    ...(qualityFs ? { fs: qualityFs } : {}),
  };
  const readPlan = run => readRunPlanBreakdown({ run, ...(qualityFs ? { fs: qualityFs } : {}) });
  function verificationInputs(run) {
    const remote = run.host !== 'local';
    const tools = remote ? resolveHostTools?.(run.host) : null;
    if (remote && (!tools?.fs || typeof tools.execFile !== 'function'))
      throw new Error('Cannot inspect Test evidence on the selected host');
    const host = remote ? createRemoteVerification(tools.runner) : null;
    const options = remote ? { ...candidateOptions, fs: tools.fs, remoteManifest: host.remoteManifest } : candidateOptions;
    return { buildManifest: createLocalManifest(options), fs: options.fs,
      ...(remote ? { execFile: tools.execFile, verifyWorkspace: host.verifyWorkspace } : {}),
      readPlan: remote ? run => readRunPlanBreakdown({ run, fs: tools.fs }) : readPlan };
  }

  /** What an adaptive run is also judged by when it closes (adaptive-verification.js); null for any other run. */
  async function acceptanceInputs(run) {
    if (!adaptiveWork(run)) return null;
    // Read again: the run handed to the closing step may be older than what Develop has had since.
    const current = runStore.get(run.id);
    const verifierEligible = current.definition.steps.every((step, index) => !step.testCapability
      || verifierEligibility(current, index, current.steps[index].sessionId)?.eligible !== false);
    const undecided = protectsDecisions(run) ? await requireDecisions().open(run) : 0;
    // A diagnosis holds no repair: only an ineligible verifier or an open question is judged beyond the ordinary close.
    if (!adaptiveDelivery(run)) return verifierEligible && undecided === 0 ? null : { verifierEligible, openQuestions: undecided };
    if (!recoveryHolds) throw new Error('Cannot close an adaptive run: the recovery hold reader is not configured');
    return { verifierEligible, openQuestions: (await recoveryHolds(run.id)).length + undecided };
  }

  function requireDecisions() {
    if (!ownerDecisions) throw new Error('this run protects its owner\'s decisions, and the reader of its questions is not configured');
    return ownerDecisions;
  }

  async function checkExit(run, stage, notes = noteStore) {
    if (!isDelivery(run)) return null;
    const result = await inspectClosure({run, store:runStore.quality, noteStore:notes, stage, acceptance:await acceptanceInputs(run), ...verificationInputs(run)});
    if (getHandle(run.id).stopRequested) throw new Error('Workflow stopped during verification');
    return result.status === 'blocked' ? result : null;
  }

  // The stage a closing Test step is judged at: the whole run when it is the last step.
  const exitStage = run => run.currentStepIndex === run.steps.length - 1 ? 'completion' : 'test';

  /**
   * What a tester is told when nothing is left to repair, so that the run never waits for its owner.
   * Checks it could not settle go back to it once in this attempt, to verify them itself; what is
   * still open after that closes with the run and is listed for the owner (closure-decision.js).
   * Another round of Develop would only come back here, so it is told to finish instead.
   */
  async function settleWithoutOwner(run, stepIndex, attempt, signal, dryRun) {
    const note = await readStepNote(run, stepIndex);
    if (note.status !== 'present') return null;
    // The note is stored only once the signal is accepted, so the decision reads the one just written.
    const written = { lastContent: () => note.content };
    const result = await inspectClosure({run, store:runStore.quality, noteStore:written, stage:exitStage(run), record:false, acceptance:await acceptanceInputs(run), ...verificationInputs(run)});
    if (result.status === 'blocked') return null;
    const unverified = result.unverified ?? [];
    const handle = getHandle(run.id);
    const key = id => JSON.stringify([stepIndex, attempt, id]);
    // A failure compared with the base is shown already; a check nobody ran or compared is not.
    const untried = unverified.filter(item => item.outcome !== 'baseline' && !handle.sentBack.has(key(item.id)));
    if (untried.length) {
      if (!dryRun) untried.forEach(item => handle.sentBack.add(key(item.id)));
      const reason = 'Not verified yet: ' + listed(untried.map(item => item.id + ' (' + item.outcome + ')'));
      return {ok:false, action:'correct', stage:'closure', reason, correction:reason + '. ' + VERIFY_YOURSELF};
    }
    const open = [...(result.knownFailures ?? []), ...unverified];
    if (signal !== 'CONTINUE' || !open.length) return null;
    const reason = 'Nothing is left to repair. What remains open is listed for the owner to look at after the run: ' + listed(open.map(item => item.id));
    return {ok:false, action:'correct', stage:'closure', reason, correction:reason + '. Another round cannot change it. Signal COMPLETE.'};
  }

  /**
   * Whether a run paused at its closing verification step's limit (overall or a phase's) can leave that step
   * now, without another round. Only when that pass itself signalled COMPLETE, the step needs no
   * approval or plan decision, and a fresh inspection of the evidence finds nothing blocking:
   * every pass is still pinned to the files it was recorded on, so changed files go back to work.
   */
  async function limitResolution(run) {
    const index = run.currentStepIndex;
    const step = run.definition.steps[index];
    if (!isDelivery(run) || !step?.testCapability || step.approval) return { type: 'continue' };
    // A COMPLETE that closure refused is inspected at its own stage before the limit is; a pass
    // that asked for more work is inspected at the limit only.
    const attempt = run.steps[index].attempt;
    const [signalled, limited] = runStore.quality.listEvents(run.id).filter(event => event.kind === 'closure').slice(-2).map(event => event.body);
    const ofPause = body => body?.stepIndex === index && body.attempt === attempt;
    if (!ofPause(signalled) || !ofPause(limited) || limited.stage !== 'limit' || !['completion', 'test'].includes(signalled.stage)) return { type: 'continue' };
    if (await inspectPlanHandoff(run, run.steps[index].iteration)) return { type: 'continue' };
    const blocked = await checkExit(run, exitStage(run));
    if (!blocked) return { type: 'limit_cleared' };
    const retryTest = blocked.route === 'test' && blocked.testIndex === index && !blocked.ownerPending?.length
      && signalled.route === 'test' && signalled.candidateDigest !== null
      && blocked.candidateDigest === signalled.candidateDigest;
    return { type: 'continue', retryTest };
  }

  async function requireExit(run, stage) {
    const blocked = await checkExit(run, stage);
    if (blocked) throw new Error('Candidate evidence incomplete. ' + blocked.reasons.join(' '));
  }

  const reviewProtocol = injectedReviewProtocol ?? (runStore.quality ? createReviewProtocol({
    qualityStore: runStore.quality,
    readPlan,
    buildCandidate: createLocalReviewCandidate(candidateOptions),
    readInitial: (run, stepIndex) => defaultReadInitialReview({ worktreePath: run.worktreePath, definition: run.definition, stepIndex }),
    readStepNote,
  }) : null);
  if (reviewProtocol !== null && ['appliesTo', 'prepare', 'confirm'].some(name => typeof reviewProtocol[name] !== 'function')) {
    throw new TypeError('createRunEngine: reviewProtocol must offer appliesTo, prepare and confirm');
  }
  if (typeof decisionStore?.add !== 'function') throw new Error('createRunEngine: decisionStore is required');
  if (typeof noteStore?.add !== 'function' || typeof noteStore?.lastContent !== 'function' || typeof noteStore?.hasPass !== 'function' || typeof noteStore?.latestByStep !== 'function') throw new Error('createRunEngine: noteStore is required');
  if (typeof reviewStore?.add !== 'function' || typeof reviewStore?.listSentBack !== 'function') throw new Error('createRunEngine: reviewStore is required');
  if (typeof phaseRoundStore?.append !== 'function' || typeof phaseRoundStore?.listByRun !== 'function') throw new Error('createRunEngine: phaseRoundStore is required');
  if (typeof prepareNotes !== 'function') throw new Error('createRunEngine: prepareNotes is required');
  if (typeof readNote !== 'function') throw new Error('createRunEngine: readNote is required');
  if (typeof statCheckSupport !== 'function') throw new TypeError('createRunEngine: statCheckSupport must be a function');
  if (typeof writeFeedback !== 'function') throw new Error('createRunEngine: writeFeedback is required');
  if (typeof writeBrief !== 'function') throw new Error('createRunEngine: writeBrief is required');
  if (typeof verifyAttachments !== 'function') throw new Error('createRunEngine: verifyAttachments is required');
  if (typeof listAttachmentsAtRisk !== 'function') throw new Error('createRunEngine: listAttachmentsAtRisk is required');
  if (typeof answerStore?.add !== 'function' || typeof answerStore?.list !== 'function') throw new Error('createRunEngine: answerStore is required');
  if (typeof terminalAvailable !== 'function') throw new Error('createRunEngine: terminalAvailable is required');
  if (typeof setTerminalMuted !== 'function') throw new Error('createRunEngine: setTerminalMuted is required');
  if (typeof listWorktreeTerminals !== 'function') throw new Error('createRunEngine: listWorktreeTerminals must be a function');
  if (typeof restartAgentTerminal !== 'function') throw new Error('createRunEngine: restartAgentTerminal must be a function');
  if (typeof typeIntoTerminal !== 'function') throw new Error('createRunEngine: typeIntoTerminal must be a function');
  if (typeof inspectTerminal !== 'function') throw new Error('createRunEngine: inspectTerminal must be a function');
  if (typeof terminalInFolder !== 'function') throw new Error('createRunEngine: terminalInFolder must be a function');
  if (typeof readTimeouts !== 'function') throw new TypeError('createRunEngine: readTimeouts must be a function');
  if (typeof readAgentPluginsOff !== 'function') throw new TypeError('createRunEngine: readAgentPluginsOff must be a function');
  if (!Number.isInteger(readinessPollMs) || readinessPollMs <= 0) throw new Error(`createRunEngine: readinessPollMs must be a positive integer, got ${readinessPollMs}`);
  if (readinessTimeoutMs !== undefined && (!Number.isInteger(readinessTimeoutMs) || readinessTimeoutMs <= 0)) throw new Error(`createRunEngine: readinessTimeoutMs must be a positive integer, got ${readinessTimeoutMs}`);
  if (promptPickupMs !== undefined && (!Number.isInteger(promptPickupMs) || promptPickupMs <= 0)) throw new Error(`createRunEngine: promptPickupMs must be a positive integer, got ${promptPickupMs}`);
  const currentTimeouts = () => {
    const value = readTimeouts();
    const errors = validateRunTimeouts(value);
    if (errors.length) throw new Error(`pipeline run: settings ${errors[0].field}: ${errors[0].message}`);
    return value;
  };
  // A terminal's workflow may have been made before the owner changed a timeout.
  const applyWorkflowTimeouts = (workflow) => {
    if (typeof workflow.readTimeoutsFrom !== 'function') throw new Error('pipeline run: workflow requires readTimeoutsFrom()');
    workflow.readTimeoutsFrom(() => {
      const { resetSettleSeconds, finalSignalIdleSeconds } = currentTimeouts();
      return { resetTimeoutMs: resetSettleSeconds * 1000, handoffIdleMs: finalSignalIdleSeconds * 1000 };
    });
  };

  const handles = new Map();
  const evalObservers = new Map();
  const noteWarnings = new Set();
  const progressWarnings = new Set();
  const mutingWarnings = new Set();

  function warnMutingOnce(runId, sessionId, error) {
    const key = JSON.stringify([runId, sessionId]);
    if (mutingWarnings.has(key)) return;
    mutingWarnings.add(key);
    console.warn(`[pipeline-terminal-muting] run=${runId} session=${sessionId} error=${error?.message || error}`);
  }

  function applyTerminalMuting(runId, plan) {
    for (const [sessionId, muted] of plan) {
      try {
        setTerminalMuted(sessionId, muted);
      } catch (error) {
        warnMutingOnce(runId, sessionId, error);
      }
    }
  }

  function syncTerminalMuting(runId, stored) {
    applyTerminalMuting(runId, planRunTerminalMuting(stored));
  }

  /**
   * Terminals that were open in the worktree before the run. Called when the run starts and when it
   * takes or lets go of the worktree, not on every transition, so the owner can show one again meanwhile.
   */
  function syncEarlierTerminalMuting(run) {
    try {
      applyTerminalMuting(run.id, planEarlierTerminalMuting({ run, runs: runStore.list(), terminals: listWorktreeTerminals(run) }));
    } catch (error) {
      // The display of other terminals must not stop the run.
      warnMutingOnce(run.id, 'earlier', error);
    }
  }

  function updateRun(runId, patch, audit, turns) {
    const stored = runStore.update(runId, patch, audit ? {audit, ...(turns && {turns})} : undefined);
    syncTerminalMuting(runId, stored);
    if (patch.worktreeState !== undefined) syncEarlierTerminalMuting(stored);
    if (stored.purpose === 'eval') evalObservers.get(runId)?.(stored, audit);
    return stored;
  }

  function persistWorkflowState(runId, workflow) {
    const current = runStore.get(runId);
    if (!current || !['running', 'needs_input'].includes(current.status)) return;
    const exported = typeof workflow?.exportState === 'function' ? workflow.exportState() : null;
    updateRun(runId, { workflowState: exported });
  }

  function attachAudit(runId, workflow) {
    workflow.setAudit?.((kind, detail) => {
      if (getHandle(runId).workflow !== workflow) return;
      const current = runStore.get(runId);
      if (!['running','needs_input'].includes(current?.status)) return;
      const progress = current.steps[current.currentStepIndex];
      const patch = { workflowState: workflow.exportState() };
      if (kind === 'prompt_submitted') captureNoteBaseline(runId, current, workflow);
      if (kind === 'prompt_submitted' && progress.quotaRestartPending) {
        const { quotaRestartPending, ...submitted } = progress;
        patch.steps = current.steps.map((step, index) => index === current.currentStepIndex ? submitted : step);
      }
      updateRun(runId, patch, {kind,detail});
    });
  }

  // Steps whose COMPLETE stands only on a note written in this attempt. An agent that shows its
  // reasoning can spell out its signal while planning the note, so such a COMPLETE is checked
  // against the note as it was when the pass's prompt was submitted.
  function needsFreshNote(run) {
    const index = run.currentStepIndex;
    return notePath(run.definition, index) !== null && (requiresClosingEvidence(run)
      || (run.purpose !== 'eval' && verificationPrompts.has(run.definition.steps[index].prompt)));
  }

  // Steps whose note the run requires at the end of a pass (captureHandoff): an agent that
  // spells out its signal while still planning must not end the pass before the note exists.
  function needsHandoffNote(run) {
    const index = run.currentStepIndex;
    const step = run.definition.steps[index];
    return step.kind === 'node' && notePath(run.definition, index) !== null
      && (index < run.steps.length - 1 || step.repeat.mode === 'loop_back');
  }

  // A diagnosis is checked at the signal of every agent step, also one that needs no note there.
  const gatesDiagnosis = run => run.definition.adaptive?.intent === 'diagnose' && run.definition.steps[run.currentStepIndex].kind === 'node';

  // Previews and submissions use identical gates. Only the real submission may
  // journal a judgement, open reconciliation or request recovery.
  async function bindHandoff(run, stepIndex, attempt, testPass, workflow) {
    const handle = getHandle(run.id);
    handle.testRetry = null;
    const notesDir = run.definition.notesDir;
    const channel = notesDir && resolveHostTools && run.purpose !== 'eval'
      ? await openHandoffChannel({
          fs: resolveHostTools(run.host).fs, worktreePath: run.worktreePath, notesDir, stepIndex, attempt,
          inspectRunners: !!testPass && run.host === 'local',
        }) : null;
    const deliveries = noteStore.verificationDeliveries?.(run.id,stepIndex,attempt);
    const references = () => deliveryBrief(deliveries,attempt,channel);
    const validate = async (pass, signal, dryRun) => {
      const current = runStore.get(run.id);
      if (!current || handle.workflow !== workflow || current.currentStepIndex !== stepIndex ||
          current.steps[stepIndex].attempt !== attempt || !['running','needs_input'].includes(current.status))
        throw new Error('Handoff no longer belongs to the current attempt');
      await channel?.verifyBrief();
      if (gatesDiagnosis(current)) {
        const changed = await changedSinceBase(current);
        if (changed.length) return changedDiagnosis(changed);
      }
      // A planned check goes back to building whichever way it is signalled, so nothing of a closing is asked of it.
      const held = current.steps[stepIndex].check;
      const planned = held?.kind === 'planned';
      if (planned) signal = 'CONTINUE';
      const answer = await confirmStepSignal(current, stepIndex, attempt, pass, signal, testPass, dryRun);
      // The initial judgement must be durable before exposing earlier work,
      // including the existence or names of files in the delivery manifest.
      if (!dryRun && answer?.action === 'advance' && answer.correction &&
          ['test-initial','review-initial'].includes(answer.stage) && deliveries?.length)
        return {...answer,correction:answer.correction+await references()};
      const step = current.definition.steps[stepIndex];
      if (answer?.ok && current.definition.notesDir && current.purpose === 'work' && developmentNode(step)) {
        const note = await readStepNote(current, stepIndex);
        if (note.status === 'present') {
          try {
            deliveredChecks(note.content, attempt);
            // At the pass limit CONTINUE captures the handoff too. Ask for corrections before accepting it.
            const ends = signal === 'COMPLETE' || pass >= maxIterationsFor(current, stepIndex)
              || ((handle.proofTask || handle.regressions.length > 0)
              && (await settleDevelopment(run.id, stepIndex, 'CONTINUE'))?.action === 'hand_over');
            if (handle.proofTask && ends) await checkProof(handle.proofTask,note.content,current,resolveHostTools);
            if (handle.regressions.length && ends) {
              const problem = validateRegression(note.content, handle.regressions, attempt);
              if (problem) return noteCorrection(problem);
            }
          }
          catch (error) { return noteCorrection(error.message); }
        }
      }
      if (answer?.ok && current.definition.notesDir && isVerifierStep(current.definition, step, stepIndex)) {
        const note = await readStepNote(current, stepIndex);
        if (note.status === 'present') {
          try {
            parseTestTimings(note.content);
            const plan = handle.probesAsked && ['COMPLETE','CONTINUE'].includes(signal)
              ? checkedPlan(handle,note.content,attempt,signal === 'COMPLETE') : null;
            if (note.content.includes('PREMISE')) premiseReview([{attempt,content:note.content}]);
            if (deliveries) repairObligations(note.content,{attempt},deliveries);
            else if (note.content.includes('REPAIR_') || note.content.includes('same rule as ')) repairRecords(note.content, attempt);
            if (signal === 'CONTINUE' && step.repeat.mode === 'loop_back') {
              onlyMaintenance(note.content, attempt);
              // Asked only of an attempt whose prompt asked for the lines (set where the prompt is sent or restored).
              if (!handle.probesAsked && handle.casesAsked) repairCases(note.content, attempt);
              await repairTransferDispatch(current, attempt, note.content);
            }
            if (!dryRun && plan) handle.acceptedPlan = plan;
          } catch (error) {
            const reply = noteCorrection(error.message);
            if (!dryRun && error.message.includes('REPAIR_ORIGIN')) reply.correction += await references();
            return reply;
          }
        }
      }
      if (answer?.ok && planned) {
        const stated = await statedResult(current, stepIndex);
        if (!stated.ok) return noteCorrection(stated.missing);
        return { ...answer, content: stated.note.content };
      }
      return answer;
    };
    // The note of a planned check is read by several validations with waits between them. Its signal is accepted only
    // when all of them, and the reading of its result, saw one and the same note: another one is validated in full again.
    const check = async (pass, signal, dryRun) => {
      if (runStore.get(run.id)?.steps[stepIndex].check?.kind !== 'planned') return validate(pass, signal, dryRun);
      for (let reading = 1; reading <= 5; reading += 1) {
        const revisions = new Set();
        const seen = (readStep, note) => { if (readStep === stepIndex) revisions.add(JSON.stringify([note.status, note.content])); };
        handle.noteReaders.add(seen);
        let answer;
        try { answer = await validate(pass, signal, dryRun); }
        finally { handle.noteReaders.delete(seen); }
        if (!answer?.ok) return answer;
        if (revisions.size > 1) continue;
        const { content, ...accepted } = answer;
        if (!dryRun) handle.acceptedCheck = { stepIndex, attempt, content };
        return accepted;
      }
      return noteCorrection('The note changed while its signal was checked');
    };
    handle.publishCorrection = channel?.publish;
    handle.preview = channel && (() => channel.poll(signal => check(workflow.snapshot().iteration, signal, true)));
    return {
      guidance: channel?.guidance,
      references,
      pinBrief: channel?.pinBrief,
      pinCoverage: channel?.pinCoverage,
      pinRepairBrief: channel?.pinRepairBrief,
      restoreBrief: channel?.restoreBrief,
      async submit(pass,signal) {
        let answer = await check(pass,signal,false);
        if (!answer.ok && channel) answer = await channel.publish(answer);
        const correction = answer.stage === 'test-final' && (requiresClosingEvidence(run) || adaptiveDelivery(run));
        if (answer.action === 'restart' && (answer.stage === 'test-initial' || correction) && isDelivery(run)
            && run.definition.steps[stepIndex].testCapability === 'test-v1'
            && run.definition.steps[stepIndex].repeat.mode === 'loop_back' && handle.workflow === workflow) {
          if (![answer.restartDigest,answer.restartSnapshotDigest].every(value=>typeof value==='string' && /^[a-f0-9]{64}$/.test(value)))
            throw new Error('Invalid Test retry identity');
          const inputs = [attempt+1,answer.restartDigest,answer.restartSnapshotDigest].join(' ');
          const pin = correction
            ? 'Test correction retry '+inputs+' '+await closingSourceFingerprint(run)
            : 'Test progress retry '+inputs;
          handle.testRetry = {stepIndex,attempt,reason:answer.reason,pin,correction};
        }
        return answer;
      },
    };
  }

  /**
   * The files by which the run's worktrees differ from where it started: committed, uncommitted and
   * untracked. Ignored files, the run notes among them, do not count. Launch refuses a dirty start.
   */
  async function changedSinceBase(run) {
    const runExec = run.host !== 'local' ? resolveHostTools(run.host).execFile : execFile;
    const places = await listRunPlaces(run);
    const trees = places?.worktrees ?? [{ path: run.worktreePath }];
    const changed = [];
    for (const tree of trees) {
      const base = tree.path === run.worktreePath ? run.baseCommit : tree.baseCommit;
      if (typeof base !== 'string' || !/^[0-9a-f]{40}$/.test(base)) throw new Error(`pipeline run ${run.id}: no base commit for ${tree.path}`);
      const list = async args => (await runGit(runExec, ['-C', tree.path, ...args])).stdout.split('\0').filter(Boolean);
      const files = [...await list(['diff', '--name-only', '--no-renames', '-z', base, '--']), ...await list(['ls-files', '--others', '--exclude-standard', '-z'])];
      changed.push(...files.map(file => trees.length > 1 ? `${tree.repository}/${file}` : file));
    }
    return changed;
  }

  function changedDiagnosis(files) {
    const names = files.slice(0, 20).join(', ') + (files.length > 20 ? ` and ${files.length - 20} more` : '');
    const reason = 'This run only diagnoses, and these files differ from its base: ' + names;
    return { ok: false, action: 'correct', stage: 'diagnosis', reason,
      correction: reason + '. Put each back as it was, keep your findings in your note, then submit again.' };
  }

  function noteCorrection(reason) {
    return {ok:false, action:'correct', stage:'note', reason,
      correction:reason+'. Finish the required note, then submit again.'};
  }

  // Asked last, once the note itself is in order.
  async function confirmStepSignal(run, stepIndex, attempt, pass, signal, testPass, dryRun) {
    const answer = await confirmHandoff(run, stepIndex, attempt, pass, signal, testPass, dryRun);
    if (!answer.ok || !testPass || !isDelivery(run) || run.steps[stepIndex].check?.kind === 'planned') return answer;
    return await settleWithoutOwner(run, stepIndex, attempt, signal, dryRun) ?? answer;
  }

  async function confirmHandoff(run, stepIndex, attempt, pass, signal, testPass, dryRun) {
    const runId = run.id;
    if (signal !== 'COMPLETE' && signal !== 'CONTINUE') throw new Error(`pipeline run ${runId}: cannot confirm signal ${signal}`);
    const initial = await testPass?.capture?.(pass,{dryRun});
    if (initial && initial.action !== 'advance') return initial;
    if (reviewProtocol?.appliesTo(run, stepIndex)) {
      const answer = await reviewProtocol.confirm({ run, stepIndex, attempt, pass, signal, dryRun, reconcileTest: testPass?.reconcile });
      if (answer) return answer;
    }
    if (initial) return initial;
    if (testPass) {
      const answer = await testPass.confirm(pass, signal, {dryRun});
      if (answer) return answer;
    }
    if (signal === 'COMPLETE' && needsFreshNote(run)) {
      const fresh = await confirmFreshNote(runId, stepIndex, attempt, pass);
      if (!fresh.ok) return noteCorrection(fresh.reason);
      if (!requiresClosingEvidence(run)) return fresh;
      return confirmClosingForm(run, stepIndex, attempt, dryRun);
    }
    if (!needsHandoffNote(run)) return { ok: true };
    const note = await readStepNote(run, stepIndex);
    if (note.status !== 'present')
      return noteCorrection(`${run.definition.steps[stepIndex].name} gave ${signal} before writing its note ${notePath(run.definition, stepIndex)} (note ${note.status})`);
    if (!testPass && signal === 'CONTINUE' && isVerificationStep(run.definition, run.definition.steps[stepIndex])) {
      try { repairRecords(note.content, attempt); }
      catch (error) { return noteCorrection(error.message); }
    }
    return { ok: true };
  }

  // Terminal recovery owns duplicate detection. Return the current correction
  // on each fresh submission. The exit gate independently checks substance.
  async function confirmClosingForm(run, stepIndex, attempt, dryRun) {
    const note = await readStepNote(run, stepIndex);
    const content = note.status === 'present' ? note.content : '';
    const repos = await changedRepositories(run);
    const result = await closingEvidence(run, { status: 'written', attempt, content }, undefined, repos);
    if (result.ok) return { ok: true };
    if (result.kind === 'substance') return dryRun ? {ok:false,action:'blocked',stage:'closure',reason:result.missing} : {ok:true};
    const where = notePath(run.definition, stepIndex);
    const names = repos.map(repo => repo.repository);
    const lines = names.length > 0
      ? `exactly one line VERDICT ${attempt} PASS and one line per changed repository (${names.join(', ')}): SUITE <repository> | <full-suite command> | exit <code>.`
      : `exactly one line VERDICT ${attempt} PASS; no repository changed, so no SUITE line.`;
    return { ok: false, action:'correct', stage:'closure', reason: result.missing,
      correction: `CodeDeck: your note ${where} cannot close this step yet: ${result.missing}. A closing note needs ${lines} Replace any earlier VERDICT and SUITE lines instead of adding to them. Record the suite as you ran it on the current files, with its real exit code; if you have not run it on them, run it first. If a check fails, give CONTINUE with your findings instead of COMPLETE.` };
  }

  function readStepNote(run, stepIndex) {
    const remoteHost = run.host && run.host !== 'local' ? { host: run.host } : {};
    return Promise.resolve(readNote({ worktreePath: run.worktreePath, definition: run.definition, stepIndex, ...remoteHost }))
      .then((result) => {
        if (!result || !['present', 'missing', 'unreadable', 'too_large'].includes(result.status)) throw new Error('invalid note read result');
        for (const seen of getHandle(run.id).noteReaders) seen(stepIndex, result);
        return result;
      });
  }

  function captureNoteBaseline(runId, run, workflow) {
    if (!needsFreshNote(run)) return;
    const pass = workflow.snapshot().iteration;
    if (!Number.isSafeInteger(pass) || pass < 1) throw new Error(`pipeline run ${runId}: submitted pass is not a positive integer`);
    // Read now; a failure is kept and thrown when a COMPLETE of this pass is checked.
    const key = `${run.currentStepIndex}:${run.steps[run.currentStepIndex].attempt}:${pass}`;
    const baselines = getHandle(runId).noteBaselines;
    // The first pass's baseline is read before its prompt is sent (rememberNoteBeforePrompt).
    if (baselines.has(key)) return;
    baselines.set(key, readStepNote(run, run.currentStepIndex).then(note => ({ note }), error => ({ error })));
  }

  // An agent can write its note as soon as it reads the prompt, before CodeDeck sees the prompt
  // submitted: the note a pass is compared with is read before that pass's prompt is sent.
  async function rememberNoteBeforePrompt(runId, run, stepIndex, attempt, pass) {
    if (!needsFreshNote(run)) return;
    const baseline = await readStepNote(run, stepIndex).then(note => ({ note }), error => ({ error }));
    getHandle(runId).noteBaselines.set(`${stepIndex}:${attempt}:${pass}`, Promise.resolve(baseline));
  }

  async function confirmFreshNote(runId, stepIndex, attempt, pass) {
    const baseline = getHandle(runId).noteBaselines.get(`${stepIndex}:${attempt}:${pass}`);
    // A pass whose prompt was submitted before a backend restart has no baseline here; its
    // COMPLETE goes to the note checks that follow, as before.
    if (!baseline) return { ok: true };
    const run = runStore.get(runId);
    if (!run) throw new Error(`pipeline run ${runId} no longer exists`);
    const taken = await baseline;
    if (taken.error) throw new Error(`Could not read the ${run.definition.steps[stepIndex].name} note when its prompt was submitted: ${taken.error?.message || taken.error}`);
    const before = taken.note;
    const after = await readStepNote(run, stepIndex);
    if (after.status === 'present' && (before.status !== 'present' || after.content !== before.content)) return { ok: true };
    return { ok: false, reason: `${run.definition.steps[stepIndex].name} gave COMPLETE before writing its note ${notePath(run.definition, stepIndex)} for this pass (note ${after.status === 'present' ? 'unchanged' : after.status}); waiting for the note and the signal after it` };
  }

  function markRunInterrupted(runId) {
    const stored = runStore.markInterrupted(runId);
    syncTerminalMuting(runId, stored);
    return stored;
  }

  function warnOfNote(run, stepIndex, error) {
    const key = `${run.id}:${stepIndex}:${String(error?.message || error)}`;
    if (noteWarnings.has(key)) return;
    noteWarnings.add(key);
    console.warn(`[pipeline-notes] run=${run.id} step=${stepIndex} error=${error?.message || error}`);
  }

  /** Keeps a note that was read, for its pass; with `sweep` only where it says something new. */
  function storeNote(run, stepIndex, pass, result, sweep = false) {
    try {
      const last = noteStore.lastContent(run.id, stepIndex);
      const changed = result.status === 'present' && result.content !== last;
      if (sweep && !changed) return;
      const status = result.status === 'present' ? changed ? 'written' : 'unchanged' : result.status;
      const summary = changed ? (result.content.split(/\r?\n/).find(line => line.trim()) ?? '').replace(/^\s*#+/, '').trim().slice(0, 200) : null;
      noteStore.add({ runId: run.id, stepIndex, stepName: run.definition.steps[stepIndex].name, attempt: run.steps[stepIndex].attempt, pass, status, summary, content: changed ? result.content : null });
      if (status === 'written') onNoteWritten({ runId: run.id, taskId: run.taskId, input: run.input, stepIndex, content: result.content });
    } catch (error) { warnOfNote(run, stepIndex, error); }
  }

  async function recordNote(run, stepIndex, pass, sweep = false) {
    if (run.definition.notesDir === null || run.definition.steps[stepIndex]?.kind !== 'node') return;
    try {
      if (!sweep && noteStore.hasPass(run.id, stepIndex, run.steps[stepIndex].attempt, pass)) return;
      const remoteHost = run.host && run.host !== 'local' ? { host: run.host } : {};
      const result = await readNote({ worktreePath: run.worktreePath, definition: run.definition, stepIndex, ...remoteHost });
      if (!result || !['present', 'missing', 'unreadable', 'too_large'].includes(result.status)) throw new Error('invalid note read result');
      storeNote(run, stepIndex, pass, result, sweep);
    } catch (error) { warnOfNote(run, stepIndex, error); }
  }

  async function sweepNotes(run) {
    if (run.definition.notesDir === null) return;
    for (let index = 0; index < run.definition.steps.length; index++) {
      if (run.definition.steps[index].kind === 'node' && run.steps[index].attempt > 0) {
        await recordNote(run, index, Math.max(1, run.steps[index].iteration), true);
      }
    }
  }

  function getHandle(runId) {
    let handle = handles.get(runId);
    if (!handle) {
      // `chain` serialises start/resume work. `transitions` serialises notify-driven
      // status changes and must NOT share `chain` (runStep awaits those transitions).
      handle = {
        chain: Promise.resolve(),
        transitions: Promise.resolve(),
        attachment: null,
        workflow: null,
        // The step note as each pass's prompt was submitted, by `${stepIndex}:${attempt}:${pass}`.
        noteBaselines: new Map(),
        preview: null,
        regressions: [],
        proofTask: null,
        probesAsked: false,
        acceptedPlan: null,
        holdouts: [],
        settleWorkflow: null,
        stopped: false,
        stopRequested: false,
        // True while the run waits because the agent's CLI shows a dialog during a pass.
        dialogPause: false,
        lastTasksDone: null,
        roundsWithoutProgress: 0,
        // Set when an agent that takes no input is to be started again: its terminal and folder.
        agentRestart: null,
        // The note a planned check was accepted with: { stepIndex, attempt, content }.
        acceptedCheck: null,
        // Told of every note that is read, while the signal of a planned check is validated.
        noteReaders: new Set(),
        agentSwitch: false,
        // `${stepIndex}:${attempt}` of the attempt that relaunched an agent after a restart.
        restartedAttempt: null,
        // The checks a tester was told once to verify itself, as [step, attempt, check ID] in JSON.
        sentBack: new Set(),
        // How often a verification step was answered: { pass: `${stepIndex}:${attempt}:${iteration}`, count }.
        testerAnswers: null,
      };
      handles.set(runId, handle);
    }
    return handle;
  }

  function enqueue(runId, task) {
    const handle = getHandle(runId);
    handle.chain = handle.chain.then(task, task);
    return handle.chain;
  }

  function enqueueTransition(runId, task) {
    const handle = getHandle(runId);
    handle.transitions = handle.transitions.then(task, task);
    return handle.transitions;
  }

  /**
   * The loop's progress source as the progress-count reader gives it: task totals and, when
   * `needPhase`, the current phase ({ position, number, title }, or null once all is ticked).
   * A read that fails or breaks that shape is warned once per run and counts as unreadable.
   * Where a planned check ends, `held` is the reading its result was held against, and no other is made.
   */
  async function readLoopProgress(runId, current, needPhase, held) {
    try {
      const progress = held ? loopProgressCount(held) : await readProgressCount(current);
      if (progress !== null && (!Number.isSafeInteger(progress?.tasksDone) || progress.tasksDone < 0
        || !Number.isSafeInteger(progress?.tasksTotal) || progress.tasksTotal < 0 || progress.tasksDone > progress.tasksTotal)) {
        throw new TypeError('readProgressCount must return null or valid task totals');
      }
      if (needPhase && progress !== null && !isLoopPhase(progress.phase)) {
        throw new TypeError('readProgressCount must name the current phase, or null once every task is ticked');
      }
      return { progress, readFailed: false };
    } catch (error) {
      if (!progressWarnings.has(runId)) {
        progressWarnings.add(runId);
        console.warn(`[pipeline-progress-guard] run=${runId} read failed: ${error?.message || error}`);
      }
      return { progress: null, readFailed: true };
    }
  }

  /**
   * The check a pass-capped step runs before each further pass over a phased todo. A pass that ticks
   * no task is counted, and once as many follow one another as a loop may run without progress, the
   * step stops for the owner: the pass limit covers the work the todo needs, so it is this count,
   * not the limit, that ends a step going nowhere. `tasksDone` is the count when the step was
   * prompted, or null when the check is taken up again after a restart and its first read sets it.
   */
  function passStallCheck(runId, stepIndex, attempt, stepName, tasksDone) {
    let last = tasksDone;
    let idle = 0;
    return async () => {
      const progress = await readProgress(runStore.get(runId));
      if (!Number.isSafeInteger(progress?.tasksDone) || !Number.isSafeInteger(progress.tasksTotal)) {
        last = null;
        idle = 0;
        return;
      }
      idle = last === null || progress.tasksDone > last ? 0 : idle + 1;
      last = progress.tasksDone;
      const allowed = readRoundLimits ? readRoundLimits().noProgressRounds : NO_PROGRESS_ROUNDS;
      if (!Number.isInteger(allowed) || allowed < 1) throw new TypeError('pipeline run: settings roundLimits.noProgressRounds must be a whole number of at least 1');
      if (idle < allowed) return;
      const reason = `${stepName} ticked no task in ${idle} passes in a row: ${progress.tasksDone} of ${progress.tasksTotal} tasks are ticked.`;
      getHandle(runId).passStall = { stepIndex, attempt, reason };
      throw new Error(reason);
    };
  }

  /**
   * Whether planned checks end this step: the run has them, the step is the Develop step they belong to
   * and CodeDeck paces it. Automatic development can take the step over on Resume; it checks its own work.
   */
  function pacesDevelopment(run, stepIndex) {
    if (!run.definition.checks) return false;
    const steps = plannedCheckSteps(run.definition.steps);
    return steps?.shape === 'paced' && steps.developIndex === stepIndex
      && !developmentPolicy?.owns(run.definition.steps[stepIndex].agent.launchCommand);
  }

  /** What the pass that just ended comes to for the open turn (settlePass), or null where no planned check ends the step. */
  async function settleDevelopment(runId, stepIndex, signal) {
    const run = runStore.get(runId);
    if (!pacesDevelopment(run, stepIndex)) return null;
    const progress = await readProgress(run);
    const phases = progress?.phases ?? null;
    return { ...settlePass({ shape: 'paced', checks: run.definition.checks, turns: runStore.turns.list(runId), phases, signal }), phases };
  }

  /**
   * The check that starts with the check step, to keep on its progress, or undefined where none does. A check that
   * was interrupted goes on with what it started with, so that what it reopened before is still its own finding;
   * only when no phase is open any more is it another check.
   */
  async function checkAtStep(run, stepIndex) {
    const { checks, notesDir, steps } = run.definition;
    // Without a notes folder a check cannot state its result, and its rounds count as they always did.
    if (!checks || notesDir === null) return undefined;
    const paced = plannedCheckSteps(steps);
    if (paced?.checkIndex !== stepIndex || !pacesDevelopment(run, paced.developIndex)) return undefined;
    const progress = await readProgress(run);
    const check = checkAtStart({ turns: runStore.turns.list(run.id), checks: runStore.turns.listChecks(run.id), phases: progress?.phases ?? null });
    return run.steps[stepIndex].check && check.kind === 'planned' ? run.steps[stepIndex].check : check;
  }

  /** The result a planned check states in its note, held against the plan read before it, with that `progress` and `note`. */
  async function statedResult(run, stepIndex) {
    const { check, attempt } = run.steps[stepIndex];
    const progress = await readProgress(run);
    const note = await readStepNote(run, stepIndex);
    if (note.status !== 'present') return { ok: false, missing: `The note ${notePath(run.definition, stepIndex)} is ${note.status}; it has to say CHECK ${attempt} PASSED or CHECK ${attempt} REPAIRS`, progress, note };
    try { return { ...checkResult({ content: note.content, attempt, check, phases: progress?.phases ?? null }), progress, note }; }
    catch (error) {
      if (error instanceof TypeError) throw error;
      return { ok: false, missing: error.message, progress, note };
    }
  }

  /**
   * The result of a planned check whose signal was accepted, held against the plan and then the note as they are now,
   * with that `progress` and `note`. Both can change until the check is stored, and during every wait before that. So
   * this is read before the other waits of the handoff and again after the last one, with the earlier reading as
   * `before`: one reading counts once its files did not change during the read and it says the same as the one before
   * it, and everything that is stored comes from it with no further wait.
   * The note has to be the one the signal was accepted with, because every other check of it was made then.
   * A missing stat is no proof that the files stayed still: the pair is read again and counts only when both readings agree.
   */
  async function settledResult(run, before = null) {
    const stepIndex = run.currentStepIndex;
    const { attempt } = run.steps[stepIndex];
    const accepted = getHandle(run.id).acceptedCheck;
    if (accepted?.stepIndex !== stepIndex || accepted.attempt !== attempt) throw new Error(`pipeline run ${run.id}: the check of attempt ${attempt} ended without an accepted note`);
    const snap = () => statCheckSupport({ worktreePath: run.worktreePath, definition: run.definition, stepIndex, host: run.host });
    const heldToAcceptedNote = now => {
      if (now.ok && now.note.content !== accepted.content) {
        return { ok: false, missing: `The note changed after its signal was accepted. Keep its line CHECK ${attempt} PASSED or CHECK ${attempt} REPAIRS true to what it says now` };
      }
      return now;
    };
    for (let reading = 1; reading <= 5; reading += 1) {
      const snapBefore = snap();
      let now = heldToAcceptedNote(await statedResult(run, stepIndex));
      if (!now.ok) return now;
      const snapAfter = snap();
      if (snapBefore === null || snapAfter === null) {
        const again = heldToAcceptedNote(await statedResult(run, stepIndex));
        if (!again.ok) return again;
        if (!isDeepStrictEqual(now, again)) {
          before = again;
          continue;
        }
        now = again;
      } else if (!isDeepStrictEqual(snapBefore, snapAfter)) {
        before = now;
        continue;
      }
      if (before === null || isDeepStrictEqual(now, before)) return now;
      before = now;
    }
    return { ok: false, missing: 'The plan cannot be read twice with the same tasks ticked while this check ends; finish those edits first' };
  }

  /** Whether the run is still at work on this attempt of this step: not stopped, and not handed to another agent or terminal. */
  function isAtWork(runId, { currentStepIndex, steps }) {
    const latest = runStore.get(runId);
    const { stopRequested, agentRestart, agentSwitch } = getHandle(runId);
    return !stopRequested && !agentRestart && !agentSwitch && ['running', 'needs_input'].includes(latest?.status)
      && latest.currentStepIndex === currentStepIndex && latest.steps[currentStepIndex].attempt === steps[currentStepIndex].attempt;
  }

  /**
   * The record of the check that ends now, to store with its transition; nothing where the step is at no check.
   * `progress` is the reading that the result of a planned check was held against.
   */
  async function endOfCheck(run, result, progress) {
    const stepIndex = run.currentStepIndex;
    const { check, attempt } = run.steps[stepIndex];
    if (!check) return undefined;
    if (check.kind === 'planned' && !progress) throw new Error(`pipeline run ${run.id}: a planned check is stored only with the plan its result was held against`);
    const { phases = null } = progress ?? await readProgress(run) ?? {};
    return { check: { stepIndex, attempt, kind: check.kind, result, covered: check.covered, reopened: reopenedBy(check, phases) } };
  }

  /** The end of the open turn, to store with the transition that completes the Develop step, and why it completed. */
  async function endOfDevelopment(runId, stepIndex) {
    const settled = await settleDevelopment(runId, stepIndex, 'COMPLETE');
    if (!settled) return {};
    const { check, builtPhases, builtSinceCheck: built } = settled;
    return { turns: { end: { builtPhases, endReason: 'check' } },
      cause: `Handed over for ${check === 'final' ? 'the final' : 'a planned'} check after ${built} ${built === 1 ? 'phase' : 'phases'}` };
  }

  function turnRecord(run, stepIndex, turn) {
    const { agent } = run.definition.steps[stepIndex];
    if (!Number.isSafeInteger(agent.assignment?.agentRevision)) {
      throw new Error(`pipeline run ${run.id}: definition.steps[${stepIndex}].agent.assignment.agentRevision is required for a run with planned checks`);
    }
    return { ...turn, stepIndex, agentId: agent.id, agentName: agent.name, agentRevision: agent.assignment.agentRevision,
      agentEffort: parseLaunchCommand(agent.launchCommand)?.effort || null, rotationSize: 1 };
  }

  /** The turn that starts with the Develop step: none when the agent goes on with its own. */
  async function turnAtStart(run, stepIndex) {
    if (!run.definition.checks || plannedCheckSteps(run.definition.steps)?.developIndex !== stepIndex) return undefined;
    const open = runStore.turns.current(run.id);
    const paced = pacesDevelopment(run, stepIndex);
    if (open ? paced && open.agentId === run.definition.steps[stepIndex].agent.id : !paced) return undefined;
    const progress = await readProgress(run);
    const phases = progress?.phases ?? null;
    const turns = runStore.turns.list(run.id);
    const end = open && { builtPhases: newlyBuiltPhases(phases, turns), endReason: 'reassigned' };
    if (end) turns.splice(-1, 1, { ...open, ...end });
    // An unreadable plan is not an empty one: what was finished before stays unknown until it can be read.
    const next = { ...nextTurn(phases, turns), ...(progress?.status === 'unreadable' && { finishedBefore: null }) };
    return { ...(end && { end }), ...(paced && { open: turnRecord(run, stepIndex, next) }) };
  }

  /**
   * What runs before a further pass drives the agent again: a handover ends the step here; otherwise the
   * attachment copies are checked, then whether the passes so far still tick tasks. Used at the start of
   * a step and again when a restart takes it up, so both decide alike.
   */
  function passGate(run, stepIndex, attempt, stallCheck) {
    if (run.attachments.length === 0 && !stallCheck && !run.definition.checks) return null;
    return async () => {
      const settled = await settleDevelopment(run.id, stepIndex, 'CONTINUE');
      if (settled?.action === 'hand_over') return { complete: true };
      if (run.attachments.length > 0) {
        await verifyAttachments({ worktreePath: run.worktreePath, attachments: run.attachments, notesDir: run.definition.notesDir });
      }
      if (stallCheck) await stallCheck();
      if (settled?.action !== 'next_turn') return undefined;
      const handle = getHandle(run.id);
      const current = runStore.get(run.id);
      // A Stop or another start meanwhile wins: the turn stays open for it.
      if (handle.stopped || handle.stopRequested || current.status !== 'running' || current.currentStepIndex !== stepIndex
        || current.steps[stepIndex].attempt !== attempt) return undefined;
      const turns = runStore.turns.list(run.id);
      const end = { builtPhases: settled.builtPhases, endReason: 'finished' };
      const next = nextTurn(settled.phases, [...turns.slice(0, -1), { ...turns.at(-1), ...end }]);
      runStore.update(run.id, {}, { turns: { end, open: turnRecord(current, stepIndex, next) } });
      return undefined;
    };
  }

  function persistTransition(runId, event, turns) {
    const current = runStore.get(runId);
    if (!current) throw new Error(`pipeline run ${runId}: not found`);
    const next = applyEvent(current, event);
    if (turns?.check) delete next.steps[turns.check.stepIndex].check;
    // A fresh prompt can change the pinned role. A live or reattached
    // session must finish against the prompt it actually received.
    const launching = next.steps[next.currentStepIndex];
    const fresh = launching?.status === 'launching' && launching.attempt > current.steps[next.currentStepIndex].attempt;
    const definition = fresh ? deliveryDefinition(next) : next.definition;
    const remapped = definition !== next.definition;
    if (event.type === 'resume' && remapped) {
      console.info(`[pipeline-run] ${runId}: restored independent verification to the dedicated reviewer on Resume`);
    }
    return updateRun(runId, {
      ...(definition !== current.definition && { definition }),
      status: next.status,
      stopReason: next.stopReason,
      error: next.error,
      currentStepIndex: next.currentStepIndex,
      finishedAt: next.finishedAt,
      steps: next.steps,
      inputRequest: next.inputRequest,
      ...((event.type === 'agent_switched' || !['running', 'needs_input'].includes(next.status)) ? { workflowState: null } : {}),
    }, {kind:event.type, detail:event.cause ?? (remapped ? 'Restored independent verification to the dedicated reviewer' : null) ?? event.repairKey ?? event.error ?? event.inputRequest?.questions?.slice(0,2000) ?? (event.ownerChecks ? ('Waiting for the owner on: ' + event.ownerChecks.join(', ')).slice(0,2000) : null) ?? event.reason ?? (event.type === 'loop_back' ? `See ${current.definition.steps[current.currentStepIndex].name} attempt ${current.steps[current.currentStepIndex].attempt} findings` : null)}, turns);
  }

  /**
   * What the owner's Resume starts the run again from, for the audit. A stop by the owner is only how
   * a run leaves a limit, an unanswered question or an interruption, so that wait is the cause.
   */
  function resumeCause(run) {
    const waiting = run.status === 'stopped' && run.stopReason === 'user'
      ? runStore.lastAuditKindOf(run.id, [...RESUMABLE_WAITS, ...WAIT_ENDS]) : null;
    const kind = RESUMABLE_WAITS.includes(waiting) ? waiting : run.status === 'stopped' ? 'stop' : run.status;
    return formatResumeCause({
      kind, status: run.status, stopReason: run.stopReason,
      step: run.definition.steps[run.currentStepIndex].name,
      detail: runStore.lastAuditDetail(run.id, run.currentStepIndex, kind),
    });
  }

  const ACTIVE_WORKFLOW_STATUSES = new Set(['running', 'resetting', 'needs_input']);

  function stopActiveWorkflow(handle, workflow = handle?.workflow) {
    if (!workflow || !ACTIVE_WORKFLOW_STATUSES.has(workflow.snapshot?.().status)) return;
    handle.stopRequested = true;
    workflow.stop?.();
  }

  function failRun(runId, message) {
    const current = runStore.get(runId);
    if (!current || !['pending', 'running', 'needs_input', 'limit_paused'].includes(current.status)) {
      return current;
    }
    return persistTransition(runId, { type: 'error', error: String(message).slice(0, 2000), at: now() });
  }

  /**
   * Whether the terminal of the run ended with its whole tmux server, rather than being closed. The
   * entry keeps that mark when the terminal is brought back under its name, so only a dead one counts.
   */
  function tmuxServerLost(runId) {
    const entry = getHandle(runId).attachment?.entry;
    return entry?.alive === false && entry.tmuxServerLost === true;
  }

  /**
   * The tmux server died under the run: nobody closed its terminal, so the step is started again in
   * a new one, as Resume does. Once: when the server dies again before the agent has finished a pass,
   * the run may be what kills it (its own tests can), and it stays stopped for the owner. An eval run
   * stays stopped too, because an attempt started twice measures nothing.
   */
  function stopForLostServer(runId) {
    const run = runStore.get(runId);
    if (!run || !['pending', 'running', 'needs_input'].includes(run.status)) return;
    const again = runStore.lastAuditKindOf(runId, ['terminal_reopened', 'resume', 'signal_accepted']) === 'terminal_reopened';
    const reopen = run.purpose === 'work' && !again;
    persistTransition(runId, {
      type: 'stop', reason: 'terminal', at: now(),
      repairKey: again
        ? 'The tmux server died again before the agent finished a pass, so the terminal was not reopened. Something this run starts may be closing it.'
        : 'The tmux server died and closed every terminal.',
    });
    console.warn(`[pipeline-run] ${runId}: the tmux server died under its terminal; ${reopen ? 'opening a new one' : 'the run stays stopped'}`);
    if (!reopen) return;
    resumeRun(runId, 'terminal_reopened').catch((err) => {
      console.error(`[pipeline-run] ${runId}: its terminal could not be reopened, the run stays stopped:`, err?.message || err);
    });
  }

  function quotaError(step, reason) {
    return `The agent ${step.agent.name} reached its usage limit during step ${step.name}: ${reason} Change the step's agent with Change team, or Resume once the limit resets.`;
  }

  function eligibleFallback(run, step) {
    const { agent } = step;
    if (agent.assignment?.source !== 'team' || !agent.fallbackAgent || agent.fallbackAgent.id === agent.id) return null;
    if (run.definition.developmentOptOut && developmentNode(step) && developmentPolicy?.owns(agent.fallbackAgent.launchCommand)) return null;
    return agent.fallbackAgent;
  }

  function recoverUsageLimit(run, pass, refusal) {
    const index = run.currentStepIndex;
    const depleted = run.definition.steps[index];
    const reason = refusal.slice(0, 256);
    const fallback = eligibleFallback(run, depleted);
    if (!fallback) {
      failRun(run.id, quotaError(depleted, reason));
      return false;
    }

    const replacement = depleted.nextAgentRound ? fallback : depleted.nextAgent ?? fallback;
    const next = applyEvent(run, { type: 'quota_takeover', pass, at: now() });
    const steps = run.definition.steps.map((step, i) => {
      if (i === index) {
        const { nextAgent, ...definition } = step;
        next.steps[i] = progressForAgent(next.steps[i], step.agent, replacement);
        return { ...(step.nextAgentRound ? step : definition), agent: replacement };
      }
      const timing = liveAgentChangeTiming(run.status, run.definition.steps, run.steps, index, i);
      if (timing === null || step.agent.assignment?.source !== 'team' || step.agent.id !== depleted.agent.id) return step;
      // A next-round choice leaves the rest of this round on the depleted team.
      if (step.nextAgent && !(step.nextAgentRound && timing === 'dispatch')) return step;
      const successor = eligibleFallback(run, step);
      if (!successor) {
        next.steps[i].quotaBlocked = reason;
        return step;
      }
      if (timing === 'round') return { ...step, nextAgent: successor };
      next.steps[i] = progressForAgent(next.steps[i], step.agent, successor);
      return { ...step, agent: successor };
    });
    const team = run.definition.team ? { ...run.definition.team, changed: true } : null;
    const changed = runStore.update(run.id, {
      definition: { ...run.definition, steps, team },
      steps: next.steps,
      workflowState: null,
    }, {
      expectedUpdatedAt: run.updatedAt,
      mixed: true,
      audit: {
        kind: 'quota_takeover',
        detail: `${depleted.name}: ${depleted.agent.name} reached its usage limit. ${reason} Restarting the pass with ${replacement.name}.`,
      },
    });
    if (!changed) return null;
    syncTerminalMuting(run.id, changed);
    return true;
  }

  /**
   * Rewrites the run's brief: its input and every question answered so far, by the owner
   * or by an agent allowed to decide. A brief that cannot be written is reported; the
   * run goes on, because the answer itself has already reached the agent.
   */
  async function refreshBrief(runId) {
    const run = runStore.get(runId);
    if (!run || run.definition.notesDir === null) return;
    try {
      const entries = [
        ...decisionStore.list(run.id, { offset: 0, limit: 100, direction: 'asc' }).map(item => ({ ...item, by: 'agent' })),
        ...answerStore.list(run.id).map(item => ({ ...item, by: 'owner' })),
      ].sort((a, b) => a.createdAt.localeCompare(b.createdAt));
      await writeBrief({
        worktreePath: run.worktreePath,
        definition: run.definition,
        input: run.input,
        entries,
        attachments: run.attachments,
        ...(run.host && run.host !== 'local' ? { host: run.host } : {}),
      });
    } catch (err) {
      console.error(`[pipeline-run] brief could not be written for ${runId}:`, err);
    }
  }

  /** @returns {boolean} true when Setup left a dirty worktree (or status failed) and the run was failed. */
  async function failIfSetupDirty(run) {
    const defStep = run.definition.steps[run.currentStepIndex];
    if (run.purpose === 'eval' || defStep?.kind !== 'setup') return false;
    // Setup prepares every worktree of the run's task, so each must be left clean.
    let checked;
    try {
      const places = await listRunPlaces(run);
      checked = places === undefined ? [{ repository: null, path: run.worktreePath }]
        : places.worktrees.map(entry => ({ repository: places.worktrees.length > 1 ? entry.repository : null, path: entry.path }));
      const remoteHost = run.host && run.host !== 'local' ? { host: run.host } : {};
      for (const entry of checked) entry.dirty = await listDirtyPaths({ worktreePath: entry.path, ...remoteHost });
    } catch (err) {
      failRun(run.id, String(err?.message || err || 'git status failed').slice(0, 2000));
      return true;
    }
    const left = checked.find(entry => Array.isArray(entry.dirty) && entry.dirty.length > 0);
    if (!left) return false;
    failRun(run.id, setupDirtyMessage(left.dirty, left.repository));
    return true;
  }

  /**
   * A run that completed. In a worktree that existed before it (a task's, or Main) it stays open,
   * so the owner sees that it finished and what it left, until they close it, start another run
   * there or finish the task. A worktree the run created for itself is removed as before.
   */
  async function finishComplete(runId) {
    const run = runStore.get(runId);
    if (run?.worktreeState !== 'external') return cleanupWorktree(runId);
    await sweepNotes(run);
    return runStore.get(runId);
  }

  // Persisted before Git is called. Keep this value stable across upgrades.
  const removalPending = 'Worktree removal is unconfirmed. Inspect the checkout before proceeding. Retry cleanup once the path is absent.';

  async function cleanupWorktree(runId) {
    const run = runStore.get(runId);
    if (!run) return run;
    if (run.worktreeState === 'not_created') {
      return updateRun(runId, { worktreeState: 'removed', worktreeDetail: null });
    }
    // A crash may leave another checkout at the very same path, branch and
    // commit. Don't sweep its notes, inspect its attachments or remove it.
    if (run.worktreeState === 'removal_blocked' && run.worktreeDetail === removalPending) {
      // The host tools propagate transport failures. Absence must be confirmed.
      const exists = await resolveHostTools(run.host).pathExists(run.worktreePath);
      if (typeof exists !== 'boolean') throw new TypeError(`Run ${runId} cleanup: pathExists must return a boolean`);
      if (exists) return run;
      return updateRun(runId, { worktreeState: 'removed', worktreeDetail: null });
    }
    await sweepNotes(run);
    // A worktree that existed before the run belongs to the owner: the run lets go of it, git is not called.
    if (run.worktreeState === 'external') {
      return updateRun(runId, { worktreeState: 'released', worktreeDetail: null });
    }
    if (!['present', 'removal_blocked'].includes(run.worktreeState)) {
      return run;
    }
    // git worktree remove drops ignored files, and attachments are ignored: only verified run-owned copies may go with it.
    const atRisk = await listAttachmentsAtRisk({
      worktreePath: run.worktreePath,
      attachments: run.attachments,
      notesDir: run.definition.notesDir,
    });
    if (atRisk.length > 0) {
      return updateRun(runId, {
        worktreeState: 'removal_blocked',
        worktreeDetail: ['Attachment copies that do not match the run manifest would be lost:', ...atRisk.slice(0, 20)].join('\n').slice(0, 2000),
      });
    }
    // Claim exactly the revision whose attachments we checked. A simultaneous
    // cleanup or resume must not let this invocation act on a stale checkout.
    const reserved = runStore.update(runId, {
      worktreeState: 'removal_blocked', worktreeDetail: removalPending,
    }, { expectedUpdatedAt: run.updatedAt });
    if (!reserved) throw Object.assign(new Error('The run changed during worktree cleanup.'), { code: 'ACTION_REFUSED' });
    const result = await removeWorktree(run);
    if (result?.unconfirmed === true) throw new Error(`Run ${runId} cleanup: removal is unconfirmed`);
    if (typeof result?.ok !== 'boolean') throw new TypeError(`Run ${runId} cleanup: expected a boolean ok`);
    if (result.ok) {
      return updateRun(runId, { worktreeState: 'removed', worktreeDetail: null });
    }
    if (typeof result.detail !== 'string' || !result.detail.trim()) {
      throw new TypeError(`Run ${runId} cleanup: expected a nonempty refusal detail`);
    }
    return updateRun(runId, { worktreeState: 'removal_blocked', worktreeDetail: result.detail.slice(0, 2000) });
  }

  /**
   * `returningStep` names the step when it returns to a terminal it already used (a later
   * round of a loop, or a Resume): nothing was launched. If its agent has exited to the shell
   * there, `launchAgent` starts it again in that terminal, once; `launched` reports that, since
   * a newly started agent has no context to clear. The readiness limit counts only the time such
   * a terminal's agent is neither at its prompt nor working: work it was already doing is
   * finished first, however long it takes.
   */
  async function waitUntilReady(runId, sessionId, agentName, returningStep = null, launchAgent = null, launchCommand = null) {
    let waitedMs = 0;
    let lastState = null;
    let launched = false;
    // A launch command can be lost on its way to the shell. After a launch that the shell shows no
    // sign of, it is typed into the pane directly once; then the run fails saying so.
    let screenBeforeLaunch = null;
    let lostReadings = 0;
    let typedDirectly = false;

    while (true) {
      await delay(readinessPollMs, setTimeoutFn);
      if (getHandle(runId).stopped) return { ok: false, reason: 'stopped' };

      lastState = await readExecutionState(sessionId);
      const result = classifyReadiness(lastState);

      const quotaWait = returningStep !== null && !launched && result === 'waiting'
        && lastState.executionReason === 'agent_working' && lastState.profile?.waitingForQuota?.(lastState.lines);
      if (result === 'ready' || quotaWait) {
        const current = runStore.get(runId);
        if (current?.status === 'needs_input') {
          persistTransition(runId, { type: 'input_received', at: now() });
        }
        return { ok: true, state: lastState, launched, quotaWait };
      }

      if (result === 'exited') {
        if (returningStep !== null && !launched) {
          // The terminal is still there but its agent is not: start it again in this terminal.
          launched = true;
          waitedMs = 0;
          screenBeforeLaunch = Array.isArray(lastState?.lines) ? lastState.lines.join('\n') : null;
          launchCommand = await launchAgent();
          continue;
        }
        if (typeof launchCommand === 'string' && launchNeverArrived(lastState, screenBeforeLaunch, launchCommand)) {
          lostReadings += 1;
          if (lostReadings < LAUNCH_LOST_READINGS) continue;
          lostReadings = 0;
          if (!typedDirectly) {
            typedDirectly = true;
            let terminal;
            try {
              terminal = JSON.stringify(await inspectTerminal(sessionId));
            } catch (err) {
              terminal = `could not be inspected: ${err?.message || err}`;
            }
            console.warn(`[pipeline-run] ${runId}: the launch command for ${agentName} did not reach ${sessionId}; terminal ${terminal}; typing it into the terminal directly`);
            screenBeforeLaunch = Array.isArray(lastState?.lines) ? lastState.lines.join('\n') : null;
            await typeIntoTerminal(sessionId, launchCommand);
            continue;
          }
          failRun(runId, `The launch command for agent ${agentName} never reached its terminal ${sessionId}, also when typed into it directly. Check the terminal, then Resume.`);
          return { ok: false, reason: 'launch_lost' };
        }
        const missing = launchProgramNotFound(lastState, launchCommand);
        failRun(runId, missing
          ? `The launch command for agent ${agentName} exited: the shell could not find ${missing}, so it is not installed on the machine this run works on, or not on its PATH. Install it there or choose another agent, then Resume.`
          : `The launch command for agent ${agentName} exited.`);
        return { ok: false, reason: 'exited' };
      }
      lostReadings = 0;

      if (result === 'closed') {
        if (tmuxServerLost(runId)) {
          stopForLostServer(runId);
          return { ok: false, reason: 'closed' };
        }
        failRun(runId, returningStep === null || launched
          ? `The terminal closed while launching agent ${agentName}.`
          : terminalGoneMessage(returningStep));
        return { ok: false, reason: 'closed' };
      }

      if (result === 'needs_input') {
        const current = runStore.get(runId);
        if (current?.status === 'running') {
          // A dialog shown while launching is answered in the terminal; the agent signalled nothing.
          persistTransition(runId, { type: 'needs_input', inputRequest: null, at: now() });
        }
        // Clock pauses while needs_input.
        continue;
      }

      // waiting — resume from needs_input if the dialog cleared
      const current = runStore.get(runId);
      if (current?.status === 'needs_input') {
        persistTransition(runId, { type: 'input_received', at: now() });
      }

      // The limit is on a launch. An agent that is still working where the step returns is
      // waited for (Stop does not interrupt it); Stop, or the terminal closing, ends that wait.
      if (returningStep !== null && !launched && AGENT_AT_WORK.has(lastState?.executionReason)) continue;

      waitedMs += readinessPollMs;
      const readyMs = readinessTimeoutMs ?? currentTimeouts().agentReadySeconds * 1000;
      if (waitedMs >= readyMs) {
        failRun(runId, readinessTimeoutMessage(agentName, lastState, readyMs));
        return { ok: false, reason: 'timeout' };
      }
    }
  }

  /**
   * Whether a resumed step can go back to the terminal it had. Only a terminal that no
   * longer exists is replaced; an agent that exited in it is started again there.
   */
  async function terminalStillThere(sessionId) {
    const available = await terminalAvailable(sessionId);
    if (typeof available !== 'boolean') {
      throw new Error(`pipeline run: terminalAvailable must answer true or false for ${sessionId}`);
    }
    return available;
  }

  /**
   * The terminal in which the agent of this step already runs in this worktree, or null.
   * This run's own steps come first (the nearest earlier step, then later ones), then the
   * runs that ended in the same worktree, most recent first. An agent is the same when its
   * id and its launch command are: an edited agent starts in a terminal of its own.
   */
  async function findAgentTerminal(run, stepIndex) {
    const { agent } = run.definition.steps[stepIndex];
    const terminalOf = async (candidate, index) => {
      const other = candidate.definition.steps[index].agent;
      const { sessionId } = candidate.steps[index];
      if (sessionId === null || other.id !== agent.id || other.launchCommand !== agent.launchCommand) return null;
      return await terminalStillThere(sessionId) ? sessionId : null;
    };

    const own = [];
    for (let index = stepIndex - 1; index >= 0; index -= 1) own.push(index);
    for (let index = stepIndex + 1; index < run.steps.length; index += 1) own.push(index);
    for (const index of own) {
      const sessionId = await terminalOf(run, index);
      if (sessionId !== null) return sessionId;
    }

    // runStore.list() is ordered most recent first.
    for (const earlier of runStore.list()) {
      if (earlier.id === run.id) continue;
      if (earlier.project !== run.project || earlier.worktreePath !== run.worktreePath) continue;
      // A run that may still be typing into its terminals keeps them.
      if (ACTIVE_RUN_STATUSES.has(earlier.status)) continue;
      for (let index = earlier.steps.length - 1; index >= 0; index -= 1) {
        const sessionId = await terminalOf(earlier, index);
        if (sessionId !== null) return sessionId;
      }
    }
    return null;
  }

  function endDialogPause(runId) {
    const handle = getHandle(runId);
    if (!handle.dialogPause) return;
    handle.dialogPause = false;
    if (runStore.get(runId)?.status === 'needs_input') {
      persistTransition(runId, { type: 'input_received', at: now() });
    }
  }

  /**
   * A dialog of the agent's CLI (trust, permission, a question form) blocks a pass without any
   * signal. While one is on screen the run waits for the owner, as it does for a launch dialog;
   * it is answered in the terminal. `isOver` says the step's loop has ended.
   */
  async function watchForDialog(runId, sessionId, workflow, isOver, { agentName, stepName, settle, cwd, restartedAttempt, stepIndex, attempt, initialState }) {
    const handle = getHandle(runId);
    const over = () => isOver() || handle.stopped || handle.agentSwitch || handle.workflow !== workflow;
    // A pass whose agent sits idle at an unchanged prompt never took its prompt (the CLI was
    // still clearing or starting when it was pasted, or stopped reading input). It is sent once
    // more; then the agent's terminal is started again and the step relaunches its agent there.
    // An agent started again that still takes nothing fails the run, rather than show a pass as
    // running that nothing works on. A pass in which the agent asked for input is left alone: it
    // was working, and the owner's answer came after.
    let pickup = { pass: null, idleMs: 0, resent: false, asked: false, screen: null };
    let silentStall = { pass: null, unchangedMs: 0, warned: false, screen: null };
    let observationLost = false;
    let idleTurnReadings = 0;
    let settledIdleReadings = 0;
    let lastIdleScreen = null;
    let dialogReadings = 0;
    let exitedReadings = 0;
    let observedPass = null;
    let quotaBaseline = null;
    let quotaReadings = 0;
    let lastState = initialState;
    handle.stalled = false;
    const watchPickup = async (readiness, screen, state, observed) => {
      const pass = workflow.snapshot();
      if (pass.iteration !== pickup.pass) pickup = { pass: pass.iteration, idleMs: 0, resent: false, asked: false, screen: null };
      if (pass.iteration !== silentStall.pass) silentStall = { pass: pass.iteration, unchangedMs: 0, warned: false, screen: null };
      if (pass.status === 'needs_input') pickup.asked = true;
      const unchanged = pickup.screen !== null && pickup.screen === screen;
      pickup.screen = screen;
      const stallUnchanged = silentStall.screen !== null && silentStall.screen === screen;
      silentStall.screen = screen;
      if (pass.status === 'running' && !handle.dialogPause && runStore.get(runId)?.status === 'running' && readiness !== 'ready' && stallUnchanged) {
        silentStall.unchangedMs += dialogPollMs;
        // A running step whose screen stays unchanged, not idle at its prompt, is logged as stalled once.
        if (!silentStall.warned && silentStall.unchangedMs >= currentTimeouts().stallWarningMinutes * 60_000) {
          silentStall.warned = true;
          console.warn(`[pipeline-run] ${runId}: step ${stepName} has shown no screen change for ${Math.round(silentStall.unchangedMs / 60000)}m in ${sessionId}`);
        }
      } else {
        silentStall.unchangedMs = 0;
        silentStall.warned = false;
      }
      handle.stalled = silentStall.warned;
      if (observed || pass.status !== 'running' || pickup.asked || handle.dialogPause
        || runStore.get(runId)?.status !== 'running' || readiness !== 'ready' || !unchanged) {
        pickup.idleMs = 0;
        return;
      }
      pickup.idleMs += dialogPollMs;
      const emptyWelcome = state.profile?.emptyWelcomePrompt?.(state.lines);
      // A prompt still sitting in the input box was pasted but its Enter was taken as a newline
      // (Muse does so right after a long paste): pressing Enter sends it, pasting it again would not.
      // It is plain on screen, so it gets the short grace too.
      const draft = !pickup.resent && workflow.promptUntaken?.() === true
        && Boolean(state.profile?.draftPending?.(state.lines));
      const pickupMs = promptPickupMs ?? currentTimeouts().lostPromptSeconds * 1000;
      const grace = emptyWelcome || draft ? Math.min(pickupMs, EMPTY_WELCOME_PICKUP_MS) : pickupMs;
      if (pickup.idleMs < grace) return;
      // A remote terminal whose ssh waits at a Tailscale check never passes input on: retrying or
      // restarting the agent cannot help, so the run says what is in the way.
      const sshAuthCheck = (await inspectTerminal(sessionId))?.attachment?.sshAuthCheck ?? null;
      if (sshAuthCheck !== null) {
        if (typeof sshAuthCheck !== 'string') throw new Error(`inspectTerminal: attachment.sshAuthCheck must be a link or null for ${sessionId}`);
        runStore.recordAudit(runId, 'prompt_unclaimed', `Idle prompt unchanged for ${pickup.idleMs} ms. Terminal connection waits for Tailscale SSH authentication.`);
        failRun(runId, `The prompt for step ${stepName} cannot reach agent ${agentName}: the SSH connection to its terminal ${sessionId} is waiting for Tailscale SSH authentication. Approve it at ${sshAuthCheck}, reload the terminal, then Resume.`);
        workflow.stop();
        settle();
        return;
      }
      const action = draft ? 'Pressing Enter.' : !pickup.resent ? 'Retrying prompt delivery.' : restartedAttempt ? 'Ending attempt.' : 'Restarting agent.';
      const observation = draft ? UNSENT_DRAFT_OBSERVATION : emptyWelcome ? 'Empty Muse welcome' : 'Idle prompt';
      runStore.recordAudit(runId, 'prompt_unclaimed', `${observation} unchanged for ${pickup.idleMs} ms. ${action}`);
      pickup.idleMs = 0;
      if (draft) {
        pickup.resent = true;
        console.warn(`[pipeline-run] ${runId}: step ${stepName} left its prompt unsent in ${sessionId}; pressing Enter`);
        workflow.submitDraft();
        return;
      }
      if (!pickup.resent) {
        pickup.resent = true;
        console.warn(`[pipeline-run] ${runId}: step ${stepName} left its prompt untaken in ${sessionId}; sending it again`);
        workflow.resubmit();
        return;
      }
      if (restartedAttempt) {
        failRun(runId, `The agent ${agentName} did not start step ${stepName}, also after it was started again in its terminal: it stays idle at an unchanged prompt and takes no input. Check the terminal, then Resume.`);
        workflow.stop();
        settle();
        return;
      }
      console.warn(`[pipeline-run] ${runId}: step ${stepName} still has not taken its prompt in ${sessionId}; starting its agent again`);
      handle.agentRestart = { sessionId, cwd };
      workflow.stop();
      settle();
    };
    while (true) {
      await delay(dialogPollMs, setTimeoutFn);
      if (over()) return;
      if (handle.preview && workflow.snapshot().status === 'running') {
        await handle.preview();
        if (over()) return;
      }
      const submittedPass = workflow.submittedPass?.() ?? null;
      const state = await readExecutionState(sessionId);
      const readiness = classifyReadiness(state);
      const showsDialog = readiness === 'needs_input';
      const screen = Array.isArray(state?.lines) ? state.lines.join('\n') : null;
      await enqueueTransition(runId, async () => {
        if (over()) return;
        const unavailable = !state?.executionReason || ['tmux_lookup_failed','tmux_unavailable','missing_foreground_command'].includes(state.executionReason);
        if (unavailable !== observationLost) {
          observationLost = unavailable;
          runStore.recordAudit(runId, unavailable ? 'observation_unavailable' : 'observation_restored', null);
        }
        if (readiness === 'exited' || readiness === 'closed') {
          if (['running', 'needs_input'].includes(runStore.get(runId)?.status)
            && ['running', 'resetting', 'needs_input'].includes(workflow.snapshot().status)) {
            exitedReadings += 1;
            if (exitedReadings >= EXIT_DEBOUNCE_READINGS) {
              const message = readiness === 'closed'
                ? terminalGoneMessage(stepName)
                : `The agent ${agentName} exited during step ${stepName}. Check the terminal, then Resume.`;
              failRun(runId, message);
              workflow.stop();
              settle();
              return;
            }
          }
          return;
        }
        exitedReadings = 0;
        if (screen && workflow.snapshot().status === 'running' && typeof workflow.replayScreen === 'function') {
          if (workflow.replayScreen(screen)) return;
        }
        if (submittedPass !== observedPass) {
          observedPass = submittedPass;
          quotaBaseline = lastState?.profile?.usageLimit?.(lastState.lines) ?? null;
          quotaReadings = 0;
        }
        lastState = state;
        idleTurnReadings = readiness === 'ready' ? idleTurnReadings + 1 : 0;
        quotaReadings = readiness === 'ready' && submittedPass !== null && !showsDialog
          ? (screen === lastIdleScreen ? quotaReadings + 1 : 1) : 0;
        settledIdleReadings = readiness === 'ready' && screen === lastIdleScreen ? settledIdleReadings + 1 : (readiness === 'ready' ? 1 : 0);
        lastIdleScreen = readiness === 'ready' ? screen : null;
        const working = ['agent_working', 'agent_delegated', 'agent_background_shells'].includes(state?.executionReason);
        if (!working && !handle.stopRequested && quotaReadings >= IDLE_SETTLE_READINGS && submittedPass === workflow.submittedPass?.()) {
          const reason = state.profile?.usageLimit?.(state.lines);
          if (reason && reason !== quotaBaseline) {
            const run = runStore.get(runId);
            const progress = run?.steps[stepIndex];
            const pass = workflow.snapshot().iteration;
            if (run?.status === 'running' && run.currentStepIndex === stepIndex && progress?.status === 'running'
              && progress.attempt === attempt && progress.sessionId === sessionId && progress.iteration === pass) {
              const switched = recoverUsageLimit(run, pass, reason);
              if (switched !== null) {
                handle.agentSwitch = switched;
                settle();
                workflow.stop();
                return;
              }
            }
          }
        }
        const observed = (working || (idleTurnReadings >= 2 && settledIdleReadings >= IDLE_SETTLE_READINGS)) && workflow.observeTurn?.(working ? 'working' : 'idle', screen ?? '');
        // Observed work rules out a lost prompt, but its screen can still freeze.
        await watchPickup(readiness, screen, state, observed);
        if (over()) return;
        if (!showsDialog) {
          dialogReadings = 0;
          endDialogPause(runId);
          return;
        }
        dialogReadings += 1;
        if (dialogReadings < DIALOG_DEBOUNCE_READINGS) return;
        // A request the agent signalled, or one being answered for the owner, is left alone.
        if (handle.dialogPause || runStore.get(runId)?.status !== 'running'
          || !['running', 'resetting'].includes(workflow.snapshot().status)) return;
        persistTransition(runId, { type: 'needs_input', inputRequest: null, at: now() });
        handle.dialogPause = true;
      });
    }
  }

  /** What the agent printed before the NEEDS_INPUT signal of the pass its loop is waiting on. */
  async function readInputRequest(runId, run) {
    const identifier = getHandle(runId).workflow?.signalIdentifier?.();
    if (typeof identifier !== 'string') {
      throw new Error('pipeline run: the loop has no signal identifier while it waits for input');
    }
    const sessionId = run.steps[run.currentStepIndex].sessionId;
    return extractQuestions(await readScreen(sessionId), identifier);
  }

  /**
   * The one way an answer is typed and sent: one bracketed paste, then a separate Enter, as the loop submits its own
   * prompts. `check` throws when the answer no longer fits what is asked. It runs after the last wait, and from there
   * to Enter nothing is waited for. An answer that is not sent is taken out of the input again and leaves no record.
   * @returns {Promise<boolean>} false when the agent no longer waits for an answer
   */
  async function submitAnswer(runId, { workflow, attachment }, answer, { waits, check, record }) {
    // The loop adds a new identifier for the rest of the pass, so the answered request is never read again as a new one.
    const typed = workflow.answerText(answer);
    const asked = runStore.get(runId).inputRequest;
    attachment.write(`\x1b[200~${typed}\x1b[201~`);
    await delay(launchEnterDelayMs, setTimeoutFn);
    if (!waits()) return false;
    try {
      await check(asked);
    } catch (error) {
      if (waits()) await clearTyped(attachment, typed, waits);
      throw error;
    }
    if (!waits()) return false;
    // Recorded before it is submitted: an answer is never sent without its record.
    record();
    attachment.write('\r');
    // The loop resumes on an answer; its running snapshot moves the run out of needs_input.
    workflow.input(typed);
    // Writing it takes time in which the question could change, so the brief follows the answer.
    await refreshBrief(runId);
    return true;
  }

  /** Takes a text out of an agent's input. Ctrl+U takes a line and then the break before it; it stops no agent and does nothing in an empty input. */
  async function clearTyped(attachment, typed, waits) {
    for (let left = 2 * typed.split('\n').length; left > 0 && waits(); left -= 1) {
      attachment.write('\x15');
      await delay(Math.min(CLEAR_KEY_DELAY_MS, launchEnterDelayMs), setTimeoutFn);
    }
  }

  /**
   * Answer an agent's request instead of pausing the run, and record what was asked and answered.
   * A review or verification step is always answered, whatever the workflow or the step says and also
   * without a list of questions: checking the work never waits for the owner. Any other step is answered with its
   * own recommendations, once per pass, in a workflow whose agents decide.
   * @returns {Promise<boolean>} false when the request is the owner's to answer
   */
  async function decideForOwner(runId, run, inputRequest, snapshot) {
    const stepIndex = run.currentStepIndex;
    const defStep = run.definition.steps[stepIndex];
    // Setup follows CodeDeck's own rules, and no one answers for an agent an eval run measures.
    if (defStep.kind !== 'node') return false;
    const verifies = run.purpose !== 'eval' && checksAlone(run.definition, defStep);
    // A request without a list has no recommendation to accept. A step marked to always ask the
    // owner keeps its questions for the owner.
    const protects = protectsDecisions(run);
    // Such a run tells an agent what is wrong with its request, whoever decides in it.
    if (!protects && !verifies && (!run.definition.agentsDecide || defStep.askOwner === true || inputRequest.questions === null)) return false;
    const handle = getHandle(runId);
    const { workflow, attachment } = handle;
    const identifier = workflow.signalIdentifier();
    const moved = () => handle.stopped || handle.stopRequested || handle.workflow !== workflow || workflow.signalIdentifier() !== identifier
      || runStore.get(runId)?.status !== 'running';
    let autonomousHold = null;
    if (!verifies && adaptiveDelivery(run) && developmentNode(defStep)) {
      let holds;
      try {
        if (!recoveryHolds) throw new Error('the recovery hold reader is not configured');
        holds = await recoveryHolds(runId);
      } catch (error) {
        console.warn(`[pipeline-run] recovery holds unavailable for ${runId}: ${error.message}`);
        return false;
      }
      if (moved()) return true;
      if (holds.length > 0) {
        if (!run.definition.agentsDecide || defStep.askOwner === true) return false;
        const matched = inputRequest.questions !== null
          ? holds.find(hold => typeof hold.question === 'string' && asksOnly(inputRequest, hold))
          : null;
        if (protects && !matched) return false;
        const hold = matched ?? holds.find(one => one.state !== 'answered') ?? holds[0];
        if (hold.state === 'answered') return false;
        const generation = Number.isInteger(hold.generation) && hold.generation >= 1 ? hold.generation : 1;
        const holdKey = `${hold.boardId ?? 'board'}:${hold.ruleId ?? hold.questionId ?? 'hold'}`;
        const priorRetries = Math.max(generation - 1, handle.autonomousHoldRetries?.get(holdKey) ?? 0);
        if (priorRetries >= MAX_AUTONOMOUS_HOLD_RETRIES) {
          const label = hold.ruleId && hold.key ? `${hold.ruleId} (${hold.key})` : (hold.ruleId ?? hold.questionId ?? 'blocked repair');
          const progressDetail = `Autonomous repair hold retry limit reached for ${label} after ${priorRetries} autonomous ${priorRetries === 1 ? 'retry' : 'retries'}.`;
          persistTransition(runId, { type: 'stop', reason: 'no_progress', progressDetail, repairKey: progressDetail, at: now() });
          return 'stopped';
        }
        autonomousHold = { holdKey, nextCount: priorRetries + 1 };
      }
    }
    let refusal = null;
    let review = null;
    if (protects && !autonomousHold) {
      try {
        review = await requireDecisions().review(run, stepIndex, inputRequest);
      } catch (error) {
        console.warn(`[pipeline-run] questions of ${runId} cannot be told apart, so they wait for the owner: ${error.message}`);
        return false;
      }
      if (moved()) return true;
      if (review.verdict === 'owner') return false;
      if (review.verdict === 'refused') refusal = `${UNBOUND_ANSWER} What is wrong: ${review.problem}.`;
      else if (!run.definition.agentsDecide || defStep.askOwner === true) return false;
    }
    const pass = `${stepIndex}:${run.steps[stepIndex].attempt}:${snapshot.iteration}`;
    const answered = handle.testerAnswers?.pass === pass ? handle.testerAnswers.count : 0;
    // An agent that asks again in the same pass was not helped by the first answer.
    if (!autonomousHold && (verifies || refusal ? answered >= MAX_ANSWERS_PER_PASS : handle.decidedIdentifier === identifier)) return false;
    const answer = autonomousHold ? AUTONOMOUS_REPAIR_HOLD_ANSWER : (refusal ?? (verifies ? VERIFY_ALONE_ANSWER : ACCEPT_RECOMMENDATIONS_ANSWER));

    // Stop, a closed terminal or the agent moving on ends the wait; nothing is submitted then.
    const waits = () => !handle.stopped && !handle.stopRequested && handle.workflow === workflow && workflow.snapshot().status === 'needs_input'
      && runStore.get(runId)?.status === 'running';
    const changed = new Error('the declared questions changed');
    let sent;
    try {
      sent = await submitAnswer(runId, handle, answer, {
        waits,
        // Only an answer that settles something has to fit the questions as they are declared now.
        async check() {
          if (review?.verdict === 'automatic' && !isDeepStrictEqual(await requireDecisions().review(run, stepIndex, inputRequest), review)) throw changed;
        },
        record() {
          decisionStore.add({
            runId,
            stepIndex,
            stepName: defStep.name,
            pass: snapshot.iteration,
            questions: inputRequest.questions ?? 'The agent asked for input without listing its questions.',
            truncated: inputRequest.truncated,
            answer,
          });
          if (autonomousHold) (handle.autonomousHoldRetries ??= new Map()).set(autonomousHold.holdKey, autonomousHold.nextCount);
          if (verifies || refusal) handle.testerAnswers = { pass, count: answered + 1 };
        },
      });
    } catch (error) {
      if (review?.verdict !== 'automatic') throw error;
      if (moved()) return true;
      if (error === changed) return decideForOwner(runId, run, inputRequest, snapshot);
      console.warn(`[pipeline-run] questions of ${runId} could not be read again, so they wait for the owner: ${error.message}`);
      return false;
    }
    // The identifier the agent now signals under: asking again under it is asking again in this pass.
    if (sent && !autonomousHold) handle.decidedIdentifier = workflow.signalIdentifier();
    return true;
  }

  async function refuseBlanketAnswer(run, unavailable) {
    const request = run.inputRequest;
    // A question about one blocked repair keeps its own way, but only when nothing else is asked with it.
    if (adaptiveDelivery(run) && request?.questions && recoveryHolds
      && (await recoveryHolds(run.id)).some(hold => asksOnly(request, hold))) return;
    const { verdict, questions } = await requireDecisions().review(run, run.currentStepIndex, request);
    if (verdict === 'refused') throw unavailable('This request is not bound to a declared question, so no answer can be given to it. Stop and resume the run to have it put again.');
    if (questions.some(mixesAuthority)) throw unavailable('A technical question in this request also asks for access or for leave to delete something or for leave to pass data on, or would let more people see or use something. Stop and resume the run so the agent can ask for permission in a question of its own.');
    if (questions.some(isProtected)) throw unavailable('These questions are answered one by one, under Needs your input.');
  }

  // Read the exact attempt: a note from a previous failed round cannot substantiate this one.
  function verificationOutcome(run, index) {
    const note = noteStore.latestByStep(run.id).get(index);
    if (note?.attempt !== run.steps[index].attempt || note.status !== 'written') {
      throw new Error(`${run.definition.steps[index].name} requires an updated verification note for this attempt`);
    }
    const content = noteStore.lastContent(run.id, index);
    if (!content?.trim()) throw new Error('The verification note must describe the outcome');
    return content;
  }

  function isVerifier(run, step) {
    return isVerificationStep(run.definition, step) || verificationPrompts.has(step.prompt) || step.role === 'Tester';
  }

  function adaptiveWork(run) {
    return run.purpose === 'work' && Boolean(run.definition.adaptive);
  }

  function adaptiveDelivery(run) {
    return adaptiveWork(run) && run.definition.adaptive.intent === 'deliver';
  }

  // An independent agent chooses the suites after dispatch, including those in
  // other repositories. Reserve one slot per host before any Adaptive verifier
  // starts, and keep it while a question waits for the owner: an answer typed in the
  // terminal starts the agent before the controller could reserve it again.
  function needsVerifySlot(run) {
    const index = run.currentStepIndex;
    return adaptiveWork(run) && isVerifierStep(run.definition, run.definition.steps[index], index);
  }

  async function reserveVerifySlot(run, waiting) {
    const handle = getHandle(run.id);
    let queued = false;
    while (waiting()) {
      handle.releaseVerify ??= tryHeavyVerify(run.host, verificationLockDir);
      if (handle.releaseVerify) {
        if (queued) runStore.recordAudit(run.id, 'verifier_ready');
        return true;
      }
      // The wait is no verification time: repair-budget.js charges nothing between the two records.
      if (!queued) runStore.recordAudit(run.id, 'verifier_queued', `Waiting for another verifier on ${run.host}`);
      queued = true;
      await delay(250, setTimeoutFn);
    }
    return false;
  }

  function releaseVerifySlot(handle) {
    handle.releaseVerify?.();
    handle.releaseVerify = null;
  }

  // Stop detaches the controller without interrupting the agent. Keep the slot
  // outside the run handle so a new attempt cannot reuse it while the old one works.
  async function releaseWhenVerifierStops(runId, sessionId, release) {
    let reported = false;
    for (;;) {
      try {
        const state = await readExecutionState(sessionId);
        if (!AGENT_AT_WORK.has(state?.executionReason)
            && ['ready', 'exited', 'closed', 'needs_input'].includes(classifyReadiness(state))) break;
        reported = false;
      } catch (error) {
        // A failed observation is no evidence that the old suite stopped.
        if (!reported) console.error(`[pipeline-run] verification terminal observation failed for ${runId}:`, error);
        reported = true;
      }
      await delay(250, setTimeoutFn);
    }
    release();
  }

  // Null when the rule does not apply to the step.
  function verifierEligibility(run, stepIndex, sessionId = null) {
    const definition = run.definition;
    const step = definition.steps[stepIndex];
    if (!adaptiveWork(run) || !isVerifierStep(definition,step,stepIndex)) return null;
    const developers = definition.steps.map((item, index) => developmentNode(item) ? index : null)
      .filter(index => index !== null);
    const participation = runStore.participation(run.id).attempts;
    const authors = [
      ...participation.filter(row => developers.includes(row.stepIndex)).map(row => row.agentId),
      ...developers.map(index => definition.steps[index].agent.id),
    ];
    const developerSessionIds = developers.flatMap(index => {
      const history = run.steps[index];
      return [history.sessionId, ...(history.priorSessionIds ?? [])].filter(Boolean);
    });
    return checkVerifierEligibility({
      verifierAgentId: step.agent.id,
      verifierSessionId: sessionId,
      authors,
      developerSessionIds,
    });
  }

  function assertIndependentVerifier(run, stepIndex, sessionId = null) {
    if (verifierEligibility(run, stepIndex, sessionId)?.eligible === false) {
      throw new Error('Independent verification requires an agent and terminal outside Develop.');
    }
  }

  // Spec §8.3: what is wrong with a test or its evidence is Verify's own work, never a round of Develop.
  function onlyForVerifier(content, attempt) {
    const {canonical, impacts, causes} = repairRecords(content, attempt);
    return canonical.size > 0 && [...canonical.keys()].every(id => classifyVerificationFailure({
      impact:impacts.get(id) ?? null, cause:causes.get(id)?.classification ?? null, reproduced:true}).owner === 'verify');
  }

  function pinHandoffOwner(run, pass, checkIds) {
    const stepIndex = run.currentStepIndex;
    const {attempt} = run.steps[stepIndex];
    const {agent} = run.definition.steps[stepIndex];
    // The attempt journal includes solo assignments and team changes. Older
    // definitions have no revision, so pin their executing agent at handoff.
    const pinned = runStore.participation(run.id).attempts.find(row => row.stepIndex === stepIndex && row.attempt === attempt);
    if (agent.assignment && !pinned) throw new Error('Developer handoff requires a matching attempt assignment');
    noteStore.pinDeveloperHandoff(run.id, {
      stepIndex, attempt, pass, checkIds, agentId:pinned ? pinned.agentId : agent.id,
      agentRevision:pinned ? pinned.agentRevision : null,
      teamId:pinned ? pinned.teamId : null, teamRevision:pinned ? pinned.teamRevision : null,
    });
  }

  // The audit identifies accepted rounds. Notes alone also include interrupted
  // attempts, and several snapshots can belong to the same attempt.
  function repeatedFailures(run, stepIndex) {
    const attempts = runStore.acceptedVerificationAttempts(run.id, stepIndex);
    const latest = run.steps[stepIndex].attempt;
    if (attempts.length < 2 || attempts.at(-1) !== latest) return premiseReview([]);
    const wanted = new Set(attempts);
    const notes = new Map();
    for (let offset = 0; wanted.size; offset += 100) {
      const page = noteStore.list(run.id, {stepIndex, offset, limit:100, direction:'desc'});
      for (const note of page) {
        if (note.status === 'written' && wanted.delete(note.attempt)) notes.set(note.attempt, note.content);
      }
      if (page.length < 100) break;
    }
    // An unchanged handoff is not a new report of the same failure.
    if (!notes.has(latest)) return premiseReview([]);
    return premiseReview(attempts.filter(attempt => notes.has(attempt))
      .map(attempt => ({attempt, content:notes.get(attempt)})));
  }

  function checkedPlan(handle,content,attempt,completed) {
    const plan = repairPlan(content,attempt);
    if (completed && plan.length) throw new Error('Return CONTINUE for an outstanding product REPAIR');
    // A failing independent case reopens that rule. All other repaired rules
    // still need a fresh passing example, even on a clean phase advance.
    const passed = handle.holdouts.filter(p=>!plan.some(item=>item.key === p.ruleId));
    requireHoldouts(content,attempt,passed);
    return plan;
  }

  function nextHoldouts(run,index,attempt) {
    const previous = runStore.acceptedVerificationAttempts(run.id,index).at(-1);
    const delivered = number => noteStore.verificationDeliveries(run.id,index,number) ?? [];
    const seen = new Set(previous ? delivered(previous).map(row=>row.id) : []);
    const internal = delivered(attempt).filter(row=>row.proof && !seen.has(row.id)).map(row=>row.proof);
    const returning = noteStore.premiseProofs(run.id)
      .filter(p=>p.verifierIndex === index && p.verifierAttempt === previous);
    return [...internal,...returning];
  }

  /** What failed in each of the last checks in a row. A check that found nothing, or was never read, begins anew. */
  function convergenceOf(run, index) {
    const failed = new Map();
    for (const row of noteStore.verificationObligations(run.id)) {
      if (row.stepIndex !== index) continue;
      if (!failed.has(row.attempt)) failed.set(row.attempt, new Set());
      failed.get(row.attempt).add(row.canonicalCheckId);
    }
    const rounds = [];
    for (let attempt = run.steps[index].attempt; failed.has(attempt); attempt -= 1) rounds.unshift(failed.get(attempt));
    return {
      defectCounts: rounds.map(checks => checks.size),
      repeatedRule: rounds.length > 1 && [...rounds.at(-1)].some(check => rounds.at(-2).has(check)),
    };
  }

  function repairPause(run, blocked) {
    const index = run.currentStepIndex;
    const step = run.definition.steps[index];
    if (run.purpose !== 'work' || blocked?.verificationRetry || !isVerifierStep(run.definition, step, index)) return null;
    if (run.definition.notesDir && !blocked) {
      const content = noteStore.lastContent(run.id,index);
      // A clean phase can legitimately request development of the next phase.
      if (!repairRecords(content, run.steps[index].attempt).findings.length) return null;
    }
    // Recurring rules add mandatory design and proof instructions to the next
    // Develop dispatch. Only an exhausted repair budget needs owner action here.
    const budget = runStore.repairBudget(run.id, index, now(), convergenceOf(run, index));
    if (!budget.exceeded) return null;
    return REPAIR_BUDGET_STOP + '. ' + Math.floor(budget.spentMs / 60000)
      + ' active minutes spent. Resume grants another ' + REPAIR_BUDGET_MS / 60000 + ' active minutes.';
  }

  function verificationStep(run,stepIndex,attempt) {
    const step = run.definition.steps[stepIndex];
    let candidateDigest = null;
    if (runStore.quality && (step.testCapability || step.reviewCapability)) {
      const events = runStore.quality.listEvents(run.id)
        .filter(event=>event.body.stepIndex === stepIndex && event.body.attempt === attempt);
      // Initial evidence predates permitted Test edits. Use the final checkout
      // from the accepted Test submission, or the reconciled Review-only one.
      const final = events.findLast(event=>event.kind === 'check' && event.body.protocol === 'test-v1')
        ?? events.findLast(event=>event.kind === 'reconciliation');
      if (final) candidateDigest = final.body.candidateDigest;
    }
    return {stepIndex,stepName:step.name,attempt,candidateDigest};
  }

  function previousProof(current, closer, attempt, dispatch) {
    const step = verificationStep(current,closer,attempt);
    const content = noteStore.lastContent(current.id,closer);
    const observed = repairObligations(content,step,noteStore.verificationDeliveries?.(current.id,closer,attempt));
    const recorded = () => noteStore.verificationObligations(current.id)
      .filter(row=>row.stepIndex === closer && row.attempt === attempt)
      .map(({createdAt,dispatchedAt,...item})=>item);
    let checks = recorded();
    // A resumed, pre-journal attempt may have only its note. Pin it once, when
    // it is actually sent back to the developer. Never backfill old attempts.
    if (!checks.length && observed.length && dispatch) {
      noteStore.pinVerification(current.id,observed);
      checks = recorded();
    }
    if ((checks.length || dispatch) && !isDeepStrictEqual(checks.filter(row=>row.evidence.length),observed))
      throw new Error('Verifier note differs from the recorded checks for step '+closer+', attempt '+attempt);
    return {content,checks:checks.length ? checks : observed};
  }

  function repairIssueIds(runId,checks) {
    return new Map(groupedChecks(checks).map(([root]) => [
      root.checkId, verifierIssueId(runId,root.stepIndex,root.attempt,root.checkId),
    ]));
  }

  function issueMarkers(issueIds) {
    return [...issueIds].map(([checkId,issueId]) => 'REPAIR_ISSUE '+issueId+' '+checkId);
  }

  function groupedDispatch(checks) {
    const lines = [];
    for (const group of groupedChecks(checks)) {
      if (group.length > 1) lines.push('Fix once. Prove all linked checks: '+group.map(row=>row.checkId).join(', ')+'.');
      const seen = new Set();
      for (const row of group) {
        if (!row.evidence.length) lines.push(row.checkId+' | '+row.reason);
        for (const finding of row.evidence) {
          const observation = finding.slice(row.checkId.length);
          if (!seen.has(observation)) lines.push(finding);
          seen.add(observation);
        }
      }
    }
    return lines.join('\n');
  }

  /** The build receipts of a verification step and the worktrees they may come from, or null where it has none. */
  async function readReceipts(current) {
    const index = current.currentStepIndex;
    const step = current.definition.steps[index];
    if (!current.definition.notesDir || !readGradleReceipts || step.kind !== 'node' || !isVerificationStep(current.definition, step)) return null;
    const records = await readGradleReceipts({worktreePath:current.worktreePath,host:current.host,definition:current.definition,
      stepIndex:index,attempt:current.steps[index].attempt});
    if (!records.length) return null;
    return { records, roots: (await listRunPlaces(current))?.worktrees.map(tree => tree.path) ?? [current.worktreePath] };
  }

  async function captureHandoff(current, pass, completed = false) {
    const index = current.currentStepIndex;
    if (current.definition.steps[index].kind !== 'node') return;
    await recordNote(current, index, pass);
    const relative = notePath(current.definition, index);
    const step = current.definition.steps[index];
    const developer = current.purpose === 'work' && developmentNode(step);
    if (!relative) {
      if (developer) pinHandoffOwner(current, pass, []);
      return;
    }
    const note = noteStore.latestByStep(current.id).get(index);
    const present = note?.attempt === current.steps[index].attempt && note.pass === pass && ['written','unchanged'].includes(note.status);
    if (!present && (index < current.steps.length - 1 || step.repeat.mode === 'loop_back')) {
      throw new Error(`Required handoff verification note on ${current.host} at ${current.worktreePath}/${relative} is ${note?.status ?? 'unavailable'}.`);
    }
    const attempt = current.steps[index].attempt;
    if (developer) {
      const checks = present ? deliveredChecks(noteStore.lastContent(current.id, index), attempt) : [];
      const families = getHandle(current.id).regressions;
      if (families.length) {
        const problem = validateRegression(noteStore.lastContent(current.id, index), families, attempt);
        if (problem) throw new Error(problem);
      }
      const task = getHandle(current.id).proofTask;
      const proofs = task && await checkProof(task,noteStore.lastContent(current.id,index),current,resolveHostTools);
      pinHandoffOwner(current, pass, checks);
      if (proofs) noteStore.pinPremiseProofs(current.id,proofs);
    }
    keepVerification(current, pass, completed, present, await readReceipts(current));
  }

  /** What a verification step hands on: the repairs its note asks for, its build receipts and its timings. Nothing here waits. */
  function keepVerification(current, pass, completed, present, receipts) {
    const index = current.currentStepIndex;
    const step = current.definition.steps[index];
    const attempt = current.steps[index].attempt;
    const note = noteStore.latestByStep(current.id).get(index);
    if (current.purpose === 'work' && present && isVerifierStep(current.definition, step, index)) {
      const handle = getHandle(current.id);
      const content = noteStore.lastContent(current.id,index);
      // Recheck the exact note being archived. A successful preview never authorizes later changes.
      if (handle.probesAsked && (handle.acceptedPlan || current.workflowState?.request?.command.includes(probeInstruction(attempt)))) {
        const archived = checkedPlan(handle,content,attempt,completed);
        if (handle.acceptedPlan && !isDeepStrictEqual(archived,handle.acceptedPlan))
          throw new Error('The repair plan changed after verifier acceptance. Submit the checks again.');
      }
      const checks = repairObligations(content,verificationStep(current,index,attempt),
        noteStore.verificationDeliveries?.(current.id,index,attempt));
      if (checks.length) noteStore.pinVerification(current.id,checks);
    }
    if (receipts) {
      const { records, roots } = receipts;
      const latest = new Map();
      for (const record of records) {
        if (!roots.some(root => record.cwd === root || record.cwd.startsWith(root + '/'))) throw new Error('Gradle receipt cwd outside run worktrees');
        const command = './gradlew --console=plain ' + record.tasks.join(' ');
        const detail = `Worker receipt ${record.id}: ${command} in ${record.cwd}, exit ${record.exitCode}, ${record.executed} executed, ${record.reused} reused, ${record.skipped} skipped; ${record.startedAt} to ${record.endedAt}; output SHA-256 ${record.outputDigest}`;
        runStore.recordAudit(current.id,'build_receipt',detail.slice(0,2000));
        latest.set(JSON.stringify([record.cwd,record.tasks]),record);
      }
      const failed = [...latest.values()].find(record => record.exitCode !== 0);
      if (completed && failed) throw new Error(`Gradle verification returned exit ${failed.exitCode} for ${failed.tasks.join(' ')}`);
    }
    if (present && isVerifier(current, step)) {
      const content = noteStore.lastContent(current.id, index);
      if (note.status === 'written' && /^\s*TIMING\b/m.test(content)) {
        const steps = current.steps.slice();
        steps[index] = { ...steps[index], iteration: pass };
        const alerts = runStore.testTiming.record({ ...current, steps }, index, content);
        for (const alert of alerts) runStore.recordAudit(current.id, 'verification_report', alert.action);
      }
      const digest = createHash('sha256').update(content).digest('hex');
      runStore.recordAudit(current.id,'verification_report',`Agent-reported checks in ${notePath(current.definition, index)} (SHA-256 ${digest})`);
    }
  }

  function switchAgentBeforeDispatch(runId, stepIndex, attempt, pass) {
    const handle = getHandle(runId);
    const run = runStore.get(runId);
    if (handle.stopped || handle.stopRequested || handle.agentRestart || !run
      || !['running', 'needs_input'].includes(run.status) || run.currentStepIndex !== stepIndex
      || run.steps[stepIndex].attempt !== attempt || !run.definition.steps[stepIndex].nextAgent
      || run.definition.steps[stepIndex].nextAgentRound) return false;
    if (run.steps[stepIndex].iteration !== pass) throw new Error('The completed pass changed before agent reassignment.');
    if (run.status === 'needs_input') persistTransition(runId, { type: 'input_received', at: now() });
    persistTransition(runId, { type: 'agent_switched', at: now() });
    handle.agentSwitch = true;
    return true;
  }

  function requiresClosingEvidence(run) {
    const index = run.currentStepIndex;
    return run.purpose !== 'eval' && run.definition.progressFile !== null && index === run.steps.length - 1
      && isVerificationStep(run.definition, run.definition.steps[index]);
  }

  async function closingSourceFingerprint(run) {
    const fingerprint = await fingerprintSources(run, { excludeProgress: true });
    if (!/^[a-f0-9]{64}$/.test(fingerprint)) throw new Error('Invalid closing Test source fingerprint');
    return fingerprint;
  }

  async function enforceClosingEvidence(run, command) {
    const index = run.currentStepIndex;
    const attempt = run.steps[index].attempt;
    const progress = await readProgress(run);
    if (progress === null) throw new Error(`Closing Test decision cannot read the required progress file (${run.definition.progressFile})`);
    const entry = noteStore.latestByStep(run.id).get(index);
    const note = entry && { status: entry.status, attempt: entry.attempt, content: noteStore.lastContent(run.id, index) };
    const result = inspectClosingEvidence({ note, attempt, progress, suites: [], repos: [] });
    if (!result.ok) throw new Error(result.missing);

    const startingFingerprint = [...command.matchAll(/^Closing Test source fingerprint: ([a-f0-9]{64})$/gm)].at(-1)?.[1];
    if (!startingFingerprint || await closingSourceFingerprint(run) !== startingFingerprint) {
      throw new Error('The source changed since Test started or its starting fingerprint is unavailable. Resume Test and rerun the final suite.');
    }
    const verified = await closingEvidence(run, note, progress);
    if (!verified.ok) throw new Error(verified.missing);
  }

  // The repositories of the run whose worktree differs from where it started: each needs a SUITE line.
  async function changedRepositories(run) {
    const places = await listRunPlaces(run, { includeGit: true });
    if (!places?.worktrees?.some(tree => tree.path === run.worktreePath)) throw new Error('Closing Test decision requires the recorded worktree');
    const repos = [];
    const remoteHost = run.host && run.host !== 'local' ? run.host : null;
    for (const tree of places.worktrees) {
      const inspected = remoteHost ? await inspectCommitWorktree(tree, remoteHost) : await inspectCommitWorktree(tree);
      if (inspected.dirty || inspected.head !== tree.baseCommit) repos.push({ repository: inspected.repository });
    }
    return repos;
  }

  async function closingEvidence(run, note, progress = undefined, repos = undefined) {
    const read = progress === undefined ? await readProgress(run) : progress;
    if (read === null) return { ok: false, kind: 'substance', missing: `Closing Test decision cannot read the required progress file (${run.definition.progressFile})` };
    let suites;
    try {
      suites = parseSuiteLines(note.content ?? '');
    } catch (error) {
      return { ok: false, kind: 'form', missing: error.message };
    }
    // Only a delivery run judges a suite that already fails on its base (closure-decision.js).
    if (isDelivery(run) && suites.some(suite => suite.exitCode !== 0)) {
      const { repositories } = await verificationInputs(run).buildManifest(run);
      const { proofs } = inspectTestProofs(note.content);
      suites = suites.map(suite => ({ ...suite, knownFailure: isKnownSuiteFailure(suite, proofs, repositories) }));
    }
    return inspectClosingEvidence({ note, attempt: note.attempt, progress: read, suites, repos: repos ?? await changedRepositories(run) });
  }

  // Capture on the producer's forward edge, before moving the cursor. A
  // loop-back may target exactly the same step as Plan did, and a failed
  // capture must leave Resume on the producer, never its downstream consumer.
  async function inspectPlanHandoff(run, pass) {
    const index = run.currentStepIndex;
    const def = run.definition.steps[index];
    if (!stepCapturesPlan(def) || run.host !== 'local' || !runStore.quality) return;
    // The plan an adaptive run's developer makes is its own working note, never scope to be captured.
    if (run.definition.adaptive && developmentNode(def)) return;
    const previous = runStore.quality.latestSnapshot(run.id);
    if (!previous) return; // Runs launched without a quality snapshot keep their original protocol.
    const prior = previous.body.capturedAtStep;
    const attempt = run.steps[index].attempt;
    const rechecking = prior?.stepIndex === index && prior.attempt === attempt;
    const notes = run.definition.notesDir;
    try {
      if (!qualityFs && !(await pathExists(run.worktreePath))) throw new Error('The plan worktree is missing');
      await captureGeneratedPlan({
        run, qualityStore: runStore.quality, roots: [run.worktreePath], host: run.host, fs: qualityFs,
        progressFile: run.definition.progressFile, planFiles: notes ? [notes + '/plan.md'] : [],
        stepIndex: index, stepName: def.name, attempt,
        pass: rechecking ? prior.pass : pass,
      });
    } catch (error) {
      const failed = new Error('Plan capture failed: ' + String(error?.message || error), {cause: error});
      if (run.status === 'awaiting_approval') failed.code = 'ACTION_REFUSED';
      throw failed;
    }
    if (getHandle(run.id).stopRequested) throw new Error('Workflow stopped during plan capture');
    // A critical dependency the plan adds does not hold the run: it is a check Verify has to prove, and
    // one it cannot prove is listed for the owner after the run (closure-decision.js).
  }

  async function applyWorkflowSnapshot(runId, snapshot, command) {
    if (!runStore.get(runId)) return { terminal: true };
    // The loop moved on, so the agent is past any dialog it was showing.
    endDialogPause(runId);
    const current = runStore.get(runId);
    if (['complete', 'error', 'stopped'].includes(current.status)) {
      return { terminal: true };
    }

    let blocked = null;
    // The last allowed pass ends here without the gate before a further one. Work that is ready for
    // its check is handed over, so that the limit never pauses it.
    if (snapshot.status === 'stopped' && snapshot.limitReached
      && (await settleDevelopment(runId, current.currentStepIndex, 'CONTINUE'))?.action === 'hand_over') {
      snapshot = { ...snapshot, status: 'complete', limitReached: false };
    }
    // COMPLETE at a planned check says that the check is done, not the work: building goes on.
    const held = current.steps[current.currentStepIndex].check;
    const planned = held?.kind === 'planned';
    if (planned && snapshot.status === 'complete') snapshot = { ...snapshot, status: 'stopped', limitReached: true };
    if (snapshot.status === 'complete') {
      await captureHandoff(current, snapshot.iteration, true);
      if (current.purpose !== 'eval' && verificationPrompts.has(current.definition.steps[current.currentStepIndex].prompt)) verificationOutcome(current, current.currentStepIndex);
      if (requiresClosingEvidence(current)) await enforceClosingEvidence(current, command);
      if (current.status === 'needs_input') {
        persistTransition(runId, { type: 'input_received', at: now() });
      }
      if (await failIfSetupDirty(current)) {
        return { terminal: true };
      }
      const step = current.definition.steps[current.currentStepIndex];
      const last = current.currentStepIndex === current.steps.length - 1;
      await inspectPlanHandoff(current, snapshot.iteration);
      if (step.testCapability || (last && !step.approval))
        blocked = await checkExit(current,last ? 'completion' : 'test');
      if (!blocked) {
        // With an approval the turn ends when the owner gives it: work sent back is still the same turn.
        const { turns = await endOfCheck(current, 'passed'), cause } = step.approval ? {} : await endOfDevelopment(runId, current.currentStepIndex);
        persistTransition(runId, { type: step.approval ? 'approval_requested' : 'step_complete', at: now(), ...(cause && { cause }) }, turns);
        return { terminal: true };
      }
      // The same open items as the previous attempt stop the run. Resume starts this step
      // again, which cannot close an item that belongs to another step: the owner's Resume
      // sends such an item to its own step once more, and the next repeat stops again.
      const target = step.repeat?.mode !== 'loop_back' ? null : blocked.route === 'review' ? blocked.reviewIndex
        : blocked.route === 'test' ? blocked.testIndex : step.repeat.toStepIndex;
      const resumed = blocked.repeated && target !== null && target !== current.currentStepIndex
        && runStore.lastAuditKindOf(runId, ['resume','loop_back']) === 'resume';
      if (!step.testCapability || blocked.route === 'owner' || (blocked.repeated && !resumed))
        throw new Error('Candidate evidence incomplete. ' + blocked.reasons.join(' ')
          + (blocked.repeated ? ' The previous attempt ended with the same open items, so no further automatic attempt was started.' : ''));
      if (blocked.route === 'repair' && step.repeat.mode === 'loop_back') {
        const index = current.currentStepIndex;
        if (blocked.repairs.length) noteStore.pinClosureRepairs(runId,
          verificationStep(current,index,current.steps[index].attempt),blocked.repairs);
      }
      // Use the existing capped loop for a rejected COMPLETE, including its stop guards.
      snapshot = {...snapshot,status:'stopped',limitReached:true};
    }

    // Only a fresh, controller-validated decision may take this path. A terminal
    // error or agent-written text alone never authorizes another attempt.
    const owner = getHandle(runId);
    const retry = owner.testRetry;
    if (snapshot.status === 'error' && retry && retry.reason === snapshot.error && !owner.stopRequested
        && current.status === 'running' && current.currentStepIndex === retry.stepIndex
        && current.steps[retry.stepIndex].attempt === retry.attempt) {
      owner.testRetry = null;
      const previous = testRetryKind(runStore.lastAuditDetail(runId,retry.stepIndex,'loop_back'), retry.attempt);
      if (previous) {
        if (!retry.correction && previous === 'progress')
          throw new Error('Repeated Test progress changes. Resolve the edits before resuming.');
        persistTransition(runId, {type:'stop', reason:'no_progress', at:now(),
          repairKey:'Verification inputs changed again during the fresh attempt. Review the edits before resuming.'});
        return {terminal:true};
      }
      blocked = {route:'test',testIndex:retry.stepIndex,reasons:[retry.pin],verificationRetry:true};
      snapshot = {...snapshot,status:'stopped',limitReached:true};
    }
    // The check before a pass ended the workflow because passes stopped ticking tasks: the work
    // is not broken, so the run stops for the owner to look and Resume instead of failing.
    const stall = owner.passStall;
    if (snapshot.status === 'error' && stall && stall.reason === snapshot.error && !owner.stopRequested
        && current.status === 'running' && current.currentStepIndex === stall.stepIndex
        && current.steps[stall.stepIndex].attempt === stall.attempt) {
      owner.passStall = null;
      persistTransition(runId, { type: 'stop', reason: 'no_progress', repairKey: stall.reason, at: now() });
      return { terminal: true };
    }
    if (snapshot.status === 'error') {
      failRun(runId, snapshot.error || 'Workflow error');
      return { terminal: true };
    }

    if (snapshot.status === 'stopped' && snapshot.limitReached) {
      const closer = current.definition.steps[current.currentStepIndex];
      const repeat = closer?.repeat;
      const closing = current.steps[current.currentStepIndex];
      const phased = isRoundsPerPhase(repeat?.roundsPerPhase);
      // A loop with rounds per phase reads its plan before deciding: the phase it is in sets
      // the budget. Without a readable phased plan only the overall ceiling applies.
      const managed = repeat?.noProgressRounds !== undefined;
      /** What this round comes to for the loop. A planned check says it with its own reading (`stated`), which takes no other. */
      const roundAfter = async stated => {
        const phasedRead = phased || managed ? await readLoopProgress(runId, current, phased, stated?.progress) : null;
        // Any check but a planned one that goes round again found repairs.
        const result = stated?.result ?? 'repairs';
        // One that covered no built or repaired phase counts as a round, or an unfinished phase could go round for ever.
        const passed = result === 'passed' && held.covered.length > 0;
        const settledBudget = phased && phasedRead?.progress ? settlePhaseBudget(closing.phaseBudget, phasedRead.progress.phase, closing.roundsCompleted) : null;
        const phaseBudget = passed && settledBudget ? restartPhaseBudget(phasedRead.progress.phase, closing.roundsCompleted) : settledBudget;
        return { phasedRead, result, passed, settledBudget, phaseBudget, limit: passed ? null : loopLimitReached(repeat, { ...closing, phaseBudget }) };
      };
      // What the repairs of this round are about, by the sources they were found in. Read once.
      const keyed = !blocked?.verificationRetry && current.definition.notesDir && isVerifierStep(current.definition, closer, current.currentStepIndex) && fingerprintSources
        && command.includes(repairInstruction(closing.attempt));
      let sources = null;
      const readSources = async () => {
        if (sources !== null) return sources;
        const fingerprint = await fingerprintSources(current);
        if (!/^[a-f0-9]{64}$/.test(fingerprint)) throw new Error('Invalid source fingerprint');
        return sources = fingerprint;
      };
      // A planned check says itself what it came to. Everything that has to be waited for comes before its last
      // reading, and from there to the stored transition nothing waits: a result that lost its support on the way
      // goes back to the same pass, and nothing of it is kept.
      let stated = null;
      if (planned && !blocked) {
        stated = await settledResult(current);
        if (stated.ok) {
          const receipts = await readReceipts(current);
          if (keyed) await readSources();
          let inspected = false;
          const inspectsLimit = async () => closer.testCapability && !inspected && (await roundAfter(stated)).limit !== null;
          do {
            if (await inspectsLimit()) {
              const { content } = stated.note;
              await checkExit(current, 'limit', { lastContent: () => content });
              inspected = true;
            }
            stated = await settledResult(current, stated);
          } while (stated.ok && await inspectsLimit());
          if (stated.ok && isAtWork(runId, current)) {
            storeNote(current, current.currentStepIndex, snapshot.iteration, stated.note,
              noteStore.hasPass(runId, current.currentStepIndex, closing.attempt, snapshot.iteration));
            keepVerification(current, snapshot.iteration, false, true, receipts);
          }
        }
        // Stopped, or its terminal closed, while all this was read.
        if (!isAtWork(runId, current)) return { terminal: true };
        if (!stated.ok) {
          const handle = getHandle(runId);
          const answer = noteCorrection(stated.missing);
          const correction = handle.publishCorrection ? await handle.publishCorrection(answer) : answer;
          if (!isAtWork(runId, current)) return { terminal: true };
          handle.workflow.reopen(correction);
          return { terminal: false };
        }
      } else if (!blocked) await captureHandoff(current, snapshot.iteration);
      if (!blocked && current.status === 'needs_input') {
        persistTransition(runId, { type: 'input_received', at: now() });
      }
      // The capped attempt's findings, archived with the pause so the granted round
      // dispatches the current repairs instead of the previous loop's. No progress stop
      // here: the pause itself preserves everything for the owner's decision.
      const repairKeyForCap = async () => {
        if (blocked?.verificationRetry) return blocked.reasons[0];
        if (!keyed) return undefined;
        const {findings} = repairRecords(noteStore.lastContent(runId, current.currentStepIndex), closing.attempt);
        return [createHash('sha256').update(JSON.stringify([await readSources(),findings])).digest('hex'), ...findings].join('\n').slice(0,2000);
      };
      if (repeat?.mode === 'once') {
        if (requiresClosingEvidence(current)) throw new Error('Closing Test requires a COMPLETE signal after successful verification.');
        await inspectPlanHandoff(current, snapshot.iteration);
        persistTransition(runId, { type: closer.approval ? 'approval_requested' : 'step_complete', at: now() });
      } else if (repeat?.mode === 'loop_back') {
        const { phasedRead, result, passed, settledBudget, phaseBudget, limit } = await roundAfter(stated);
        // The closing round finished the phase whose budget the step held (a phase of the plan has
        // position 1 or later; Final checks is position 0). Its rounds are recorded only once the
        // transition that replaces the budget is stored, so a close that fails and runs again
        // does not record the phase twice.
        const heldBudget = closing.phaseBudget;
        const finishedPhase = heldBudget && heldBudget.position > 0 && settledBudget && settledBudget !== heldBudget
          ? { runId, stepIndex: current.currentStepIndex, phaseNumber: heldBudget.number, phaseTitle: heldBudget.title, rounds: closing.roundsCompleted + 1 - heldBudget.startRound }
          : null;
        const recordFinishedPhase = () => { if (finishedPhase) phaseRoundStore.append(finishedPhase); };
        if (limit !== null) {
          if (closer.testCapability && !stated) await checkExit(current,'limit');
          persistTransition(runId, { type: 'limit_reached', repairKey: await repairKeyForCap(), limit, ...(phaseBudget ? { phaseBudget } : {}), at: now() },
            blocked?.verificationRetry ? undefined : await endOfCheck(current, result, stated?.progress));
          recordFinishedPhase();
          return { terminal: true };
        }
        const counts = phasedRead?.progress;
        const finalChecks = managed && (phaseBudget?.position === 0 ||
          (!phased && (!counts || counts.tasksDone === counts.tasksTotal)));
        const progressDetail = repairPause(current, blocked);
        const usesLedger = adaptiveDelivery(current) && !blocked
          && isVerifierStep(current.definition,closer,current.currentStepIndex)
          && developmentNode(current.definition.steps[repeat.toStepIndex]);
        const ledgerBounds = usesLedger && bounded({adaptive:true,
          content:noteStore.lastContent(runId,current.currentStepIndex),attempt:closing.attempt});
        if (!passed && !ledgerBounds && !progressDetail && finalChecks && !blocked?.verificationRetry) {
          const threshold = repeat.noProgressRounds;
          const completed = closing.roundsCompleted - (phaseBudget?.startRound ?? 0);
          if (completed >= threshold - 1) {
            const stepIndex = current.currentStepIndex;
            const attempts = runStore.verificationAttempts(runId, stepIndex, threshold - 1);
            attempts.push(closing.attempt);
            if (stalledVerification({attempts, threshold, stepIndex, events:runStore.quality.listEvents(runId)})) {
              const progressDetail = 'No verification progress across ' + threshold +
                ' rounds. No prior failure verified fixed or distinct new failure demonstrated. Compare attempts ' +
                attempts.join(', ') + '.';
              persistTransition(runId, {type:'stop', reason:'no_progress', progressDetail, repairKey:progressDetail, at:now()});
              return {terminal:true};
            }
          }
        }
        let repairKey;
        let escalate = false;
        let staysWithVerifier = false;
        if (keyed) {
          const {findings} = repairRecords(noteStore.lastContent(runId, current.currentStepIndex), closing.attempt);
          repairKey = createHash('sha256').update(JSON.stringify([await readSources(),findings])).digest('hex');
          const previous = runStore.lastAuditDetail(runId,current.currentStepIndex,'loop_back');
          staysWithVerifier = !blocked && adaptiveDelivery(current) && !!closer.testCapability
            && onlyForVerifier(noteStore.lastContent(runId, current.currentStepIndex), closing.attempt);
          const maintenance = staysWithVerifier || (!blocked && current.purpose === 'work'
            && onlyMaintenance(noteStore.lastContent(runId, current.currentStepIndex), closing.attempt));
          escalate = !finalChecks && maintenance && previous?.split('\n')[1] === 'maintenance ' + (closing.attempt - 1);
          if (!passed && !ledgerBounds && !progressDetail && !finalChecks && !escalate && previous?.split('\n')[0] === repairKey) {
            persistTransition(runId, {type:'stop', reason:'no_progress', at:now()});
            return {terminal:true};
          }
          repairKey = [repairKey, ...(maintenance && !escalate ? ['maintenance ' + closing.attempt] : []), ...findings].join('\n').slice(0,2000);
        }
        // Work is left and another round is allowed: the loop starts again at its first step.
        const handle = getHandle(runId);
        if (phaseBudget || finalChecks || passed || ledgerBounds) {
          // The phase budget, a passed planned check, final verification, or the adaptive recovery ledger bounds
          // rounds without a new tick; the tick guard stands down.
          handle.lastTasksDone = null;
          handle.untrackedLoopStarted = false;
          handle.roundsWithoutProgress = 0;
        } else {
          const { progress, readFailed } = phasedRead ?? await readLoopProgress(runId, current, false, stated?.progress);
          if (progress === null) {
            if (handle.lastTasksDone !== null || readFailed || current.definition.notesDir === null) {
              handle.lastTasksDone = null;
              handle.roundsWithoutProgress = 0;
            } else if (handle.untrackedLoopStarted) {
              handle.roundsWithoutProgress += 1;
            } else {
              handle.untrackedLoopStarted = true;
            }
          } else {
            handle.untrackedLoopStarted = false;
            if (handle.lastTasksDone !== null) {
              handle.roundsWithoutProgress = progress.tasksDone > handle.lastTasksDone ? 0 : handle.roundsWithoutProgress + 1;
            }
            handle.lastTasksDone = progress.tasksDone;
          }
        }
        const target = blocked?.route === 'review' ? blocked.reviewIndex
          : blocked?.route === 'test' ? blocked.testIndex
          : staysWithVerifier ? current.currentStepIndex : repeat.toStepIndex;
        persistTransition(runId, { type: 'loop_back', toStepIndex: target, retryTest: target === current.currentStepIndex,
          repairKey: blocked ? blocked.reasons.join(' ').slice(0,2000) : repairKey, ...(phaseBudget ? { phaseBudget } : {}), ...(passed && { checkPassed: true }), at: now() },
          // Where the same work is verified again, without Develop between, the check is not over.
          target <= repeat.toStepIndex && !blocked?.verificationRetry ? await endOfCheck(current, result, stated?.progress) : undefined);
        recordFinishedPhase();
        if (progressDetail || escalate || handle.roundsWithoutProgress >= (repeat.noProgressRounds ?? NO_PROGRESS_ROUNDS)) {
          persistTransition(runId, { type: 'stop', reason: progressDetail ? 'active_time_budget' : 'no_progress', ...(progressDetail
            ? {progressDetail, repairKey:progressDetail} : escalate ? {repairKey: MAINTENANCE_STOP} : {}), at: now() });
          handle.lastTasksDone = null;
          handle.untrackedLoopStarted = false;
          handle.roundsWithoutProgress = 0;
        }
      } else {
        persistTransition(runId, { type: 'limit_reached', repairKey: await repairKeyForCap(), at: now() });
      }
      return { terminal: true };
    }

    if (snapshot.status === 'stopped') {
      if (getHandle(runId).stopRequested || getHandle(runId).agentRestart || getHandle(runId).agentSwitch) {
        return { terminal: true };
      }
      if (tmuxServerLost(runId) && ['pending', 'running', 'needs_input'].includes(current.status)) {
        stopForLostServer(runId);
      } else if (['pending', 'running', 'needs_input', 'limit_paused', 'interrupted'].includes(current.status)) {
        persistTransition(runId, { type: 'stop', reason: 'terminal', at: now() });
      }
      return { terminal: true };
    }

    if (snapshot.status === 'needs_input') {
      if (current.status === 'running') {
        const inputRequest = await readInputRequest(runId, current);
        // Stop, or the terminal closing, may have ended the run while the screen was read.
        if (runStore.get(runId)?.status !== 'running') return { terminal: false };
        const decision = await decideForOwner(runId, current, inputRequest, snapshot);
        if (decision === 'stopped') {
          stopActiveWorkflow(getHandle(runId));
          return { terminal: true };
        }
        if (decision) return { terminal: false };
        if (getHandle(runId).stopRequested || runStore.get(runId)?.status !== 'running') return { terminal: false };
        persistTransition(runId, { type: 'needs_input', inputRequest, at: now() });
      }
      persistWorkflowState(runId, getHandle(runId).workflow);
      return { terminal: false };
    }

    if (snapshot.status === 'running' || snapshot.status === 'resetting') {
      if (snapshot.status === 'resetting' && snapshot.iteration >= 1 && current.definition.steps[current.currentStepIndex]?.kind === 'node') await recordNote(current, current.currentStepIndex, snapshot.iteration);
      if (current.status === 'needs_input') {
        persistTransition(runId, { type: 'input_received', at: now() });
      }
      // Read again: the transition above changed the step's status.
      const latest = runStore.get(runId);
      const step = latest.steps[latest.currentStepIndex];
      if (typeof snapshot.iteration === 'number' && step && snapshot.iteration !== step.iteration) {
        const steps = latest.steps.map((s, i) => (
          i === latest.currentStepIndex ? { ...s, iteration: snapshot.iteration } : s
        ));
        updateRun(runId, { steps });
      }
      persistWorkflowState(runId, getHandle(runId).workflow);
      return { terminal: false };
    }

    return { terminal: false };
  }

  async function completeCleanCommit(run, inspected, handle) {
    const index = run.currentStepIndex;
    if (run.steps[index - 1].status !== 'complete') throw new Error('Commit requires a completed verification step');
    const outcome = verificationOutcome(run, index - 1);
    const replies = answerStore.list(run.id).filter(reply => reply.stepIndex === index - 1 && !outcome.includes(reply.answer));
    const ownerNotes = replies.length ? ['', '## Owner responses during verification', '',
      ...replies.flatMap(reply => [reply.questions ?? 'Verification question', '', reply.answer, ''])] : [];
    const content = [outcome.trimEnd(), ...ownerNotes, '', '## Verified clean worktrees', '',
      ...inspected.map(tree => `- ${tree.repository} — ${tree.branch} — ${tree.head}`), ''].join('\n');
    await writeCommitNote(run, content);
    if (handle.stopped) return;
    const summary = outcome.trimStart().split(/\r?\n/, 1)[0].replace(/^#+/, '').trim().slice(0, 200);
    noteStore.add({ runId: run.id, stepIndex: index, stepName: 'Commit', attempt: run.steps[index].attempt, pass: 1, status: 'written', summary, content });
    onNoteWritten({ runId: run.id, taskId: run.taskId, input: run.input, stepIndex: index, content });
    if (!run.definition.steps[index].approval) await requireExit(run,'completion');
    persistTransition(run.id, { type: 'step_running' });
    persistTransition(run.id, { type: run.definition.steps[index].approval ? 'approval_requested' : 'step_complete', at: now() });
    if (runStore.get(run.id).status === 'complete') await finishComplete(run.id);
  }

  async function runStep(runId) {
    const handle = getHandle(runId);
    let attachment = null;

    try {
      let run = runStore.get(runId);
      if (!run) throw new Error(`pipeline run ${runId}: not found`);
      if (handle.stopped) return;
      if (!['pending', 'running'].includes(run.status)) {
        return;
      }

      if (run.worktreeState === 'not_created') {
        const { baseCommit } = await createWorktree(run);
        // Always record a successful create so Resume/Cleanup can see the path,
        // even if Stop won the race while create was in flight.
        run = updateRun(runId, {
          baseCommit,
          worktreeState: 'present',
          worktreeDetail: null,
        });
      }

      if (handle.stopped) return;
      run = runStore.get(runId);
      if (!run || !['pending', 'running'].includes(run.status)) return;

      // Read now, not when the run began: a repository may have been added to the task, or closed in it, since.
      const stepIndex = run.currentStepIndex;
      let step = run.steps[stepIndex];

      // First step of a new run, or the next pending step after advance.
      if (needsVerifySlot(run)) {
        const waiting = () => !handle.stopped && !handle.stopRequested && ['pending','running'].includes(runStore.get(runId)?.status);
        if (!await reserveVerifySlot(run, waiting) || !waiting()) return;
      }
      if (run.status === 'pending' || step.status === 'pending') {
        persistTransition(runId, { type: 'start', at: now() });
        run = runStore.get(runId);
        step = run.steps[stepIndex];
      }

      const defStep = run.definition.steps[stepIndex];
      assertIndependentVerifier(run,stepIndex,step.sessionId);
      if (defStep.commitCapability) await requireExit(run,'commit');
      if (step.quotaBlocked) {
        failRun(runId, quotaError(defStep, step.quotaBlocked));
        return;
      }
      const places = run.purpose === 'eval' ? undefined : await listRunPlaces(run, { includeGit: defStep.inspectCleanCommit === true || verificationPrompts.has(defStep.prompt) });
      if (runStore.get(runId)?.status !== 'running') return;
      const inspected = [];
      const remoteHost = run.host && run.host !== 'local' ? { host: run.host } : {};
      if (defStep.inspectCleanCommit) {
        if (!places?.worktrees?.length || !places.worktrees.some(entry => entry.path === run.worktreePath && entry.branch === run.worktreeBranch)) {
          throw new Error(`Commit inspection: missing recorded worktree or branch for ${run.worktreePath}`);
        }
        for (const tree of places.worktrees) {
          if (handle.stopped) return;
          inspected.push(await (remoteHost.host ? inspectCommitWorktree(tree, remoteHost.host) : inspectCommitWorktree(tree)));
        }
      }
      if (handle.stopped) return;
      // Every attempt, including resume, checks the recorded copies before notes rewrite or agent launch.
      try {
        await verifyAttachments({
          worktreePath: run.worktreePath,
          attachments: run.attachments,
          notesDir: run.definition.notesDir,
          ...remoteHost,
        });
      } catch (error) {
        failRun(runId, String(error?.message || error).slice(0, 2000));
        return;
      }
      if (handle.stopped) return;
      if (run.definition.notesDir !== null) {
        await prepareNotes({
          worktreePath: run.worktreePath,
          definition: run.definition,
          input: run.input,
          attachments: run.attachments,
          ...(places === undefined ? {} : { places }),
          ...remoteHost,
        });
        await refreshBrief(runId);
      }
      if (handle.stopped) return;
      const feedback = reviewStore.listSentBack(run.id, stepIndex);
      const feedbackFile = feedback.length && run.definition.notesDir !== null ? await writeFeedback({ worktreePath: run.worktreePath, definition: run.definition, stepIndex, reviews: feedback, ...remoteHost }) : undefined;
      const agent = defStep.agent;
      if (handle.stopped) return;

      if (defStep.inspectCleanCommit && feedback.length === 0 && inspected.every(tree => !tree.dirty)) {
        await completeCleanCommit(run, inspected, handle);
        return;
      }

      // A step works in the terminal of its agent: the one it used before (an earlier round of
      // a loop, or the attempt being resumed), else one where the same agent already runs in
      // this worktree. Its agent is cleared there before the prompt is sent. Only a step whose
      // agent has no usable terminal in the worktree gets a new one, with the agent launched in it.
      const archiveStepSession = (deadSessionId) => {
        if (step.sessionId !== deadSessionId) return;
        run = updateRun(runId, { steps: runStore.get(runId).steps.map((s, i) => (
          i === stepIndex ? { ...s, sessionId: null, priorSessionIds: [...(s.priorSessionIds || []), deadSessionId] } : s
        )) });
        step = run.steps[stepIndex];
      };
      let { sessionId } = step;
      if (sessionId === null) sessionId = await findAgentTerminal(run, stepIndex);
      if (sessionId !== null && !(await terminalStillThere(sessionId))) {
        console.warn(`[pipeline-run] ${runId}: terminal ${sessionId} is no longer available; step ${defStep.name} opens a new terminal in ${run.worktreePath}`);
        archiveStepSession(sessionId);
        sessionId = null;
      }
      // A terminal can leave the worktree: its shell changed folder, or tmux lost the session and a
      // new one of the same name was opened in the project. Its agent would work in the wrong place.
      if (sessionId !== null) {
        let inside = false;
        try {
          inside = await terminalInFolder(sessionId, run.worktreePath, run.host);
        } catch (err) {
          console.warn(`[pipeline-run] ${runId}: terminal ${sessionId} could not be checked in ${run.worktreePath} (${err?.message || err}); step ${defStep.name} opens a new terminal there`);
          inside = false;
        }
        if (typeof inside !== 'boolean') {
          throw new Error(`pipeline run: terminalInFolder must answer true or false for ${sessionId}`);
        }
        if (handle.stopped) return;
        if (!inside) {
          console.warn(`[pipeline-run] ${runId}: terminal ${sessionId} is not in ${run.worktreePath}; step ${defStep.name} opens a new terminal there`);
          archiveStepSession(sessionId);
          sessionId = null;
        }
      }
      let returning = sessionId !== null;
      if (!returning) {
        sessionId = await startSession({
          project: run.project,
          cwd: run.worktreePath,
          host: run.host,
        });
        if (handle.stopped && run.purpose !== 'eval') return;
      }
      assertIndependentVerifier(runStore.get(runId),stepIndex,sessionId);
      if (step.sessionId !== sessionId) {
        const stepsWithSession = runStore.get(runId).steps.map((s, i) => (
          i === stepIndex ? { ...s, sessionId } : s
        ));
        run = updateRun(runId, { steps: stepsWithSession });
      }
      if (handle.stopped) return;

      try {
        attachment = await attachBackground(sessionId, { cwd: run.worktreePath });
      } catch (err) {
        if (!returning) throw err;
        console.warn(`[pipeline-run] returning to ${sessionId} failed for ${runId}: ${err?.message || err}; step ${defStep.name} opens a new terminal in ${run.worktreePath}`);
        archiveStepSession(sessionId);
        sessionId = await startSession({
          project: run.project,
          cwd: run.worktreePath,
          host: run.host,
        });
        if (handle.stopped && run.purpose !== 'eval') return;
        run = updateRun(runId, { steps: runStore.get(runId).steps.map((s, i) => (
          i === stepIndex ? { ...s, sessionId } : s
        )) });
        if (handle.stopped) return;
        step = run.steps[stepIndex];
        returning = false;
        attachment = await attachBackground(sessionId, { cwd: run.worktreePath });
      }
      handle.attachment = attachment;

      if (handle.stopped) return;

      const agentPluginsOff = readAgentPluginsOff();
      const host = run.host ?? 'local';
      // Keep the saved command for attribution and session reuse. Only a real
      // launch needs the host transfer, including an exited agent on Resume.
      let prepared;
      const launchAgent = async () => {
        let command = workflowLaunchCommand(agent, host, agentPluginsOff);
        if (host !== 'local' && run.purpose === 'work' && !run.definition.developmentOptOut
          && developmentNode(defStep) && developmentPolicy?.owns(agent.launchCommand)) {
          if (typeof developmentPolicy.terminalLaunch !== 'function') throw new TypeError('developmentPolicy.terminalLaunch must be a function for remote development');
          const launch = await developmentPolicy.terminalLaunch({ host, launchCommand: agent.launchCommand });
          if (typeof launch?.command !== 'string' || !launch.command.trim() || /[\0\r\n]/.test(launch.command))
            throw new TypeError('Remote launch command must be a single non-empty line');
          for (const method of ['prepare', 'release']) {
            if (typeof launch[method] !== 'function') throw new TypeError('Remote launch ' + method + ' must be a function');
          }
          if (handle.stopped) return;
          await launch.prepare();
          prepared = launch;
          if (handle.stopped) return;
          command = launch.command;
        }
        attachment.write(command);
        await delay(launchEnterDelayMs, setTimeoutFn);
        if (handle.stopped) return;
        attachment.write('\r');
        return command;
      };
      let ready;
      try {
        const command = returning ? null : await launchAgent();
        if (handle.stopped) return;
        ready = await waitUntilReady(runId, sessionId, agent.name, returning ? defStep.name : null, launchAgent, command);
      } finally {
        // A lost launch can be retyped during readiness polling. Keep the
        // transfer alive until that loop ends, also on failure or Stop.
        if (prepared) await prepared.release();
      }
      if (!ready.ok || handle.stopped) return;

      let current = runStore.get(runId);
      step = current.steps[stepIndex];
      if (step.status === 'launching') {
        const turns = await turnAtStart(current, stepIndex);
        const check = await checkAtStep(current, stepIndex);
        if (handle.stopped) return;
        current = persistTransition(runId, { type: 'step_running', ...(check && { check }) }, turns);
      }

      const attempt = current.steps[stepIndex].attempt;
      const plannedCheck = current.steps[stepIndex].check;
      // Snapshot prompts are already composed once at POST /runs (Spec §4.4). The CLI that
      // became ready decides how a leading /skill is written (Codex: $skill).
      const stepPrompt = applySkillPrefix(defStep.prompt, ready.state.profile?.skillPrefix);
      let command = stepPrompt;
      if (isDelivery(current) && current.definition.progressFile && defStep.role?.trim().toLowerCase() === 'ux reviewer')
        command += '\nKeep session notes out of the progress file. Use only your run note for commentary. Source fixes require fresh review and testing.';
      // A review step works at the scope the plan calls for (Spec §5.1). At whole-change scope in a
      // fresh context its brief comes first and earlier conclusions are withheld (Spec §5.2). The
      // agent starts fresh when it was launched for this step or is reset before the prompt.
      let testPass = null;
      if (defStep.testCapability && runStore.quality && current.purpose !== 'eval') {
        testPass = await prepareTest({
          run: current, stepIndex, attempt, store: runStore.quality, timing: runStore.testTiming, readStepNote, plannedCheck, ...verificationInputs(current),
        });
      }
      if (handle.stopped) return;
      let expectedSource;
      if (isDelivery(current) && defStep.testCapability) {
        const pin = runStore.lastAuditDetail(runId,stepIndex,'loop_back');
        const retry = testRetryKind(pin,attempt);
        if (retry) {
          if (!testPass) throw new Error('Verification inputs unavailable before Test retry.');
          const inputs = ['Test',retry,'retry',attempt,testPass.header.split(' ').at(-1),testPass.snapshotDigest].join(' ');
          if (retry === 'correction') expectedSource = pin.split(' ').at(-1);
          if (pin !== (retry === 'correction' ? inputs+' '+expectedSource : inputs))
            throw new Error('Verification inputs changed before Test retry. Inspect changes before resuming.');
        }
      }
      const independentTest = !!testPass?.capture;
      let review = null;
      if (reviewProtocol?.appliesTo(current, stepIndex)) {
        const fresh = !returning || ready.launched || (typeof agent.resetCommand === 'string' && agent.resetCommand.trim() !== '');
        review = await reviewProtocol.prepare({ run: current, stepIndex, attempt, context: fresh ? 'fresh' : 'reused', plannedCheck });
        if (handle.stopped) return;
      }
      const independentReview = review?.independent === true;
      // After one full review of the change, a round tests the repairs and what they affect.
      const testWords = review?.repairs === true && testPass?.repairRound ? testPass.repairRound : testPass;
      if (handle.releaseVerify) command += '\nRun Postgres and Testcontainers suites one at a time, including across repositories. Use Jest --runInBand or Vitest --maxWorkers=1. Wait for each command to exit before starting the next.';
      if (testWords) command += '\n' + testWords.brief;
      const dependencyData = testPass?.dependencyBrief ? '\n' + testPass.dependencyBrief : '';
      command += dependencyData;
      if (review?.reportBrief) command += '\n' + review.reportBrief;
      if (review?.brief && !independentReview) command += '\n' + review.brief;
      let repairDispatch;
      let developerHistory = '';
      const findingsBrief = [];
      handle.regressions = [];
      handle.proofTask = null;
      handle.holdouts = [];
      handle.probesAsked = false;
      handle.acceptedPlan = null;
      if (current.definition.notesDir && (fingerprintSources || developmentNode(defStep))) {
        const closer = current.definition.steps.findIndex((item, index) => isVerifierStep(current.definition, item, index)
          && item.repeat.mode === 'loop_back' && item.repeat.toStepIndex <= stepIndex && stepIndex <= index);
        const loopTarget = closer < 0 ? -1 : current.definition.steps[closer].repeat.toStepIndex;
        if (fingerprintSources && stepIndex === loopTarget) {
          command += '\nProve each acceptance check with a targeted red then green test before ticking it. Leave the full suite to Test.';
        }
        // An independent review gets no earlier conclusions; its own REPAIR format below still applies.
        if (!independentReview && !independentTest && closer >= 0 && (current.steps[closer].roundsCompleted > 0 || (current.steps[closer].extraRounds ?? 0) > 0)) {
          const evidence = runStore.lastAuditDetailOf(runId, closer, ['loop_back', 'limit_reached']);
          const latest = noteStore.latestByStep(runId).get(closer);
          const dispatch = stepIndex === loopTarget && developmentNode(defStep) && current.purpose === 'work';
          const pinned = noteStore.verificationObligations(runId).filter(row=>row.stepIndex === closer && row.attempt === current.steps[closer].attempt);
          if (dispatch && pinned.length && latest?.attempt !== current.steps[closer].attempt)
            throw new Error('Missing verifier note for the recorded checks');
          if (latest && (pinned.length || (evidence && /^[a-f0-9]{64}(?:\n|$)/.test(evidence)))) {
            const {content,checks} = previousProof(current,closer,latest.attempt,dispatch);
            const issueIds = dispatch ? repairIssueIds(runId,checks) : null;
            let recovery = '';
            if (dispatch && adaptiveDelivery(current)) {
              const objectives = runStore.quality.objectives;
              const objectiveId = objectives.idOf(runId);
              const objectiveRuns = objectiveId === null ? [] : objectives.runsOf(objectiveId);
              const earlier = objectiveRuns.slice(0,objectiveRuns.indexOf(runId)).flatMap(id => objectives.recovery(id));
              recovery = recoveryLine({run:current,objectiveId,stepIndex:closer,attempt:latest.attempt,content,checks,
                issueIds,prior:earlierRecovery(earlier)});
              command += recovery;
            }
            const findings = checks.flatMap(row=>row.evidence.length ? row.evidence : [row.checkId+' | '+row.reason]);
            if (findings.length > 0) {
              let details = stepIndex === loopTarget ? await repairTransferDispatch(current,latest.attempt,content) : '';
              const instruction = stepIndex === loopTarget ? 'Address these checks with targeted regressions.'
                : stepIndex === closer ? 'Verify these checks.'
                : 'Review only the changes for these checks.';
              const report = dispatch ? groupedDispatch(checks) : findings.join('\n');
              if (dispatch) {
                command += '\n'+issueMarkers(issueIds).join('\n');
                repairDispatch = {closer,attempt:latest.attempt,checks,issueIds,first:!pinned[0]?.dispatchedAt};
                const {families, history} = repeatedFailures(current, closer);
                handle.regressions = families;
                handle.proofTask = proofTask(noteStore,current,stepIndex,attempt,closer,latest.attempt,content,runStore);
                if (families.length) command += '\n' + history + regressionInstructions(families, attempt);
              }
              details += '\nRead the latest Test findings in '+notePath(current.definition,closer)+'. '+instruction+'\n'+report;
              if (stepIndex === loopTarget) details += repairCasesDispatch(repairCases(content,latest.attempt,{complete:false}), notePath(current.definition, closer));
              if (stepIndex === closer) {
                details += '\n' + describeRepairDispatch({ findings, progressPhase: null }).promptFragment;
              }
              if (dispatch) command += details;
              else findingsBrief.push(details);
            } else if (stepIndex === loopTarget) {
              // Several passes get this same text where a check covers several phases, so it names none.
              const progress = pacesDevelopment(current, stepIndex) ? null : await readProgress(current);
              command += '\n' + describeRepairDispatch({ findings, progressPhase: progress?.phase ?? null }).promptFragment;
            }
          } else if (fingerprintSources && stepIndex === loopTarget) {
            command += `\nRead the latest Test note in ${notePath(current.definition, closer)} and address its outstanding checks.`;
          }
        }
        if (fingerprintSources && isVerifierStep(current.definition, defStep, stepIndex) && defStep.repeat.mode === 'loop_back') {
          command += repairTransferInstruction(current, attempt);
          command += `\nFor each current REPAIR add IMPACT ${attempt} <check-id> <product|test|evidence> on its own line. Use product for any behaviour defect or uncertainty. Use test or evidence only for maintenance with no product defect.`;
          command += repairInstruction(attempt) + ` Keep each REPAIR line on one line: path at most ${MAX_REPAIR_PATH} characters, reason at most ${MAX_REPAIR_REASON}. Write REPAIR lines only for checks of the work this round built; tasks of later phases are not findings. When this round's work passes and later phases remain, signal CONTINUE with no REPAIR lines. For checks blocked on owner evidence use NEEDS_INPUT. Record each command and its result. Run targeted checks during repair; run the final suite once per changed repository when all checks hold.`;
          command += `\nUse a stable, unique check ID and one repository-relative file path for each REPAIR. When the handoff identifies the original piece, add REPAIR_ORIGIN ${attempt} <check-id> <run-uuid>/<piece-id> on its own line per original piece. Use the original board run UUID from the handoff. Omit uncertain links. Never name the fixer as the author of the original work.`;
          command += repairCasesInstruction(attempt);
          command += '\n' + premiseInstructions;
          if (current.purpose === 'work' && developmentNode(current.definition.steps[defStep.repeat.toStepIndex])) {
            command += '\n' + probeInstruction(attempt);
          }
          command += '\nIf several checks fail because of one defect, keep every REPAIR and its proof. Add REPAIR_ALIAS '+attempt+' <check-id> <canonical-check-id> per additional check for that same rule in this attempt. Use identical rule wording in CASES. Leave independent failures separate.';
        }
      }
      if (current.definition.notesDir && current.purpose === 'work') {
        if (developmentNode(defStep) && current.definition.steps.some((candidate, index) =>
          index > stepIndex && isVerifierStep(current.definition, candidate, index))) {
          developerHistory = repairHistory(noteStore,current.id);
          command += developerHistory;
          command += `\nFor each acceptance check implemented this attempt write DELIVERED ${attempt} <check-id> on its own line in your handoff. Use its stable workflow ID. Do not claim other checks or earlier work.`;
        }
        if (fingerprintSources && isVerifierStep(current.definition, defStep, stepIndex)) {
          command += `\nFor every current REPAIR include REPAIR_CAUSE ${attempt} <check-id> <${REPAIR_CLASSES.join('|')}> | <evidence or reason> in your note. Give a concrete observation (one line, up to 1000 characters). If the cause or original owner is uncertain, use unresolved and explain why. Never guess an owner or delay a repair because its origin is unknown.`;
        }
        if (isVerifier(current, defStep)) {
          command += '\n' + TEST_TIMING_GUIDANCE;
          command += '\nRun affected probes first. If any fail or planned work remains, defer broad regression until final acceptance. Keep mandatory checks.';
        }
        if (!independentReview && !independentTest && (isVerifier(current, defStep) ||
          current.definition.steps.some(item => item.repeat.mode === 'loop_back' && item.repeat.toStepIndex === stepIndex))) {
          const guidance = runStore.testTiming.workflowGuidance(current);
          if (guidance) command += '\n' + guidance;
        }
      }
      if (requiresClosingEvidence(current)) {
        if (typeof fingerprintSources !== 'function') throw new Error('Closing Test requires a source fingerprint reader');
        const fingerprint = await closingSourceFingerprint(current);
        if (expectedSource !== undefined && expectedSource !== fingerprint)
          throw new Error('Source changed before Test retry. Inspect changes before resuming.');
        command += `\nClosing Test source fingerprint: ${fingerprint}`;
        const repositories = (await listRunPlaces(current))?.worktrees?.map(tree => tree.repository) ?? [];
        if (repositories.length === 0) throw new Error('Closing Test requires the run\'s repositories');
        if (testPass?.intermediate) command += '\nPlanned work remains. Report CONTINUE after this phase. Closing evidence will be requested at final acceptance.';
        else command += `\nFor a successful close, write these lines in your note ${notePath(current.definition, stepIndex)}, each on a line of its own: VERDICT ${attempt} PASS, and one line per changed repository: SUITE <repository> | <full-suite command> | exit <code>, with <repository> one of: ${repositories.join(', ')}. CodeDeck reads each worktree's revision itself. Lines in the terminal are not read. For Gradle, use the verification command below so its results are captured. If a check fails or sources change, report CONTINUE with the current findings. Use NEEDS_INPUT for checks blocked on owner evidence.`;
      }
      if (current.definition.notesDir && readGradleReceipts && isVerificationStep(current.definition, defStep)) {
        const verifier = shellQuote(current.worktreePath + '/' + current.definition.notesDir + '/gradle-proof.mjs');
        command += `\nFor Gradle verification run node ${verifier} ${stepIndex} ${attempt} <task names> from the build root. Preserve native task history. CodeDeck collects the build exit code and Gradle's task reuse decisions.`;
      }
      const completedPass = step.iteration;
      // One pass builds one phase, so a todo with more open phases than the saved limit covers
      // would pause the step with work it was always going to need: the limit follows the todo.
      let stallCheck = null;
      if (defStep.kind === 'node' && defStep.repeat?.mode === 'until_complete') {
        const progress = await readProgress(current);
        if (handle.stopped) return;
        if (progress?.phases) stallCheck = passStallCheck(runId, stepIndex, attempt, defStep.name, progress.tasksDone);
        const openPhases = (progress?.phases ?? []).filter(phase => phase.tasksDone < phase.tasksTotal).length;
        const max = passLimitFor({ max: defStep.repeat.max, granted: step.extraRounds ?? 0, passesRun: completedPass, openPhases });
        if (max > defStep.repeat.max) {
          const detail = `${openPhases} phases of the todo are open: ${max} passes allowed instead of ${defStep.repeat.max}`;
          current = persistTransition(runId, { type: 'pass_limit', max, reason: detail, at: now() });
        }
      }
      await rememberNoteBeforePrompt(runId, current, stepIndex, attempt, completedPass + 1);
      // With notes, the new terminal reads the brief and review files. Without notes,
      // carry the most recent relevant owner messages directly in the dispatched prompt.
      const ownerContext = [];
      if (current.definition.notesDir === null) {
        const answered = completedPass > 0 || step.quotaRestartPending
          ? answerStore.list(runId, { stepIndex }).findLast(item => item.pass === completedPass
            || (step.quotaRestartPending && item.pass === completedPass + 1))
          : undefined;
        if (answered) {
          const pass = answered.pass === completedPass ? 'preceding' : 'interrupted';
          ownerContext.push(`The owner's answer on the ${pass} pass:\n${answered.answer}`);
        }
        if (feedback.length > 0) ownerContext.push(`The owner's latest review feedback:\n${feedback.at(-1).comment}`);
      }
      const maxIterations = maxIterationsFor(current, stepIndex);
      const requestId = `run-${runId}-${stepIndex}-${attempt}`;
      let guidance = buildStepGuidance(current.definition, stepIndex, {
        worktreePath: current.worktreePath,
        attachments: current.attachments,
        attempt,
        purpose: current.purpose,
        ...(independentReview || independentTest ? { independentReview: true } : {}),
        ...(plannedCheck ? { plannedCheck } : {}),
        ...(feedbackFile ? { feedbackPath: feedbackFile } : {}),
        ...(places === undefined ? {} : { places }),
      });
      // Use the launcher that did the work, even if a replacement is queued for a later round.
      if (current.purpose === 'work' && developmentPolicy && isVerifier(current, defStep)
        && current.definition.steps.slice(0, stepIndex).some(step => step.kind === 'node' && developmentPolicy.owns(step.agent.launchCommand))) {
        guidance += ' Test repairs with targeted probes. At final acceptance, independently run the full test suite, required checks and builds for each changed repository. Record commands and results. Developer test reports alone cannot establish acceptance.';
      }

      let settled = false;
      const settleWorkflow = () => {
        if (settled) return;
        settled = true;
        handle.settleWorkflow = null;
        resolveWorkflow();
      };
      let resolveWorkflow;
      const workflowFinished = new Promise(resolve => {
        resolveWorkflow = resolve;
      });
      handle.settleWorkflow = settleWorkflow;

      // Never transition inside notify — defer onto the transitions chain.
      const onNotify = (snapshot) => {
        enqueueTransition(runId, async () => {
          if (settled) return;
          try {
            const { terminal } = await applyWorkflowSnapshot(runId, snapshot, command);
            if (terminal) settleWorkflow();
          } catch (err) {
            const message = String(err?.message || err || 'Run failed').slice(0, 2000);
            try {
              failRun(runId, message);
            } catch (failErr) {
              console.error(`[pipeline-run] failRun after transition error failed for ${runId}:`, failErr);
            }
            stopActiveWorkflow(handle);
            settleWorkflow();
          }
        });
      };

      // Real attachBackgroundSession already owns the session's loop engine and
      // feeds PTY output into it. Prefer that engine so signals are observed.
      // Unit tests inject a bare attachment without workflow and use createWorkflow.
      let workflow = attachment.workflow;
      if (workflow) {
        if (typeof attachment.observe !== 'function') {
          throw new Error('pipeline run: attachment.workflow requires observe()');
        }
        attachment.observe(onNotify);
      } else {
        workflow = createWorkflow({
          write: (data) => attachment.write(data),
          notify: onNotify,
        });
      }
      handle.workflow = workflow;

      attachAudit(runId, workflow);
      applyWorkflowTimeouts(workflow);
      const deliveryScope = verificationDeliveries && current.purpose === 'work' && current.definition.notesDir
        && isVerifierStep(current.definition,defStep,stepIndex);
      if (deliveryScope && noteStore.verificationDeliveries(runId,stepIndex,attempt) === null) {
        const rows = await verificationDeliveries(current);
        if (handle.stopped) return;
        noteStore.pinVerificationDeliveries(runId,stepIndex,attempt,rows);
      }
      if (command.includes(probeInstruction(attempt))) {
        handle.holdouts = nextHoldouts(current,stepIndex,attempt);
        if (handle.holdouts.length) {
          command += '\nBefore COMPLETE, independently test a previously undisclosed neighbor of each repaired rule. This also applies before CONTINUE. Report failures as REPAIR and return CONTINUE. Record each passing probe outside code fences as HOLDOUT '+attempt+' <stable-id> | <independent case> | pass. Use at most '+MAX_HOLDOUT_CASE+' characters for the independent case.';
          findingsBrief.push('Rules: '+[...new Set(handle.holdouts.map(p=>p.ruleId))].join(', '));
        }
      }
      const handoff = deliveryScope || needsFreshNote(current) || needsHandoffNote(current) || gatesDiagnosis(current) || review !== null || testPass !== null
        ? await bindHandoff(current,stepIndex,attempt,testPass,workflow) : null;
      if (handle.stopped) return;
      if (handle.proofTask) {
        const {marker,instructions} = await proofBrief(handle.proofTask,current,resolveHostTools);
        // The repair file pins both the plan and every executable case with the same digest.
        command += marker + '\n' + instructions;
      }
      if (handoff?.guidance) command += '\n' + handoff.guidance;
      if (deliveryScope && !independentReview && !independentTest) command += await handoff.references();
      const header = ready.state.profile?.workflowHeader
        ? ready.state.profile.workflowHeader(runId, stepIndex, attempt, agentPluginsOff) : '';
      const budget = WORKFLOW_COMMAND_MAX - header.length;
      // Phases too many to name are listed once, in the brief, which is pinned to a file when it is long.
      const briefs = [independentReview && review.brief, independentTest && testWords.firstBrief].filter(Boolean);
      const pinDeveloper = Boolean(repairDispatch || developerHistory);
      const covered = plannedCheck ? coveredList(plannedCheck.covered, guidance, command, ...briefs) : null;
      const pinFindings = !pinDeveloper && !briefs.length && findingsBrief.length && handoff?.pinRepairBrief;
      // The independent and repair channels share one attempt file. Pin their contents together.
      if (briefs.length) briefs.push(...findingsBrief);
      else if (pinFindings) {
        if (covered) findingsBrief.push(covered);
        command += '\n' + await handoff.pinRepairBrief(findingsBrief.join('\n'));
        if (handle.stopped) return;
      } else if (findingsBrief.length) command += '\n' + findingsBrief.join('\n');
      // Added first, so that it is measured with the rest: after this only an independent brief goes before the command.
      if (testPass?.uncomparedMarker) command += '\n' + testPass.uncomparedMarker;
      if (covered && briefs.length > 0) briefs.push(covered);
      else if (covered && !pinFindings) {
        if (pinDeveloper || command.length + 1 + covered.length <= budget || !handoff?.pinCoverage) {
          command += '\n' + covered;
        } else {
          const reference = await handoff.pinCoverage(covered);
          if (handle.stopped) return;
          if (command.length + 1 + reference.length <= budget) {
            command += '\n' + reference;
          } else {
            const rest = command.slice(stepPrompt.length).replace(/^\n+/, '');
            const combined = await handoff.pinCoverage(`${stepPrompt}\n\n${covered}`, { includesPrompt: true });
            if (handle.stopped) return;
            command = rest ? `${rest}\n${combined}` : combined;
          }
        }
      }
      const independent = briefs.join('\n\n');
      if (independent) {
        let prefix = independent;
        if (handoff?.pinBrief && (findingsBrief.length || review?.repairs || independent.length + 2 + command.length > budget)) {
          let pinned = independent;
          prefix = await handoff.pinBrief(pinned);
          if (handle.stopped) return;
          const marker = independentTest ? '\n' + testPass.marker : '';
          // Many critical dependencies can fill the command by themselves. They then move, whole,
          // into the pinned file, which the agent reads in full before anything else.
          if (dependencyData && prefix.length + marker.length + 2 + command.length > budget) {
            const at = command.indexOf(dependencyData);
            if (at < 0) throw new Error('pipeline run: dependency data is missing from the composed command');
            command = command.slice(0, at) + command.slice(at + dependencyData.length);
            pinned += '\n' + dependencyData;
            prefix = await handoff.pinBrief(pinned);
            if (handle.stopped) return;
          }
          // When the step's own prompt still leaves no room for the verified reference and markers,
          // move only the leading step prompt into the pinned brief so every controller marker stays in command.
          if (stepPrompt && prefix.length + marker.length + 2 + command.length > budget) {
            const rest = command.slice(stepPrompt.length).replace(/^\n+/, '');
            pinned += '\n\n' + stepPrompt;
            prefix = await handoff.pinBrief(pinned);
            if (handle.stopped) return;
            command = rest;
          }
          // The controller still requires the exact candidate marker on reattach.
          prefix += marker;
        }
        command = command ? prefix + '\n\n' + command : prefix;
      }
      handle.casesAsked = command.includes(repairCasesInstruction(attempt));
      handle.probesAsked = handle.casesAsked && command.includes(probeInstruction(attempt));
      if (developmentNode(defStep)) {
        const declared = command.split(/\r?\n/).filter(line=>/^REPAIR_ISSUE(?:\s|$)/.test(line));
        if (!isDeepStrictEqual(declared,repairDispatch ? issueMarkers(repairDispatch.issueIds) : []))
          throw new Error('Developer issue markers differ from the recorded checks');
      }
      // Validate the full payload above, then send only the attempt header and pinned reference.
      // The linked agent reads the same bytes before parsing the issue, recovery and proof records.
      if (pinDeveloper && handoff?.pinRepairBrief) {
        command = await handoff.pinRepairBrief(command);
        if (handle.stopped) return;
      }
      command = header + command;
      if (repairDispatch && command.length > WORKFLOW_COMMAND_MAX)
        throw new Error('Repair dispatch exceeds the terminal limit without a usable handoff brief.');
      if (repairDispatch) {
        const {closer,attempt:fromAttempt,checks,first} = repairDispatch;
        const candidate = checks[0].candidateDigest;
        // A previously dispatched developer may already have edited the checkout.
        if (first && candidate !== null) {
          const manifest = await verificationInputs(current).buildManifest(current);
          if (handle.stopped) return;
          if (!manifest.complete || manifest.manifestDigest !== candidate)
            throw new Error('Verified candidate changed before the first repair dispatch. Reverify the changed work.');
        }
        if (!isDeepStrictEqual(previousProof(current,closer,fromAttempt,true).checks,checks))
          throw new Error('Repair dispatch differs from the recorded checks');
        noteStore.markVerificationDispatched(runId,closer,fromAttempt,checks.map(row=>row.checkId));
      }
      const beforePass = passGate(run, stepIndex, attempt, stallCheck);
      workflow.start({
        requestId,
        command,
        resetCommand: agent.resetCommand,
        maxIterations,
        ...(completedPass > 0 && { startAfterPass: completedPass }),
        ...(ownerContext.length > 0 && { ownerContext: ownerContext.join('\n\n') }),
        // The agent of a returning step still holds its earlier context, unless it had exited
        // and was started again.
        resetFirst: returning && !ready.launched && !ready.quotaWait,
        ...(guidance === undefined ? {} : { guidance }),
      }, {
        ...(Object.hasOwn(ready.state, 'lines') && { initialScreen: ready.state.lines }),
        beforeDispatch: pass => switchAgentBeforeDispatch(runId, stepIndex, attempt, pass),
        ...(handoff && { confirmSignal: handoff.submit }),
        ...(beforePass && { beforePass }),
      });
      persistWorkflowState(runId, workflow);

      if (agent.assignment) runStore.recordAttempt(current);

      const restartedAttempt = handle.restartedAttempt === `${stepIndex}:${attempt}`;
      watchForDialog(runId, sessionId, workflow, () => settled, {
        agentName: agent.name, stepName: defStep.name, settle: settleWorkflow, cwd: current.worktreePath,
        restartedAttempt, stepIndex, attempt, initialState: ready.state,
      }).catch((err) => {
        try {
          failRun(runId, String(err?.message || err || 'Run failed').slice(0, 2000));
        } catch (failErr) {
          console.error(`[pipeline-run] failRun after dialog watch error failed for ${runId}:`, failErr);
        }
        stopActiveWorkflow(handle, workflow);
        settleWorkflow();
      });

      await workflowFinished;
      await handle.transitions;
    } catch (err) {
      const message = String(err?.message || err || 'Run failed').slice(0, 2000);
      // Typing into a terminal that has just died with its server fails before anything else notices.
      if (tmuxServerLost(runId)) stopForLostServer(runId);
      else failRun(runId, message);
    } finally {
      releaseVerifySlot(handle);
      try {
        attachment?.release?.();
      } catch (err) {
        // Release failures must not mask the run outcome, but must not be silent.
        console.error(`[pipeline-run] release failed for ${runId}:`, err);
      }
      handle.workflow?.setAudit?.(null);
      handle.attachment = null;
      handle.workflow = null;
      handle.preview = null;
      handle.publishCorrection = null;
      handle.dialogPause = false;
    }

    const restart = handle.agentRestart;
    const switched = handle.agentSwitch;
    handle.agentRestart = null;
    handle.agentSwitch = false;
    if (handle.stopped) return;
    if (switched) return runStep(runId);

    if (restart) {
      const stepIndex = runStore.get(runId)?.currentStepIndex;
      const { name: stepName, agent: { name: agentName } } = runStore.get(runId).definition.steps[stepIndex];
      try {
        await restartAgentTerminal(restart.sessionId, restart.cwd);
      } catch (err) {
        failRun(runId, `The agent ${agentName} did not take the prompt of step ${stepName}, and its terminal could not be started again: ${String(err?.message || err)}`.slice(0, 2000));
        return;
      }
      if (handle.stopped || runStore.get(runId)?.status !== 'running') return;
      const relaunched = persistTransition(runId, { type: 'agent_restarted' });
      handle.restartedAttempt = `${stepIndex}:${relaunched.steps[stepIndex].attempt}`;
      await runStep(runId);
      return;
    }

    await advanceAfterStep(runId);
  }

  async function advanceAfterStep(runId) {
    const after = runStore.get(runId);
    if (!after) return;

    if (after.status === 'running') {
      const nextStep = after.steps[after.currentStepIndex];
      if (nextStep?.status === 'pending') {
        await runStep(runId);
        return;
      }
    }

    if (after.status === 'complete') {
      await finishComplete(runId);
    }
  }

  /**
   * Continues observing a pass that was reattached after a backend restart, then handles
   * restart/next-step/completion identically to `runStep`.
   */
  async function observeReattachedStep(runId, {
    sessionId,
    attachment,
    workflow,
    workflowFinished,
    settleWorkflow,
    isSettled,
    agentName,
    stepName,
    cwd,
    stepIndex,
    attempt,
    initialState,
  }) {
    const handle = getHandle(runId);
    try {
      watchForDialog(runId, sessionId, workflow, isSettled, {
        agentName,
        stepName,
        settle: settleWorkflow,
        cwd,
        restartedAttempt: false,
        stepIndex,
        attempt,
        initialState,
      }).catch((err) => {
        try {
          failRun(runId, String(err?.message || err || 'Run failed').slice(0, 2000));
        } catch (failErr) {
          console.error(`[pipeline-run] failRun after dialog watch error failed for ${runId}:`, failErr);
        }
        stopActiveWorkflow(handle, workflow);
        settleWorkflow();
      });

      await workflowFinished;
      await handle.transitions;
    } catch (err) {
      const message = String(err?.message || err || 'Run failed').slice(0, 2000);
      failRun(runId, message);
    } finally {
      releaseVerifySlot(handle);
      try {
        attachment?.release?.();
      } catch (err) {
        console.error(`[pipeline-run] release failed for ${runId}:`, err);
      }
      handle.workflow?.setAudit?.(null);
      handle.attachment = null;
      handle.workflow = null;
      handle.preview = null;
      handle.publishCorrection = null;
      handle.dialogPause = false;
    }

    const restart = handle.agentRestart;
    const switched = handle.agentSwitch;
    handle.agentRestart = null;
    handle.agentSwitch = false;
    if (handle.stopped) return;
    if (switched) return runStep(runId);

    if (restart) {
      const stepIndex = runStore.get(runId)?.currentStepIndex;
      const { name: currentStepName, agent: { name: currentAgentName } } = runStore.get(runId).definition.steps[stepIndex];
      try {
        await restartAgentTerminal(restart.sessionId, restart.cwd);
      } catch (err) {
        failRun(runId, `The agent ${currentAgentName} did not take the prompt of step ${currentStepName}, and its terminal could not be started again: ${String(err?.message || err)}`.slice(0, 2000));
        return;
      }
      if (handle.stopped || runStore.get(runId)?.status !== 'running') return;
      const relaunched = persistTransition(runId, { type: 'agent_restarted' });
      handle.restartedAttempt = `${stepIndex}:${relaunched.steps[stepIndex].attempt}`;
      await runStep(runId);
      return;
    }

    await advanceAfterStep(runId);
  }

  function assertActionAllowed(run, action) {
    const actions = computeActions(run);
    if (!actions[action]) {
      const err = new Error(`Action ${action} is not allowed in status ${run.status}`);
      err.code = 'ACTION_REFUSED';
      throw err;
    }
  }

  function loadActionRun(runId, action) {
    const run = runStore.get(runId);
    if (!run) throw new Error(`pipeline run ${runId}: not found`);
    assertActionAllowed(run, action);
    return run;
  }

  // A legacy CONTINUE could be accepted before the control was checked. A later Resume may
  // have stopped at the already-applied patch, before a prompt. No other intervening work is safe.
  function rejectedControl(run, archived, reason) {
    const index = run.currentStepIndex;
    const step = run.steps[index];
    if (archived?.status !== 'written' || archived.pass !== 1 || archived.attempt > step.attempt ||
        !reason?.startsWith('Give a distinct passing test or case for REGRESSION ') || !reason.endsWith(' | control')) return false;
    let page = 0;
    let rows = [];
    function matches(attempt, pass, kind, detail) {
      if (!rows.length) rows = runStore.auditPage(run.id, {page:page++,size:50,direction:'desc',stepIndex:null}).data;
      const row = rows.shift();
      return row?.stepIndex === index && row.attempt === attempt && row.pass === pass && row.kind === kind
        && row.host === run.host && row.worktreePath === run.worktreePath && row.sessionId === step.sessionId
        && row.agentName === run.definition.steps[index].agent.name && (detail === undefined || row.detail === detail);
    }
    for (let n = step.attempt; n > archived.attempt; n--) {
      if (!matches(n,0,'error','Repair transfer requires unchanged original source') ||
          !matches(n,0,'step_running') || !matches(n,0,'resume')) return false;
    }
    return matches(archived.attempt,1,'error',reason) && matches(archived.attempt,1,'signal_accepted','CONTINUE');
  }

  async function recheckControl(run) {
    const {id,currentStepIndex:index,definition} = run;
    const closer = index+1;
    if (!developmentNode(definition.steps[index]) || !isVerifierStep(definition,definition.steps[closer],closer)
        || requiresClosingEvidence(run)) return false;
    const archived = noteStore.lastWritten(id,index);
    if (!archived || archived.id !== noteStore.latestByStep(id).get(index)?.id) return false;
    const {attempt,pass} = archived;
    const families = repeatedFailures(run,closer).families;
    const reason = validateRegression(archived.content,families,attempt);
    if (!rejectedControl(run,archived,reason)) return false;
    const disk = await readStepNote(run,index);
    if (disk.status !== 'present' || disk.content === archived.content) return false;
    const prefix = reason.slice('Give a distinct passing test or case for '.length);
    const before = archived.content.split('\n');
    const after = disk.content.split('\n');
    const changed = before.filter((line,i)=>line !== after[i]);
    if (before.length !== after.length || changed.length !== 1 || !changed[0].startsWith(prefix+' | ') ||
        !after[before.indexOf(changed[0])].startsWith(prefix+' | ')) throw new Error('Only the rejected control may change on Resume');
    const problem = validateRegression(disk.content,families,attempt);
    if (problem) throw new Error(problem);
    const verifierAttempt = run.steps[closer].attempt;
    const {content,checks} = previousProof(run,closer,verifierAttempt,false);
    const task = proofTask(noteStore,run,index,attempt,closer,verifierAttempt,content,runStore);
    const pinned = noteStore.verificationObligations(id).filter(row=>row.stepIndex === closer && row.attempt === verifierAttempt);
    const delivered = deliveredChecks(disk.content,attempt);
    if (!task || !pinned.length || pinned.some(row=>!row.dispatchedAt) ||
        !isDeepStrictEqual([...delivered].sort(),checks.map(row=>row.checkId).sort()))
      throw new Error('Repair handoff differs from the dispatched verification plan');
    // Check all original red/green receipts against the live candidate before archiving the correction.
    const proofs = await checkProof(task,disk.content,run,resolveHostTools);
    const step = run.steps[index];
    const original = {...run,steps:run.steps.map((s,i)=>i===index ? {...s,attempt,iteration:pass} : s)};
    await inspectPlanHandoff(original,pass);
    const {turns} = await endOfDevelopment(id,index);
    const finalNote = await readStepNote(run,index);
    if (finalNote.status !== 'present' || finalNote.content !== disk.content || runStore.get(id)?.updatedAt !== run.updatedAt)
      throw new Error('Repair handoff changed during Resume');
    storeNote(original,index,pass,disk);
    if (noteStore.lastContent(id,index) !== disk.content) throw new Error('Could not record the corrected control');
    pinHandoffOwner(original,pass,delivered);
    noteStore.pinPremiseProofs(id,proofs);
    persistTransition(id,{type:'step_complete',recheckedAttempt:step.attempt,pass:step.iteration,at:now(),
      cause:'Revalidated corrected control and repair evidence from attempt '+attempt+' on Resume'},turns);
    const handle = getHandle(id);
    handle.stopped = false;
    handle.stopRequested = false;
    return true;
  }

  // Older versions changed case tokens on Resume. If the reporter already
  // handed off, replay the original gates without relaunching development.
  async function recheckRepairHandoff(run, token) {
    const {id,currentStepIndex:index,definition} = run;
    const {attempt,iteration:pass} = run.steps[index];
    const closer = index+1;
    const verifierAttempt = run.steps[closer].attempt;
    if (!developmentNode(definition.steps[index]) || !isVerifierStep(definition,definition.steps[closer],closer)
        || requiresClosingEvidence(run) || !runStore.acceptedRepairContinue(id,index,attempt,pass)) return false;
    const {content} = previousProof(run,closer,verifierAttempt,false);
    const task = proofTask(noteStore,run,index,attempt,closer,verifierAttempt,content,runStore);
    if (!task || task.assignment === attempt) return false;
    const pinned = noteStore.verificationObligations(id).filter(row=>row.stepIndex === closer && row.attempt === verifierAttempt);
    if (!pinned.length || pinned.some(row=>!row.dispatchedAt) || !rejectedAttemptCase(task,token))
      throw new Error('Repair handoff differs from the dispatched verification plan');
    const archived = noteStore.latestByStep(id).get(index);
    const disk = await readStepNote(run,index);
    if (archived?.attempt !== attempt || archived.pass !== pass || !['written','unchanged'].includes(archived.status)
        || disk.status !== 'present' || disk.content !== noteStore.lastContent(id,index))
      throw new Error('Repair handoff note differs from the accepted attempt');
    const handle = getHandle(id);
    handle.proofTask = task;
    handle.regressions = repeatedFailures(run,closer).families;
    await captureHandoff(run,pass);
    await inspectPlanHandoff(run,pass);
    const {turns} = await endOfDevelopment(id,index);
    persistTransition(id,{type:'step_complete',recheckedAttempt:attempt,pass,at:now(),
      cause:'Revalidated repair handoff against original assignment '+task.assignment+' on Resume'},turns);
    handle.stopped = false;
    handle.stopRequested = false;
    return true;
  }

  /**
   * Starts the current step of a stopped run again: the owner's Resume (`resume`), or CodeDeck
   * after the tmux server died (`terminal_reopened`), which is recorded as such.
   */
  async function resumeRun(runId, eventType) {
    const initial = runStore.get(runId);
    if (!initial) throw new Error(`pipeline run ${runId}: not found`);
    const reclaimable = initial.worktreeState === 'released' && canReclaimReleasedTaskWorktree(initial) === true;
    assertActionAllowed(reclaimable ? { ...initial, reclaimableTaskWorktree: true } : initial, 'resume');
    return enqueue(runId, async () => {
      let run = runStore.get(runId);
      if (run?.worktreeState === 'released') {
        if (canReclaimReleasedTaskWorktree(run) !== true) {
          const err = new Error('The task no longer owns this worktree, or another run is using it.');
          err.code = 'ACTION_REFUSED';
          throw err;
        }
        if (!await (run.host && run.host !== 'local' ? pathExists(run.worktreePath, run.host) : pathExists(run.worktreePath))) {
          const err = new Error('The task worktree directory is missing');
          err.code = 'WORKTREE_MISSING';
          throw err;
        }
        run = updateRun(runId, { worktreeState: 'external', worktreeDetail: null });
      }
      run = loadActionRun(runId, 'resume');
      if (['present', 'external'].includes(run.worktreeState)) {
        const exists = await (run.host && run.host !== 'local' ? pathExists(run.worktreePath, run.host) : pathExists(run.worktreePath));
        if (!exists) {
          const err = new Error('The worktree directory is missing');
          err.code = 'WORKTREE_MISSING';
          throw err;
        }
      }
      const token = eventType === 'resume' && repairHandoffToken(run);
      if (token) {
        try {
          if (token === 'control' ? await recheckControl(run) : await recheckRepairHandoff(run,token)) {
            enqueue(runId, () => runStep(runId)).catch(err => {
              console.error(`[pipeline-run] verification after rechecked handoff failed for ${runId}:`, err);
            });
            return runStore.get(runId);
          }
        } catch (err) {
          throw Object.assign(err, { code:'ACTION_REFUSED' });
        }
      }
      // Resolve before looking up a terminal. A saved solo session belongs to the previous agent.
      if (developmentPolicy) {
        let developer;
        try {
          developer = await remainingDeveloper(run, developmentPolicy);
        } catch (error) {
          if (error.status === 503) throw Object.assign(new Error(error.message), { code: 'DEVELOPMENT_UNAVAILABLE' });
          if (error.status === 409) throw Object.assign(new Error(error.message), { code: 'ACTION_REFUSED' });
          throw error;
        }
        const patch = developer && applyDevelopmentAssignment(run, developer);
        const refreshed = patch
          ? runStore.update(runId, patch, { expectedUpdatedAt: run.updatedAt, mixed: true, team: null })
          : runStore.get(runId);
        if (!refreshed || (!patch && refreshed.updatedAt !== run.updatedAt)) {
          throw Object.assign(new Error('The run changed during Resume. Review the current assignments and try again.'), { code: 'ACTION_REFUSED' });
        }
      }
      // The step returns to its own terminal, where its agent is cleared with the reset
      // command before the prompt is sent again. It gets a new one only when there is no
      // terminal to return to.
      const latest = loadActionRun(runId, 'resume');
      // An earlier version paused a step for checks only the owner could settle. Such a step closes
      // as it stood: the tester has nothing left to do, so it gets no further pass. Only a pause
      // that followed the tester's accepted COMPLETE qualifies, which recorded a closing
      // decision for this attempt; one that followed CONTINUE never passed the gates a
      // COMPLETE passes, so its tester gets the closing pass.
      const pausedStep = latest.steps[latest.currentStepIndex];
      const lastClosure = pausedStep.ownerChecks && isDelivery(latest)
        ? runStore.quality.listEvents(runId).findLast(event => event.kind === 'closure')?.body : null;
      if (latest.status === 'stopped' && latest.stopReason === 'no_progress' && pausedStep.ownerChecks
          && lastClosure?.stepIndex === latest.currentStepIndex && lastClosure.attempt === pausedStep.attempt
          && lastClosure.stage === exitStage(latest)
          && !latest.definition.steps[latest.currentStepIndex].approval) {
        const settling = getHandle(runId);
        settling.stopped = false;
        settling.stopRequested = false;
        await inspectPlanHandoff(latest, pausedStep.iteration);
        if (!(await checkExit(latest, exitStage(latest)))) {
          persistTransition(runId, { type: 'owner_checks_settled', at: now() }, await endOfCheck(latest, 'passed'));
          const settled = runStore.get(runId);
          if (settled.status === 'complete') return finishComplete(runId);
          enqueue(runId, () => runStep(runId)).catch((err) => {
            console.error(`[pipeline-run] execution after settled owner checks failed for ${runId}:`, err);
          });
          return settled;
        }
      }
      const { sessionId } = latest.steps[latest.currentStepIndex];
      const newTerminal = sessionId === null || !(await terminalStillThere(sessionId));
      const handle = getHandle(runId);
      handle.stopped = false;
      handle.stopRequested = false;
      handle.lastTasksDone = null;
      handle.untrackedLoopStarted = false;
      handle.roundsWithoutProgress = 0;
      const resuming = runStore.get(runId);
      persistTransition(runId, {
        type: eventType, newTerminal: newTerminal || resuming.steps[latest.currentStepIndex].sessionId === null, at: now(),
        ...(eventType === 'resume' ? { cause: resumeCause(resuming) } : {}),
      });
      const updated = runStore.get(runId);
      // Acknowledge Resume immediately; keep execution on the same chain.
      enqueue(runId, () => runStep(runId)).catch((err) => {
        console.error(`[pipeline-run] resume execution failed for ${runId}:`, err);
      });
      return updated;
    });
  }

  return {
    health(runId) {
      const handle = handles.get(runId);
      return {
        stalled: Boolean(handle?.workflow && handle.stalled),
        noProgress: Boolean(handle && handle.roundsWithoutProgress > 0),
      };
    },
    observeEvalRun(runId, observer) {
      if (runStore.get(runId)?.purpose !== 'eval' || typeof observer !== 'function' || evalObservers.has(runId)) {
        throw new Error(`pipeline run ${runId}: expected a new eval observer`);
      }
      evalObservers.set(runId, observer);
      return () => evalObservers.delete(runId);
    },
    /**
     * Kick off (or continue) a run on its serialised promise chain.
     * Resolves when the current execution attempt finishes (complete/error/stop/pause).
     */
    start(runId) {
      const handle = getHandle(runId);
      handle.stopped = false;
      handle.stopRequested = false;
      const run = runStore.get(runId);
      if (run) syncEarlierTerminalMuting(run);
      return enqueue(runId, () => runStep(runId));
    },

    stop(runId) {
      // Must not enqueue behind runStep — that deadlocks while awaiting the workflow.
      const run = runStore.get(runId);
      if (!run) return Promise.reject(new Error(`pipeline run ${runId}: not found`));
      if (run.status === 'stopped') return Promise.resolve(run);
      try {
        assertActionAllowed(run, 'stop');
      } catch (err) {
        return Promise.reject(err);
      }
      const handle = getHandle(runId);
      handle.stopped = true;
      handle.stopRequested = true;
      handle.lastTasksDone = null;
      handle.untrackedLoopStarted = false;
      handle.roundsWithoutProgress = 0;
      const sessionId = run.steps[run.currentStepIndex]?.sessionId;
      if (handle.releaseVerify && handle.workflow && sessionId) {
        const release = handle.releaseVerify;
        handle.releaseVerify = null;
        releaseWhenVerifierStops(runId, sessionId, release).catch(error => {
          console.error(`[pipeline-run] verification slot release failed for ${runId}:`, error);
        });
      }
      try {
        handle.workflow?.stop?.();
      } catch (err) {
        console.error(`[pipeline-run] workflow.stop failed for ${runId}:`, err);
      }
      const updated = persistTransition(runId, { type: 'stop', reason: 'user', at: now() });
      handle.settleWorkflow?.();
      return Promise.resolve(updated);
    },

    /**
     * Grants the pause on screen exactly one more round (or pass) and resumes the run:
     * the run goes back to work, never to complete, with one exception: a closing
     * verification step that signalled COMPLETE and whose exit nothing blocks any more
     * (limitCleared) is completed without a round. A grant names its pause; a
     * missing grant (from a client that predates pause-bound grants) means the current
     * pause. A grant for any other pause is refused so a duplicate click, a restart, or
     * a stale request cannot spend a second extension.
     */
    async continue(runId, grant) {
      // Refuse invalid requests before waiting behind an active execution.
      const waiting = loadActionRun(runId, 'continue');
      checkGrantMatches(waiting, grant);
      checkGrantRoom(waiting);
      return enqueue(runId, async () => {
        const run = loadActionRun(runId, 'continue');
        // The run may have moved while the grant waited: only its own pause can spend it.
        checkGrantMatches(run, grant);
        checkGrantRoom(run);
        // Setup may reach its pass limit without COMPLETE; still enforce isolation.
        if (await failIfSetupDirty(run)) {
          return runStore.get(runId);
        }
        const handle = getHandle(runId);
        handle.stopped = false;
        handle.stopRequested = false;
        handle.lastTasksDone = null;
        handle.untrackedLoopStarted = false;
        handle.roundsWithoutProgress = 0;
        // What blocked the closing step may have been settled while the run was paused (the
        // owner deferred the checks that were left). Then the step is done and no round is spent.
        const resolution = await limitResolution(run);
        const paused = run.steps[run.currentStepIndex];
        const repeat = run.definition.steps[run.currentStepIndex].repeat;
        if (resolution.type === 'continue' && paused.limit === 'phase' && paused.phaseBudget.position === 0 &&
            repeat.noProgressRounds === undefined && readRoundLimits) {
          const limits = resolveRoundLimits(repeat, readRoundLimits());
          if (countedRounds(paused) + 1 >= limits.max + paused.extraRounds) {
            throw Object.assign(new Error('The new overall limit leaves no rounds. Increase it before resuming.'), {code:'ACTION_REFUSED'});
          }
          resolution.roundLimits = limits;
        }
        persistTransition(runId, { ...resolution, grant, at: now() });
        const after = runStore.get(runId);
        if (after.status === 'complete') return finishComplete(runId);
        if (after.status === 'running') {
          // Acknowledge Continue immediately; keep execution on the same chain.
          enqueue(runId, () => runStep(runId)).catch((err) => {
            console.error(`[pipeline-run] continue execution failed for ${runId}:`, err);
          });
        }
        return after;
      });
    },

    async approve(runId) {
      loadActionRun(runId, 'approve');
      return enqueue(runId, async () => {
        const run = loadActionRun(runId, 'approve');
        const index = run.currentStepIndex;
        await inspectPlanHandoff(run, run.steps[index].iteration);
        if (index === run.steps.length - 1) await requireExit(run,'completion');
        const { turns, cause } = await endOfDevelopment(runId, index);
        reviewStore.add({ runId, stepIndex: index, stepName: run.definition.steps[index].name, attempt: run.steps[index].attempt, verdict: 'approved', comment: null });
        persistTransition(runId, { type: 'approve', at: now(), ...(cause && { cause }) }, turns);
        const after = runStore.get(runId);
        if (after.status === 'complete') return finishComplete(runId);
        enqueue(runId, () => runStep(runId)).catch(err => console.error(`[pipeline-run] approval execution failed for ${runId}:`, err));
        return after;
      });
    },

    async sendBack(runId, comment) {
      loadActionRun(runId, 'sendBack');
      return enqueue(runId, async () => {
        const run = loadActionRun(runId, 'sendBack');
        if (typeof comment !== 'string' || !comment.trim() || comment.length > 4000 || /[\x00-\x09\x0b-\x1f\x7f]/.test(comment)) throw new TypeError('send-back comment is invalid');
        const index = run.currentStepIndex;
        const sessionId = run.steps[index].sessionId;
        const newTerminal = sessionId === null || !(await terminalStillThere(sessionId));
        reviewStore.add({ runId, stepIndex: index, stepName: run.definition.steps[index].name, attempt: run.steps[index].attempt, verdict: 'sent_back', comment });
        const handle = getHandle(runId);
        handle.stopped = false;
        handle.stopRequested = false;
        persistTransition(runId, { type: 'send_back', newTerminal, at: now() });
        const after = runStore.get(runId);
        enqueue(runId, () => runStep(runId)).catch(err => console.error(`[pipeline-run] send-back execution failed for ${runId}:`, err));
        return after;
      });
    },

    resume: runId => resumeRun(runId, 'resume'),

    /**
     * The owner finishes a run paused at its closing verification step with items still open.
     * Nothing is verified by this: the step is marked as ended at its limit and the closing
     * decision on record stays as it was, so the open items remain listed.
     */
    async finish(runId) {
      loadActionRun(runId, 'finish');
      return enqueue(runId, async () => {
        loadActionRun(runId, 'finish');
        const handle = getHandle(runId);
        handle.stopped = false;
        handle.stopRequested = false;
        handle.lastTasksDone = null;
        handle.untrackedLoopStarted = false;
        handle.roundsWithoutProgress = 0;
        persistTransition(runId, { type: 'finish_open', reason: 'The owner finished the run with items still open', at: now() });
        return finishComplete(runId);
      });
    },

    /**
     * Type the owner's answer into the terminal of an agent that signalled NEEDS_INPUT.
     * Never enqueued behind runStep, which is awaiting that same loop.
     */
    async answer(runId, answer, { decided = false } = {}) {
      if (typeof answer !== 'string' || !answer.trim()) {
        throw new Error('pipeline run: answer must be a non-empty string');
      }
      loadActionRun(runId, 'answer');
      const handle = getHandle(runId);
      const unavailable = (message) => Object.assign(new Error(message), { code: 'ANSWER_UNAVAILABLE' });
      if (handle.answering) throw unavailable('An answer is already being sent to this agent.');
      const { workflow, attachment } = handle;
      // A run read back after a restart, or one whose loop already moved on, has no one to answer.
      if (!workflow || !attachment || workflow.snapshot().status !== 'needs_input') {
        throw unavailable('The agent is no longer waiting for an answer.');
      }

      handle.answering = true;
      try {
        // A text for the whole request would answer every question in it. `decided` is one made of single decisions.
        const protects = protectsDecisions(runStore.get(runId));
        const fits = async () => {
          const asking = runStore.get(runId);
          if (!decided) {
            await refuseBlanketAnswer(asking, unavailable);
            return [];
          }
          const { problem, operations } = await requireDecisions().delivery(asking);
          if (problem !== null) throw unavailable(`The stored answers no longer fit what the step asks: ${problem}.`);
          return operations;
        };
        const waits = () => !handle.stopped && !handle.stopRequested && handle.workflow === workflow && workflow.snapshot().status === 'needs_input';
        const first = protects ? await fits() : [];
        // Reading took a moment: the agent may have moved on, or asked something else.
        if (!waits()) throw unavailable('The agent is no longer waiting for an answer.');
        const sent = await submitAnswer(runId, { workflow, attachment }, answer, {
          waits,
          async check(asked) {
            const operations = protects ? await fits() : [];
            if (!isDeepStrictEqual(runStore.get(runId).inputRequest, asked)) throw unavailable('The agent asked something else while the answer was being sent.');
            if (!isDeepStrictEqual(operations, first)) throw unavailable('The stored answers changed while they were being sent.');
          },
          // Every later step can read what was asked and answered.
          record() {
            const asked = runStore.get(runId);
            answerStore.add({
              runId,
              stepIndex: asked.currentStepIndex,
              stepName: asked.definition.steps[asked.currentStepIndex].name,
              pass: workflow.snapshot().iteration,
              questions: asked.inputRequest?.questions ?? null,
              answer,
            });
          },
        });
        if (!sent) throw unavailable('The agent stopped waiting while the answer was being sent.');
        await handle.transitions;
      } finally {
        handle.answering = false;
      }
      return runStore.get(runId);
    },

    async cleanup(runId) {
      loadActionRun(runId, 'cleanup');
      return enqueue(runId, async () => {
        loadActionRun(runId, 'cleanup');
        return cleanupWorktree(runId);
      });
    },

    /**
     * Reconcile unfinished runs after a backend restart: reattach to live agent terminals
     * whose pass is still in flight (or whose signal arrived during downtime), and mark
     * truly non-recoverable runs as interrupted.
     * @returns {Promise<{ reattached: string[], interrupted: string[] }>}
     */
    async reconcileOnStartup() {
      const summary = { reattached: [], interrupted: [] };
      for (const run of runStore.list()) {
        if (!INTERRUPTIBLE_RUN_STATUSES.has(run.status)) continue;
        const stepIndex = run.currentStepIndex;
        const step = run.steps[stepIndex];
        const defStep = run.definition.steps[stepIndex];
        const savedState = run.workflowState;

        const eligible = ['running', 'needs_input'].includes(run.status)
          && ['running', 'needs_input'].includes(step?.status)
          && typeof step?.sessionId === 'string'
          && savedState !== null;

        if (!eligible) {
          markRunInterrupted(run.id);
          summary.interrupted.push(run.id);
          continue;
        }

        const sessionId = step.sessionId;
        try {
          assertIndependentVerifier(run,stepIndex,sessionId);
        } catch (error) {
          failRun(run.id,error.message);
          summary.interrupted.push(run.id);
          continue;
        }
        let available = false;
        try {
          available = (await terminalStillThere(sessionId)) && await terminalInFolder(sessionId, run.worktreePath, run.host);
        } catch (err) {
          console.warn(`[pipeline-run] startup terminal check failed for ${run.id} (${sessionId}): ${err?.message || err}`);
          available = false;
        }
        if (!available) {
          markRunInterrupted(run.id);
          summary.interrupted.push(run.id);
          continue;
        }

        let readiness = 'waiting';
        let initialState = null;
        try {
          initialState = await readExecutionState(sessionId);
          readiness = classifyReadiness(initialState);
        } catch (err) {
          console.warn(`[pipeline-run] startup execution state failed for ${run.id} (${sessionId}): ${err?.message || err}`);
        }

        let screenText = '';
        try {
          const lines = await readScreen(sessionId);
          if (Array.isArray(lines)) screenText = lines.join('\n');
        } catch (err) {
          console.warn(`[pipeline-run] startup screen read failed for ${run.id} (${sessionId}): ${err?.message || err}`);
        }

        const hasSignalOnScreen = savedState.phase === 'waiting' && (savedState.acceptedSignal != null || findPassSignal(screenText, savedState) !== null);
        if (readiness === 'closed' || (readiness === 'exited' && !hasSignalOnScreen)) {
          markRunInterrupted(run.id);
          summary.interrupted.push(run.id);
          continue;
        }

        let attachment;
        try {
          attachment = await attachBackground(sessionId, { cwd: run.worktreePath });
        } catch (err) {
          console.warn(`[pipeline-run] startup background attach failed for ${run.id} (${sessionId}): ${err?.message || err}`);
          markRunInterrupted(run.id);
          summary.interrupted.push(run.id);
          continue;
        }

        const handle = getHandle(run.id);
        handle.stopped = false;
        handle.stopRequested = false;
        handle.attachment = attachment;
        handle.dialogPause = run.status === 'needs_input' && run.inputRequest === null;
        syncTerminalMuting(run.id, run);

        // The count of passes without a ticked task did not survive the restart: it starts again.
        const reattached = run.definition.steps[run.currentStepIndex];
        const passCapped = reattached.kind === 'node' && reattached.repeat?.mode === 'until_complete';
        const stallCheck = passCapped ? passStallCheck(run.id, run.currentStepIndex, run.steps[run.currentStepIndex].attempt, reattached.name, null) : null;
        const beforePass = passGate(run, run.currentStepIndex, run.steps[run.currentStepIndex].attempt, stallCheck);
        const workflowOptions = {
          beforeDispatch: pass => switchAgentBeforeDispatch(run.id, run.currentStepIndex, run.steps[run.currentStepIndex].attempt, pass),
          ...(beforePass && { beforePass }),
        };

        let settled = false;
        let resolveWorkflow;
        const workflowFinished = new Promise(resolve => { resolveWorkflow = resolve; });
        const settleWorkflow = () => {
          if (settled) return;
          settled = true;
          handle.settleWorkflow = null;
          resolveWorkflow();
        };
        handle.settleWorkflow = settleWorkflow;

        const onNotify = (snapshot) => {
          enqueueTransition(run.id, async () => {
            if (settled) return;
            try {
              const { terminal } = await applyWorkflowSnapshot(run.id, snapshot, savedState.request.command);
              if (terminal) settleWorkflow();
            } catch (err) {
              const message = String(err?.message || err || 'Run failed').slice(0, 2000);
              try {
                failRun(run.id, message);
              } catch (failErr) {
                console.error(`[pipeline-run] failRun after transition error failed for ${run.id}:`, failErr);
              }
              stopActiveWorkflow(handle);
              settleWorkflow();
            }
          });
        };

        let workflow = attachment.workflow;
        if (workflow) {
          if (typeof attachment.observe !== 'function') {
            try { attachment.release?.(); } catch (err) { console.warn(`[pipeline-run] release failed for ${run.id}:`, err); }
            handle.attachment = null;
            handle.dialogPause = false;
            markRunInterrupted(run.id);
            summary.interrupted.push(run.id);
            continue;
          }
          attachment.observe(onNotify);
        } else {
          workflow = createWorkflow({
            write: (data) => attachment.write(data),
            notify: onNotify,
          });
        }
        handle.workflow = workflow;

        try {
          if (needsVerifySlot(run)) {
            handle.releaseVerify = tryHeavyVerify(run.host, verificationLockDir);
            if (!handle.releaseVerify) throw new Error('Another verifier is active on this host.');
          }
          attachAudit(run.id, workflow);
          applyWorkflowTimeouts(workflow);
          // Restore only the pinned protocol. A fresh baseline after a restart
          // must never silently bless a different candidate from the one sent.
          if (isDelivery(run) && defStep.commitCapability) await requireExit(run,'commit');
          const sent = savedState.request.command.split(/\r?\n/);
          const pinnedTest = defStep.testCapability && (run.definition.closureCapability || sent.some(line=>line.startsWith('TEST-PROOF ')));
          if (pinnedTest || reviewProtocol?.appliesTo(run,stepIndex) || needsFreshNote(run) || needsHandoffNote(run) || gatesDiagnosis(run)
              || noteStore.verificationDeliveries?.(run.id,stepIndex,step.attempt)) {
            const testPass = pinnedTest ? await prepareTest({
              run, stepIndex, attempt:step.attempt, store:runStore.quality, timing:runStore.testTiming, readStepNote, plannedCheck:step.check, ...verificationInputs(run),
            }) : null;
            if (pinnedTest) {
              if (testPass?.uncomparedMarker) {
                const markers = sent.filter(line => line.startsWith('Verify path identities: '));
                if (markers.length !== 1 || markers[0] !== testPass.uncomparedMarker)
                  throw new Error('Verification path identities changed during restart. Resume to inspect the current candidate.');
              }
              if (!testPass || (testPass.capture && !sent.includes(testPass.marker)) || !sent.includes(testPass.header) || (isDelivery(run) && !sent.includes('Verification snapshot: ' + testPass.snapshotDigest)))
                throw new Error('Verification inputs changed during restart. Resume to inspect the current candidate.');
            }
            const handoff = await bindHandoff(run,stepIndex,step.attempt,testPass,workflow);
            handle.casesAsked = savedState.request.command.includes(repairCasesInstruction(step.attempt));
            handle.probesAsked = handle.casesAsked && savedState.request.command.includes(probeInstruction(step.attempt));
            handle.holdouts = handle.probesAsked && sent.some(line=>line.startsWith('Before COMPLETE, independently test'))
              ? nextHoldouts(run,stepIndex,step.attempt) : [];
            let repairText = savedState.request.command;
            const repairPrefix = 'Repair brief SHA-256: ';
            const repairRef = sent.find(line => line.startsWith(repairPrefix));
            if (repairRef) {
              if (!handoff.restoreBrief) throw new Error('Cannot verify the saved repair brief');
              repairText = await handoff.restoreBrief(repairRef.slice(repairPrefix.length));
            }
            // Earlier runs pinned only the findings and kept their proof plan in the command.
            const repairLines = repairRef ? [...sent, ...repairText.split(/\r?\n/)] : sent;
            if (developmentNode(defStep) && repairLines.some(line=>line.startsWith('Executable repair proof v1 '))) {
              const closer = run.definition.steps.findIndex((item,i)=>item.repeat.mode === 'loop_back'
                && item.repeat.toStepIndex === stepIndex && isVerifierStep(run.definition,item,i));
              if (closer < 0) throw new Error('Missing verifier for executable proof');
              const from = run.steps[closer].attempt;
              const {content} = previousProof(run,closer,from,true);
              const task = proofTask(noteStore,run,stepIndex,step.attempt,closer,from,content,runStore);
              if (!task || !repairLines.includes(proofMarker(task)) || !repairLines.includes('REPAIR_PLAN '+JSON.stringify(task.request)))
                throw new Error('Executable repair plan changed during restart');
              handle.proofTask = task;
            }
            if (developmentNode(defStep) && repairText.split(/\r?\n/).some(line => line.startsWith('DESIGN ' + step.attempt + ' '))) {
              const closer = run.definition.steps.findIndex((item, i) => item.repeat.mode === 'loop_back'
                && item.repeat.toStepIndex === stepIndex && isVerifierStep(run.definition, item, i));
              if (closer < 0) throw new Error('Missing verifier for saved design review');
              const {families} = repeatedFailures(run, closer);
              if (!families.length || !repairText.includes(regressionInstructions(families,step.attempt)))
                throw new Error('Regression requirements changed during restart');
              getHandle(run.id).regressions = families;
            }
            const prefix = 'Independent brief SHA-256: ';
            if (sent[0].startsWith(prefix)) {
              if (!handoff.restoreBrief) throw new Error('Cannot verify the saved independent brief');
              await handoff.restoreBrief(sent[0].slice(prefix.length));
            }
            // The list comes after the step's own prompt, which may quote such a line.
            const coverage = step.check?.kind === 'planned' && sent.findLast(line => line.startsWith(COVERAGE_PREFIX));
            if (coverage) {
              if (!handoff.restoreBrief) throw new Error('Cannot verify the saved list of covered phases');
              await handoff.restoreBrief(coverage.slice(COVERAGE_PREFIX.length));
            }
            workflowOptions.confirmSignal = handoff.submit;
          }
          workflow.reattach(savedState, workflowOptions);
        } catch (err) {
          releaseVerifySlot(handle);
          console.warn(`[pipeline-run] startup workflow reattach failed for ${run.id} (${sessionId}): ${err?.message || err}`);
          try { attachment.release?.(); } catch (relErr) { console.warn(`[pipeline-run] release failed for ${run.id}:`, relErr); }
          handle.attachment = null;
          handle.workflow = null;
          handle.dialogPause = false;
          markRunInterrupted(run.id);
          summary.interrupted.push(run.id);
          continue;
        }

        if (hasSignalOnScreen) {
          workflow.replayScreen(screenText);
        }

        summary.reattached.push(run.id);
        enqueue(run.id, () => observeReattachedStep(run.id, {
          sessionId,
          attachment,
          workflow,
          workflowFinished,
          settleWorkflow,
          isSettled: () => settled,
          agentName: defStep.agent.name,
          stepName: defStep.name,
          cwd: run.worktreePath,
          stepIndex: run.currentStepIndex,
          attempt: run.steps[run.currentStepIndex].attempt,
          initialState,
        })).catch((err) => {
          console.error(`[pipeline-run] reattached execution failed for ${run.id}:`, err);
        });
      }
      return summary;
    },

    /**
     * Session delete / GC notification (Spec §8.7).
     */
    notifySessionClosed(sessionId) {
      if (typeof sessionId !== 'string' || !sessionId) return;
      for (const run of runStore.list()) {
        if (!['pending', 'running', 'needs_input'].includes(run.status)) continue;
        const step = run.steps[run.currentStepIndex];
        if (step?.sessionId !== sessionId) continue;
        const name = run.definition.steps[run.currentStepIndex]?.name || 'step';
        const handle = getHandle(run.id);
        handle.stopped = true;
        try {
          handle.workflow?.stop?.();
        } catch (err) {
          console.error(`[pipeline-run] workflow.stop on session close failed for ${run.id}:`, err);
        }
        failRun(run.id, `The terminal for step ${name} was closed.`);
        handle.settleWorkflow?.();
      }
    },
  };
}
