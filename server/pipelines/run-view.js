import { MAINTENANCE_STOP } from './repair-impact.js';
import { parseLaunchCommand } from '../../shared/agent-presets.mjs';
import { publicRoleFallback } from './team-attribution.js';
import { computeActions } from './run-machine.js';
import { publicAttachments } from './attachments.js';
import { notePath } from './run-notes.js';
import { readRunProgress, createRunProgressReader, createCachedProgressReader } from './run-progress.js';
import { canReclaimReleasedTaskRun } from './released-task-run.js';
import { afterRunChecks } from './after-run-checks.js';
import { builtSinceCheck, newlyBuiltPhases, unbuiltPhases } from './developer-turns.js';
import { countedRounds, plannedCheckSteps } from '../../shared/pipeline-definitions.mjs';

// How long a remote run's progress answer is reused: views poll every two seconds, and every
// read on a remote host is several SSH round trips.
const REMOTE_PROGRESS_TTL_MS = 5_000;

/** The rounds a phase may use: its rounds per phase and the rounds granted to it. */
const phaseAllowance = (repeat, budget) => repeat.roundsPerPhase + budget.granted;

const PLAN_STATE = Object.freeze({ in_progress: 'applied', all_done: 'applied', unreadable: 'unreadable' });

/**
 * Whether a loop step's phase budget applies and where it stands: `phaseBudgetState` is `off`
 * (no rounds per phase), `applied`, `no_plan` (missing or phaseless plan) or `unreadable`. The
 * budget adds its allowance (rounds per phase plus the rounds granted to the phase) and the
 * rounds the phase has used, the round under way counted as the engine counts it.
 */
export function phaseBudgetView(repeat, progress, runProgress) {
  if (repeat.mode !== 'loop_back' || repeat.roundsPerPhase === undefined) return { phaseBudgetState: 'off', phaseBudget: null, limit: null };
  const budget = repeat.noProgressRounds !== undefined && progress.phaseBudget?.position === 0
    ? null : progress.phaseBudget;
  return {
    phaseBudgetState: PLAN_STATE[runProgress?.status] ?? 'no_plan',
    phaseBudget: budget === null ? null
      : { ...budget, allowance: phaseAllowance(repeat, budget), used: progress.roundsCompleted + 1 - budget.startRound },
    limit: progress.limit,
  };
}

/**
 * The capped pause a run waits on: which step hit its configured maximum, how many extra
 * rounds the owner already granted it, and the latest finding on that step. The client
 * binds its grant to this pause, so a duplicate click, a restart, or a stale request
 * cannot spend a second extension.
 */
function describeLimitPause(run) {
  const stepIndex = run.currentStepIndex;
  const defStep = run.definition.steps[stepIndex];
  const progress = run.steps[stepIndex];
  return {
    stepIndex,
    stepName: defStep.name,
    repeatMode: defStep.repeat.mode,
    ...(defStep.repeat.mode === 'loop_back' ? { toStepIndex: defStep.repeat.toStepIndex } : {}),
    maxRounds: defStep.repeat.max,
    extraRounds: progress.extraRounds ?? 0,
    roundsCompleted: countedRounds(progress),
    attempt: progress.attempt,
    limit: progress.limit ?? null,
    ...(progress.limit === 'phase' && progress.phaseBudget?.position === 0 && defStep.repeat.noProgressRounds === undefined
      ? { upgradeOnResume: true } : {}),
    // At a phase limit the grant names the rounds already granted to the phase.
    ...(progress.limit === 'phase' ? {
      roundsPerPhase: defStep.repeat.roundsPerPhase,
      phaseGranted: progress.phaseBudget.granted,
      phaseTitle: progress.phaseBudget.title,
      phaseAllowance: phaseAllowance(defStep.repeat, progress.phaseBudget),
    } : {}),
  };
}

/**
 * The run's planned checks: the settings, how many phases were built since the last one (the turn under
 * way included) and which kind comes next, or null once the run has ended.
 */
function plannedChecksView(run, turns, phases) {
  const { everyPhases, verifyRepairs } = run.definition.checks;
  const built = builtSinceCheck(turns) + (turns.at(-1)?.endReason === null ? newlyBuiltPhases(phases, turns).length : 0);
  const anyOpen = (phases ?? []).some(phase => phase.tasksDone < phase.tasksTotal);
  const final = !anyOpen || (built < everyPhases && unbuiltPhases(phases, turns).length <= everyPhases - built);
  const ended = run.status === 'complete' || ['released', 'removed'].includes(run.worktreeState);
  return { everyPhases, verifyRepairs, builtSinceCheck: built, nextKind: ended ? null : final ? 'final' : 'planned' };
}

/** `decisionCount` is how many requests the run's agents settled themselves (see /decisions). */
function buildRunView(run, decisionCount, runProgress, latestNotes, inheritedSessionIds) {
  const currentNote = latestNotes.get(run.currentStepIndex);
  const approvalNote = currentNote === undefined ? null : (({ status, summary, attempt, pass, createdAt }) => ({ status, summary, attempt, pass, createdAt }))(currentNote);
  return {
    id: run.id,
    requestId: run.requestId,
    workflowId: run.workflowId,
    taskId: run.taskId,
    workflowName: run.definition.workflowName,
    // Whether this run's agents settle their own questions, as the workflow said when it started.
    agentsDecide: run.definition.agentsDecide,
    ...(Object.hasOwn(run.definition, 'developmentOptOut') && { developmentOptOut: run.definition.developmentOptOut }),
    ...(Object.hasOwn(run.definition, 'developmentProfile') && { developmentProfile: run.definition.developmentProfile }),
    decisionCount,
    notesDir: run.definition.notesDir,
    // The team this run is labelled with, or null; `changed` when its lineup was changed after it started.
    team: run.definition.team ?? null,
    progress: runProgress,
    project: run.project,
    host: run.host ?? 'local',
    input: run.input,
    attachments: publicAttachments(run.attachments),
    status: run.status,
    approvalRequest: run.status === 'awaiting_approval' ? { stepIndex: run.currentStepIndex, stepName: run.definition.steps[run.currentStepIndex].name, note: approvalNote } : null,
    stopReason: run.stopReason,
    error: run.error,
    currentStepIndex: run.currentStepIndex,
    steps: run.definition.steps.map((defStep, index) => {
      const progress = run.steps[index];
      return {
        index,
        kind: defStep.kind,
        name: defStep.name,
        role: defStep.role,
        askOwner: defStep.askOwner,
        readOnly: defStep.readOnly,
        approval: defStep.approval,
        agentName: defStep.agent.name,
        agentId: defStep.agent.id,
        agentEffort: parseLaunchCommand(defStep.agent.launchCommand)?.effort || null,
        ...(defStep.agent.assignment && { agentSource: defStep.agent.assignment.source }),
        ...(defStep.agent.fallbackAgent && { fallbackAgent: publicRoleFallback(defStep.agent.fallbackAgent) }),
        ...(defStep.nextAgent && {
          ...(defStep.nextAgentRound && { nextAgentRound: true }),
          nextAgentId: defStep.nextAgent.id,
          nextAgentName: defStep.nextAgent.name,
          nextAgentEffort: parseLaunchCommand(defStep.nextAgent.launchCommand)?.effort || null,
          ...(defStep.nextAgent.assignment && { nextAgentSource: defStep.nextAgent.assignment.source }),
          ...(defStep.nextAgent.fallbackAgent && { nextFallbackAgent: publicRoleFallback(defStep.nextAgent.fallbackAgent) }),
        }),
        notePath: notePath(run.definition, index),
        note: latestNotes.get(index) === undefined ? null : (({ status, summary, attempt, pass, createdAt }) => ({ status, summary, attempt, pass, createdAt }))(latestNotes.get(index)),
        repeat: defStep.repeat,
        status: progress.status,
        sessionId: progress.sessionId,
        priorSessionIds: progress.priorSessionIds,
        attempt: progress.attempt,
        iteration: progress.iteration,
        roundsCompleted: countedRounds(progress),
        extraRounds: progress.extraRounds ?? 0,
        ...phaseBudgetView(defStep.repeat, progress, runProgress),
        detail: progress.detail,
        startedAt: progress.startedAt,
        finishedAt: progress.finishedAt,
        elapsedMs: progress.elapsedMs,
        // Present only while the step waits for the owner to settle these checks.
        ...(progress.ownerChecks && { ownerChecks: progress.ownerChecks }),
      };
    }),
    worktree: {
      path: run.worktreePath,
      branch: run.worktreeBranch,
      baseCommit: run.baseCommit,
      state: run.worktreeState,
      detail: run.worktreeDetail,
    },
    // What an agent that signalled NEEDS_INPUT asked for; null when the run is not waiting on one.
    inputRequest: run.inputRequest === null ? null : {
      questions: run.inputRequest.questions,
      truncated: run.inputRequest.truncated,
    },
    actions: computeActions(run),
    // The pause the owner's next Continue grants one more round for, if the run is capped.
    limitPause: run.status === 'limit_paused' ? describeLimitPause(run) : null,
    // Terminals of earlier runs in this worktree that it replaced and did not take over.
    inheritedSessionIds,
    createdAt: run.createdAt,
    updatedAt: run.updatedAt,
    finishedAt: run.finishedAt,
  };
}

const stepSessionIds = run => run.steps.flatMap(step => [step.sessionId, ...step.priorSessionIds]).filter(id => id !== null);

/**
 * A run started in a task replaces (releases) the run before it there and takes over the terminals
 * its agents need; the rest stay open in the worktree. They are listed here so that they are known
 * as run terminals and not as ones the owner opened. A released run inherits none.
 */
function inheritedSessionIdsOf(run, allRuns) {
  if (run.worktreeState === 'released' || !run.worktreePath) return [];
  const own = new Set(stepSessionIds(run));
  const inherited = [];
  for (const earlier of allRuns) {
    if (earlier.id === run.id || earlier.project !== run.project || earlier.host !== run.host || earlier.worktreePath !== run.worktreePath) continue;
    if (earlier.worktreeState !== 'released' || earlier.createdAt >= run.createdAt) continue;
    for (const id of stepSessionIds(earlier)) if (!own.has(id) && !inherited.includes(id)) inherited.push(id);
  }
  return inherited;
}


export function createRunViewBuilder({ runStore, taskStore, workflowStore, decisionStore, noteStore, phaseRoundStore, progressReader, resolveHostTools, ownsDevelopment = () => false } = {}) {
  for (const [name, value] of Object.entries({ runStore, taskStore, workflowStore, decisionStore, noteStore, phaseRoundStore, progressReader })) {
    if (!value) throw new TypeError(`run view requires ${name}`);
  }
  // Recent answers per remote host are kept for the builder's lifetime; the host's tools are resolved
  // on each real read, so a changed host setting or reachability applies at once.
  const remoteReaders = new Map();
  const readerFor = host => {
    if (host === 'local' || !resolveHostTools) return progressReader;
    if (!remoteReaders.has(host)) {
      const current = () => createRunProgressReader({ fs: resolveHostTools(host).fs });
      remoteReaders.set(host, createCachedProgressReader({
        worktreeExists: worktreePath => current().worktreeExists(worktreePath),
        read: request => current().read(request),
      }, { ttlMs: REMOTE_PROGRESS_TTL_MS }));
    }
    return remoteReaders.get(host);
  };
  return async run => {
    const viewRun = run.worktreeState === 'released' && canReclaimReleasedTaskRun({ run, taskStore, runStore })
      ? { ...run, reclaimableTaskWorktree: true } : run;
    const inspected = await readRunProgress({ run: viewRun, workflowProgressFile: workflowStore.get(run.workflowId)?.progressFile ?? null, progressReader: readerFor(run.host) });
    const recorded = new Map();
    for (const row of phaseRoundStore.listByRun(run.id)) recorded.set(row.phaseNumber, (recorded.get(row.phaseNumber) ?? 0) + row.rounds);
    const active = new Map();
    for (let index = 0; index < run.definition.steps.length; index += 1) {
      const repeat = run.definition.steps[index].repeat;
      const step = run.steps[index];
      // Final checks (position 0) is not a phase of the plan, whatever number a plan gives its phases.
      if (repeat.mode !== 'loop_back' || repeat.roundsPerPhase === undefined || !step.phaseBudget || step.phaseBudget.position === 0) continue;
      const { number, startRound } = step.phaseBudget;
      active.set(number, (active.get(number) ?? 0) + step.roundsCompleted + 1 - startRound);
    }
    const phases = inspected?.phases == null ? null : inspected.phases.map(phase => {
      const rounds = (recorded.get(phase.number) ?? 0) + (active.get(phase.number) ?? 0);
      return { ...phase, rounds: rounds > 0 ? rounds : null };
    });
    const progress = inspected === null ? null : { file: inspected.file, status: inspected.status, phaseCount: inspected.phaseCount, phase: inspected.phase, tasksDone: inspected.tasksDone, tasksTotal: inspected.tasksTotal, phases };
    const view = buildRunView(viewRun, decisionStore.count(run.id), progress, noteStore.latestByStep(run.id), inheritedSessionIdsOf(run, run.worktreeState === 'released' ? [] : runStore.list()));
    // Automatic development can take the step over after the start. It checks its own work, so nothing is planned then.
    const planned = run.definition.checks ? plannedCheckSteps(run.definition.steps) : null;
    if (planned && !ownsDevelopment(run.definition.steps[planned.developIndex].agent.launchCommand)) {
      view.checks = plannedChecksView(run, runStore.turns.list(run.id), phases);
    }
    const objectiveId = runStore.quality?.objectives?.idOf(run.id) ?? null;
    if (objectiveId !== null) view.objectiveId = objectiveId;
    const warning = runStore.testTiming?.guidance(run.id);
    if (warning) view.testWarning = warning;
    if (run.status === 'complete' && runStore.quality) {
      const { quality } = runStore;
      const checks = afterRunChecks({ status: run.status, closure: quality.latestClosure(run.id)?.body ?? null, snapshot: quality.latestSnapshot(run.id) });
      if (checks.length) view.afterRunChecks = checks;
    }
    if (run.status === 'stopped' && run.stopReason === 'no_progress' &&
        runStore.lastAuditDetail?.(run.id, run.currentStepIndex, 'stop') === MAINTENANCE_STOP) view.repairEscalated = true;
    return view;
  };
}
