/**
 * One eval run, scored (Spec §8.4). The case is built into a throw-away eval
 * repository, its notes are placed, a pipeline run with `purpose: eval` does the
 * work through the run engine, and the case's checks score it. The pipeline run
 * itself is driven through an injected adapter, so tests script a terminal in
 * place of an agent CLI while production uses the real engine (wired in Phase 3).
 *
 * Adapter contract:
 * - `startRun({ purpose, taskId, project, homePath, worktreePath, definition,
 *   agent, effort })` resolves `{ pipelineRunId, waitSettled, stop }`.
 *   `waitSettled()` resolves the pipeline ending:
 *   `{ status, signal, askedOwner, stepFailed, setupFailed, dialog,
 *   promptTaken, quotaRefused, interrupted, activeMs }`.
 *   `stepStart` (optional) is a promise that resolves when the measured step starts,
 *   which is when the time limit begins; without it the limit starts at once.
 * - `stopRun(handle)` stops the working pipeline run at the time limit.
 * - `closeTerminals(pipelineRunId)` closes the run's terminals when scoring ends.
 */

import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { assertCaseReadable, readCaseFile } from './case-files.js';
import { buildEvalRepository, copyHiddenFiles } from './eval-repository.js';
import { runChecks } from './check-runner.js';
import { mapPipelineEnding, scoreEvalRun } from '../../shared/eval-scoring.mjs';

const TASK_LINE = /^\s*[-*+]\s+\[( |x|X)\]\s+(.*)$/;

/**
 * An eval run belongs to no saved workflow. Its frozen definition still needs the run
 * store's workflow identity (Spec §4.7, §8.4), so it carries a fixed one that no
 * workflow in Settings owns.
 */
export const EVAL_WORKFLOW_ID = 'e7a00001-0000-4000-8000-000000000000';
export const EVAL_WORKFLOW_NAME = 'Role evals';

/**
 * Reads the case's ticks from the Progress file by exact task text (Spec §8.4).
 * A task that is not found reads as null, which is always a mismatch.
 */
export function readProgressTicks({ repoPath, progressFile, ticks }) {
  const wanted = ticks ?? [];
  if (wanted.length === 0) return [];
  let text = null;
  if (typeof progressFile === 'string' && progressFile) {
    try {
      text = readFileSync(path.join(repoPath, progressFile), 'utf8');
    } catch {
      text = null;
    }
  }
  const found = new Map();
  if (text !== null) {
    for (const line of text.split('\n')) {
      const match = line.match(TASK_LINE);
      if (!match) continue;
      found.set(match[2].replace(/\s+$/, ''), match[1] === ' ' ? 'unticked' : 'ticked');
    }
  }
  return wanted.map((tick) => ({
    task: tick.task,
    expected: tick.expect,
    actual: found.get(tick.task) ?? null,
  }));
}

function requireFunction(value, name) {
  if (typeof value !== 'function') throw new TypeError(`eval run: ${name} must be a function`);
  return value;
}

/**
 * Runs one eval run to a terminal state and returns its stored row. The run
 * starts `running`, moves to `scoring`, then ends `passed`, `failed` or
 * `error` with its reason and results. The work directory is kept: the eval
 * repository stays until the batch is deleted or a later batch finishes it
 * (Spec §8.4).
 */
export async function runEvalRun({
  runStore,
  runId,
  caseRow,
  agent,
  effort = null,
  setupAgent = null,
  project,
  homePath,
  casesRoot,
  workRoot,
  pipeline,
  abortSignal,
  clock = { setTimeout: setTimeout, clearTimeout: clearTimeout },
}) {
  if (!runStore || typeof runStore.getRun !== 'function' || typeof runStore.updateRun !== 'function') {
    throw new TypeError('eval run: runStore must store eval runs');
  }
  if (typeof runId !== 'string' || !runId) throw new TypeError('eval run: runId is required');
  const current = runStore.getRun(runId);
  if (!current) throw new Error(`eval run: eval_runs row ${runId} does not exist`);
  const manifest = caseRow?.manifest;
  if (!manifest || typeof manifest !== 'object') throw new TypeError('eval run: caseRow.manifest is required');
  for (const field of ['id', 'name', 'launchCommand', 'resetCommand']) {
    if (typeof agent?.[field] !== 'string' || !agent[field]) throw new TypeError(`eval run: agent.${field} is required`);
  }
  if (effort !== null && typeof effort !== 'string') throw new TypeError('eval run: effort must be a string or null');
  if (typeof project !== 'string' || !project) throw new TypeError('eval run: project is required');
  if (typeof homePath !== 'string' || !homePath) throw new TypeError('eval run: homePath is required');
  if (typeof casesRoot !== 'string' || !casesRoot) throw new TypeError('eval run: casesRoot is required');
  if (typeof workRoot !== 'string' || !workRoot) throw new TypeError('eval run: workRoot is required');
  if (!pipeline || typeof pipeline !== 'object') throw new TypeError('eval run: pipeline is required');
  requireFunction(pipeline.startRun, 'pipeline.startRun');
  requireFunction(pipeline.closeTerminals, 'pipeline.closeTerminals');
  const setTimeoutFn = clock?.setTimeout;
  const clearTimeoutFn = clock?.clearTimeout;
  if (typeof setTimeoutFn !== 'function' || typeof clearTimeoutFn !== 'function') {
    throw new TypeError('eval run: clock must hold setTimeout and clearTimeout');
  }

  const currentResult = () => runStore.getRun(runId);
  const save = (patch) => abortSignal?.aborted ? currentResult() : runStore.updateRun(runId, patch);
  const fail = (reason, results = null, activeMs = null) => save({
    state: 'error', reason, results, activeMs,
  });

  if (abortSignal?.aborted) return currentResult();
  save({ state: 'running' });
  const { caseId } = current;

  try {
    await assertCaseReadable(casesRoot, caseId, manifest);
  } catch {
    return fail('case_unreadable');
  }

  let repoPath;
  try {
    ({ repoPath } = await buildEvalRepository({ casesRoot, caseId, manifest, workDir: workRoot }));
  } catch {
    return fail('case_unreadable');
  }

  if (abortSignal?.aborted) return currentResult();
  // Run notes belong to the measurement, and Git must ignore them even if the source does not.
  appendFileSync(path.join(repoPath, '.git', 'info', 'exclude'), '\n/.codedeck/\n');
  // The case's notes are written to the run notes folder before the step starts.
  const notesDir = `.codedeck/runs/${runId.slice(0, 8)}`;
  mkdirSync(path.join(repoPath, notesDir), { recursive: true });
  for (const note of manifest.notes ?? []) {
    writeFileSync(path.join(repoPath, notesDir, note.name), readCaseFile(casesRoot, caseId, `notes/${note.name}`));
  }

  // The frozen definition: Setup when the case asks, then the one step named
  // after the role, with the batch's agent and effort, repeat once, no approval.
  const agentSnapshot = { id: agent.id, name: agent.name, launchCommand: agent.launchCommand, resetCommand: agent.resetCommand };
  const steps = [];
  if (manifest.setup) {
    if (!setupAgent) return fail('setup_failed');
    for (const field of ['id', 'name', 'launchCommand', 'resetCommand']) {
      if (typeof setupAgent?.[field] !== 'string' || !setupAgent[field]) throw new TypeError(`eval run: setupAgent.${field} is required`);
    }
    steps.push({
      kind: 'setup',
      name: 'Setup',
      role: '',
      prompt: `Prepare the eval repository at ${repoPath} for the ${caseRow.role} step: install what its checks need. The project's repository is at ${homePath}; do not change it.`,
      readOnly: false,
      approval: false,
      askOwner: false,
      repeat: { mode: 'once' },
      agent: { id: setupAgent.id, name: setupAgent.name, launchCommand: setupAgent.launchCommand, resetCommand: setupAgent.resetCommand },
    });
  }
  steps.push({
    kind: 'node',
    name: caseRow.role,
    role: caseRow.role,
    prompt: manifest.prompt,
    readOnly: manifest.readOnly,
    approval: false,
    // CodeDeck never answers for an eval agent: a NEEDS_INPUT ends the run, it is never
    // answered by the owner's agent-side defaults (Spec §8.4).
    askOwner: true,
    repeat: { mode: 'once' },
    agent: agentSnapshot,
  });
  const definition = {
    workflowId: EVAL_WORKFLOW_ID,
    workflowName: EVAL_WORKFLOW_NAME,
    workflowRevision: 1,
    agentsDecide: true,
    notesDir,
    progressFile: manifest.progressFile,
    steps,
  };

  let handle;
  try {
    handle = await pipeline.startRun({
      runId,
      purpose: 'eval',
      taskId: null,
      project,
      homePath,
      worktreePath: repoPath,
      definition,
      agent: agentSnapshot,
      effort,
    });
  } catch {
    // The pipeline run could not start: the backend, not the agent, failed.
    // Record it as interrupted so the queue retries it like a restart.
    return fail('interrupted');
  }
  if (!handle || typeof handle.waitSettled !== 'function') throw new TypeError('eval run: pipeline.startRun must resolve a handle with waitSettled');
  const pipelineRunId = handle.pipelineRunId ?? null;
  // Preserve the link for inspection even if cancellation happened during pipeline creation.
  runStore.updateRun(runId, { pipelineRunId });

  // At the time limit the pipeline run is stopped; the run is still scored. The limit is
  // the measured step's own time, so it does not begin during Setup (Spec §8.4): an
  // adapter that can say when the step starts answers `handle.stepStart`.
  let timeExceeded = false;
  let settled = false;
  let timer = null;
  const stopHandle = (id) => {
    if (typeof pipeline.stopRun === 'function') return pipeline.stopRun(id);
    if (typeof handle.stop === 'function') return handle.stop();
    return undefined;
  };
  let cancellation;
  const cancelPipeline = () => {
    cancellation = Promise.resolve().then(() => stopHandle(handle));
    cancellation.catch(() => {
      // Awaited below, where a failed stop is thrown; this only keeps the rejection from counting as unhandled until then.
    });
  };
  if (abortSignal?.aborted) cancelPipeline();
  else abortSignal?.addEventListener('abort', cancelPipeline, { once: true });

  const startTimer = () => {
    if (settled || timer !== null || abortSignal?.aborted) return;
    timer = setTimeoutFn(async () => {
      timeExceeded = true;
      try {
        await stopHandle(handle);
      } catch {
        // The stop races the settlement below; a refused stop settles on its own.
      }
    }, manifest.timeLimitSec * 1000);
  };
  if (handle.stepStart && typeof handle.stepStart.then === 'function') {
    handle.stepStart.then(startTimer, () => {
      // Setup failing settles the run on its own; no timer is needed for it.
    });
  } else {
    startTimer();
  }
  let ending;
  try {
    try {
      ending = await handle.waitSettled();
    } finally {
      settled = true;
      if (timer !== null) clearTimeoutFn(timer);
      abortSignal?.removeEventListener('abort', cancelPipeline);
    }
  } catch (error) {
    try {
      await (cancellation ?? stopHandle(handle));
    } finally {
      if (pipelineRunId) await pipeline.closeTerminals(pipelineRunId);
    }
    throw error;
  }

  if (abortSignal?.aborted) {
    try {
      await cancellation;
      return currentResult();
    } finally {
      if (pipelineRunId) await pipeline.closeTerminals(pipelineRunId);
    }
  }

  // The stop at the time limit causes the ending that follows it: the limit wins.
  const mapped = timeExceeded ? null : mapPipelineEnding(ending ?? {});
  if (mapped) {
    try {
      return save({ state: mapped.state, reason: mapped.reason, activeMs: ending?.activeMs ?? null });
    } finally {
      if (pipelineRunId) await pipeline.closeTerminals(pipelineRunId);
    }
  }

  save({ state: 'scoring' });
  try {
    try {
      copyHiddenFiles({ casesRoot, caseId, manifest, repoPath });
    } catch {
      return save({ state: 'error', reason: 'scoring_failed', activeMs: ending?.activeMs ?? null });
    }
    const patchesDir = path.join(casesRoot, caseId, 'checks');
    const outcomes = await runChecks({ repoPath, checks: manifest.checks, patchesDir, abortSignal });
    if (outcomes.some((outcome) => outcome.scoringFailed)) {
      return save({ state: 'error', reason: 'scoring_failed', activeMs: ending?.activeMs ?? null });
    }
    const checks = outcomes.map((outcome) => ({
      checkId: outcome.checkId,
      expected: outcome.expected,
      required: manifest.checks.find((check) => check.id === outcome.checkId)?.required ?? true,
      observed: outcome.observed,
    }));
    const ticks = readProgressTicks({ repoPath, progressFile: manifest.progressFile, ticks: manifest.ticks });
    const verdict = scoreEvalRun({
      signal: ending?.signal ?? null,
      expectedSignal: manifest.signal,
      timeExceeded,
      askedOwner: ending?.askedOwner === true,
      stepFailed: ending?.stepFailed === true,
      checks,
      ticks,
    });
    return save({
      state: verdict.state,
      reason: verdict.reason,
      activeMs: ending?.activeMs ?? null,
      results: {
        signal: ending?.signal ?? null,
        checks: outcomes.map((outcome) => ({
          checkId: outcome.checkId,
          expected: outcome.expected,
          observed: outcome.observed,
          exitCode: outcome.exitCode,
          ms: outcome.ms,
          timedOut: outcome.timedOut,
          tail: outcome.tail,
        })),
        ticks,
      },
    });
  } finally {
    if (pipelineRunId) await pipeline.closeTerminals(pipelineRunId);
  }
}
