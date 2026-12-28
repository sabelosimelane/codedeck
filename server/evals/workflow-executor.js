import { createHash } from 'node:crypto';
import { experimentScope } from '../../shared/workflow-experiments.mjs';
import {
  ADAPTIVE_POLICY,
  isAdaptiveWorkflow,
  obligationsFile,
  validateAdaptiveBlock,
} from '../../shared/adaptive-workflow.mjs';
import { expectedCaseFiles } from '../../shared/eval-cases.mjs';
import { appendFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { parseLaunchCommand } from '../../shared/agent-presets.mjs';
import {
  CASE_KINDS,
  computeValidationVerdict,
  validateManifest,
  validateValidationRecord,
} from '../../shared/eval-cases.mjs';
import { scoreEvalRun } from '../../shared/eval-scoring.mjs';
import {
  composePrompt,
  inputFromProgressFilePath,
  isProgressFilePath,
  isUuid,
  PROMPT_COMPOSED_MAX,
  loopTargetIndex,
  roundsPerPhaseOf,
  validateWorkflowBody,
} from '../../shared/pipeline-definitions.mjs';
import { readObligations, requestIntent } from '../pipelines/adaptive-intake.js';
import { classifyEvidence } from '../pipelines/evidence-classifier.js';
import { notePath, readNote } from '../pipelines/run-notes.js';
import { assertCaseReadable, readCaseFile } from './case-files.js';
import { runChecks } from './check-runner.js';
import { buildEvalRepository, copyHiddenFiles } from './eval-repository.js';
import { readProgressTicks } from './eval-run.js';

const positive = (n) => Number.isSafeInteger(n) && n > 0;
const line = (value) => typeof value === 'string' && value.trim() && !/[\x00-\x1f\x7f]/.test(value);
const restriction =
  'Work only inside this isolated eval repository. Never commit, push, deploy, approve requests, bypass permissions or access other workspaces.';

function adaptiveBlock(manifest, progressText) {
  const { intent } = requestIntent(manifest.prompt);
  const effectiveProgressText =
    manifest.progressFile === null
      ? null
      : typeof progressText === 'string'
        ? progressText
        : manifest.ticks.map((tick) => `- [ ] ${tick.task}`).join('\n');
  const obligations = readObligations({
    input: manifest.prompt,
    progressFile: manifest.progressFile,
    progressText: effectiveProgressText,
    attachments: [],
  });
  const text = obligationsFile({ intent, progressFile: manifest.progressFile, obligations });
  const obligationsDigest = createHash('sha256').update(text).digest('hex');
  const minutes = Math.min(1440, Math.max(10, Math.ceil(manifest.timeLimitSec / 60)));
  const turnMinutes = Math.min(180, Math.max(5, minutes));
  const limits = { active: 1, total: 1, minutes, turnMinutes, turnsPerPiece: 5, tokens: null };
  const revision = createHash('sha256').update(JSON.stringify(limits)).digest('hex');
  const block = {
    policy: ADAPTIVE_POLICY,
    intent,
    obligations,
    obligationsDigest,
    profile: { name: 'eval-adaptive', revision, limits },
  };
  const [problem] = validateAdaptiveBlock(block);
  if (problem) throw new Error(`Invalid adaptive block: ${problem.field} ${problem.message}`);
  return { block, text };
}

function frozenDefinition(workflow, manifest, agent, runId, developer, progressText) {
  const adaptive = isAdaptiveWorkflow(workflow);
  const nodes = workflow.nodes
    .filter((node) => node.enabled !== false)
    .slice(0, experimentScope(workflow.nodes).tested.length);
  let input = manifest.prompt;
  const progressFile = manifest.progressFile;
  if (workflow.progressFile?.includes('{input}')) {
    input =
      workflow.progressFile === '{input}'
        ? progressFile
        : inputFromProgressFilePath(workflow.progressFile, progressFile);
    if (!input) throw new Error('Progress file cannot supply workflow input');
  }
  if (workflow.progressFile !== null && composePrompt(workflow.progressFile, input) !== progressFile)
    throw new Error('Progress file mismatch');
  const errors = [];

  const definition = {
    workflowId: workflow.id,
    workflowRevision: workflow.revision,
    workflowName: workflow.name,
    progressFile,
    agentsDecide: adaptive ? Boolean(workflow.agentsDecide) : false,
    notesDir: '.codedeck/runs/' + runId.slice(0, 8),
    ...(adaptive && { adaptive: adaptiveBlock(manifest, progressText).block }),
    steps: nodes.map((node, index) => {
      const { repeat } = node;
      const { id, name, launchCommand, resetCommand } =
        developer && node.role === 'Developer' ? developer : agent;
      const target = loopTargetIndex(nodes, index);
      if (repeat.mode === 'loop_back' && target < 0) throw new Error('Disabled loop target');
      const task =
        input === manifest.prompt && node.prompt.includes('{input}')
          ? ''
          : '\n\nEval task: ' + manifest.prompt;
      return {
        kind: 'node',
        name: node.name,
        role: node.role,
        readOnly: node.readOnly,
        askOwner: true,
        approval: node.approval,
        prompt: composePrompt(node.prompt, input, errors) + task + '\n\n' + restriction,
        repeat:
          repeat.mode === 'loop_back'
            ? { mode: 'loop_back', max: repeat.max, toStepIndex: target, ...roundsPerPhaseOf(repeat) }
            : { ...repeat },
        agent: { id, name, launchCommand, resetCommand },
      };
    }),
  };
  if (errors.length || definition.steps.some((step) => step.prompt.length > PROMPT_COMPOSED_MAX))
    throw new Error('Prompt too long');
  return definition;
}

function validPreset(preset) {
  return (
    isUuid(preset?.id) &&
    positive(preset.revision) &&
    line(preset.name) &&
    ['/new', '/clear', '/reset'].includes(preset.resetCommand) &&
    typeof preset.launchCommand === 'string' &&
    parseLaunchCommand(preset.launchCommand)?.skipPermissions === false
  );
}

export function incompatibility(workflow, caseRow, agent, developer) {
  const adaptive = isAdaptiveWorkflow(workflow);
  // Adaptive arms need original obligations and an independently pinned verifier in both arms.
  if (adaptive && developer === undefined)
    return 'Adaptive evaluation requires pinned obligations and an independent verifier in both arms.';
  if (!validPreset(agent)) {
    return 'Choose a saved agent preset without permission bypass and with a standard reset command.';
  }
  if (adaptive) {
    if (!validPreset(developer)) {
      return 'Choose a saved agent preset without permission bypass and with a standard reset command.';
    }
    if (developer.id === agent.id || developer.launchCommand === agent.launchCommand) {
      return 'Choose a different Developer preset.';
    }
  }
  if (
    !isUuid(caseRow?.id) ||
    !line(caseRow.project) ||
    !CASE_KINDS.includes(caseRow.kind) ||
    caseRow.state !== 'ready' ||
    !positive(caseRow.revision) ||
    caseRow.validation?.revision !== caseRow.revision
  ) {
    return 'Choose a ready case validated at its current revision.';
  }
  let manifest;
  try {
    manifest = validateManifest(caseRow.manifest);
    const validation = validateValidationRecord(caseRow.validation);
    if (
      !validation.passed ||
      validation.problems.length ||
      !computeValidationVerdict({
        kind: caseRow.kind,
        checks: manifest.checks,
        before: validation.before,
        after: validation.after,
        hasSolution: manifest.solution !== null,
      }).passed
    )
      return 'Require a validated case with a required check that changes outcome.';
  } catch {
    return 'Invalid case manifest or validation record.';
  }
  if (manifest.setup) return 'Use a self-contained case without a setup agent.';
  if (manifest.progressFile !== null && !isProgressFilePath(manifest.progressFile, 512))
    return 'Use a relative Markdown progress file.';
  if (!isUuid(workflow?.id) || !positive(workflow.revision)) return 'Invalid workflow identity or revision.';
  const { nodes, name, agentsDecide, progressFile, revision } = workflow;
  if (
    validateWorkflowBody({ nodes, name, agentsDecide, progressFile, revision }, { revisionRequired: true })
      .length ||
    nodes.some((node) =>
      [node.approval, node.askOwner, node.readOnly].some((value) => typeof value !== 'boolean'),
    )
  ) {
    return 'Invalid workflow definition.';
  }
  const scope = experimentScope(nodes);
  if (!scope.tested.length) return 'No executable steps before approval or delivery.';
  if (adaptive) {
    const testedNodes = nodes.filter((node) => node.enabled !== false && scope.tested.includes(node.name));
    if (
      !testedNodes.some((node) => node.role === 'Developer') ||
      !testedNodes.some((node) => node.role !== 'Developer')
    )
      return 'Adaptive evaluation requires a Developer step and an independent verifier step.';
    if (manifest.readOnly && requestIntent(manifest.prompt).intent !== 'diagnose')
      return 'A read-only case requires read-only steps.';
  } else if (manifest.readOnly && nodes.some((node) => scope.tested.includes(node.name) && !node.readOnly)) {
    return 'A read-only case requires read-only steps.';
  }
  try {
    const definition = frozenDefinition(workflow, manifest, agent, workflow.id, developer);
    if (
      (adaptive && manifest.notes.some((note) => note.name === 'obligations.json')) ||
      definition.steps.some((_, i) =>
        manifest.notes.some((note) => path.basename(notePath(definition, i)) === note.name),
      )
    ) {
      return 'Case notes overlap workflow outputs.';
    }
  } catch {
    return 'The case input does not fit the workflow prompt, progress file or loop.';
  }
  return null;
}

// Guard every ancestor before writing hidden files or reading progress from the agent's tree.
function checkPath(root, relative) {
  let current = root;
  for (const part of relative.split('/')) {
    current = path.join(current, part);
    const stat = lstatSync(current, { throwIfNoEntry: false });
    if (!stat) return;
    if (stat.isSymbolicLink() || (!stat.isDirectory() && (!stat.isFile() || stat.nlink !== 1)))
      throw new Error('Unsafe eval path');
  }
}

// Case files are created once. Include filesystem identities in the plan pin
// so replacing the repository archive or an oracle invalidates both arms.
export function experimentCase(root, row) {
  if (row === null || row.state !== 'ready') return row;
  if (!isUuid(row.id)) throw new TypeError('Invalid evaluation case id');
  const names = expectedCaseFiles(validateManifest(row.manifest));
  try {
    const files = names.map((name) => {
      const relative = row.id + '/' + name;
      checkPath(root, relative);
      const stat = lstatSync(path.join(root, relative), { bigint: true });
      if (!stat.isFile()) throw new Error('Missing evaluation file');
      return [name, String(stat.dev), String(stat.ino), String(stat.size), String(stat.ctimeNs)];
    });
    return { ...row, files };
  } catch {
    throw Object.assign(new Error('Evaluation files changed or are unavailable.'), { status: 409 });
  }
}

async function measure(run, definition, worktreePath) {
  if (run.status !== 'complete' || run.steps.length !== definition.steps.length)
    throw new Error('Incomplete workflow');
  const metrics = { activeMs: 0, launches: 0, loops: 0, proofGaps: 0, missingFinalNotes: 0 };
  for (const [stepIndex, step] of run.steps.entries()) {
    if (
      step.status !== 'complete' ||
      ![step.elapsedMs, step.roundsCompleted].every((n) => Number.isSafeInteger(n) && n >= 0) ||
      !Array.isArray(step.priorSessionIds) ||
      !step.priorSessionIds.every(line) ||
      (step.sessionId !== null && !line(step.sessionId))
    )
      throw new Error('Invalid step measurements');
    metrics.activeMs += step.elapsedMs;
    metrics.launches += new Set([...step.priorSessionIds, ...(step.sessionId ? [step.sessionId] : [])]).size;
    metrics.loops += step.roundsCompleted;
    const note = await readNote({ worktreePath, definition, stepIndex });
    if (!['missing', 'present'].includes(note.status)) throw new Error('Unreadable note');
    if (stepIndex === run.steps.length - 1 && !note.content?.trim()) metrics.missingFinalNotes = 1;
    if (note.content && classifyEvidence(definition.steps[stepIndex].name, note.content).includes('proofGap'))
      metrics.proofGaps = 1;
  }
  if (!Object.values(metrics).every(Number.isSafeInteger)) throw new Error('Measurement overflow');
  return metrics;
}

export function createWorkflowExecutor({ pipeline, runStore, casesRoot, workRoot }) {
  if (typeof pipeline?.startRun !== 'function' || typeof pipeline?.closeTerminals !== 'function')
    throw new TypeError('pipeline adapter required');
  if (typeof runStore?.get !== 'function') throw new TypeError('runStore.get required');
  for (const [name, root] of Object.entries({ casesRoot, workRoot })) {
    if (typeof root !== 'string' || !path.isAbsolute(root)) throw new TypeError(name + ' must be absolute');
  }

  return async function execute({ runId, workflow, caseRow, agent, developer, signal }) {
    if (!isUuid(runId)) throw new TypeError('runId must be a UUID');
    if (!(signal instanceof AbortSignal)) throw new TypeError('signal must be an AbortSignal');
    const error = (reason) => ({
      status: 'error',
      reason,
      activeMs: 0,
      launches: 0,
      loops: 0,
      proofGaps: 0,
      missingFinalNotes: 0,
      checks: [],
    });
    const issue = incompatibility(workflow, caseRow, agent, developer);
    if (issue) return error(issue);
    const { id: caseId, manifest, project } = caseRow;
    if (developer !== undefined && !isAdaptiveWorkflow(workflow)) {
      const issue = incompatibility(workflow, caseRow, developer);
      if (issue) return error(issue);
      if (developer.id === agent.id || developer.launchCommand === agent.launchCommand)
        return error('Choose a different Developer preset.');
    }
    const definition = frozenDefinition(workflow, manifest, agent, runId, developer);
    const deadline = new AbortController();
    const timer = setTimeout(() => deadline.abort(), manifest.timeLimitSec * 1000);
    const abortSignal = AbortSignal.any([signal, deadline.signal]);
    try {
      abortSignal.throwIfAborted();
      await assertCaseReadable(casesRoot, caseId, manifest);
      mkdirSync(workRoot, { recursive: true });
      const workDir = mkdtempSync(path.join(workRoot, runId + '-'));
      const { repoPath } = await buildEvalRepository({ casesRoot, caseId, manifest, workDir });
      appendFileSync(path.join(repoPath, '.git/info/exclude'), '\n/.codedeck/\n');
      checkPath(repoPath, definition.notesDir);
      mkdirSync(path.join(repoPath, definition.notesDir), { recursive: true });
      for (const note of manifest.notes) {
        writeFileSync(
          path.join(repoPath, definition.notesDir, note.name),
          readCaseFile(casesRoot, caseId, 'notes/' + note.name),
          { flag: 'wx' },
        );
      }
      if (definition.adaptive) {
        let progressText;
        if (manifest.progressFile !== null) {
          checkPath(repoPath, manifest.progressFile);
          const full = path.join(repoPath, manifest.progressFile);
          if (existsSync(full)) progressText = readFileSync(full, 'utf8');
        }
        const pinned = adaptiveBlock(manifest, progressText);
        definition.adaptive = pinned.block;
        writeFileSync(
          path.join(repoPath, definition.notesDir, 'obligations.json'),
          pinned.text,
          { flag: 'wx' },
        );
      }
      abortSignal.throwIfAborted();
      const handle = await pipeline.startRun({
        runId,
        purpose: 'eval',
        taskId: null,
        project,
        homePath: repoPath,
        worktreePath: repoPath,
        definition,
      });
      let ending;
      try {
        if (handle.pipelineRunId !== runId) throw new Error('Wrong pipeline run');
        abortSignal.throwIfAborted();
        const aborted = new Promise((_, reject) =>
          abortSignal.addEventListener('abort', () => reject(abortSignal.reason), { once: true }),
        );
        ending = await Promise.race([handle.waitSettled(), aborted]);
        if (ending.status !== 'complete') throw new Error('Incomplete pipeline');
      } catch (err) {
        await handle.stop();
        throw err;
      } finally {
        await pipeline.closeTerminals(runId);
      }
      abortSignal.throwIfAborted();
      if (
        ending.promptTaken !== true ||
        ['dialog', 'stepFailed', 'askedOwner', 'interrupted', 'quotaRefused', 'setupFailed'].some(
          (flag) => ending[flag] !== false,
        )
      )
        return error('agent_unavailable');
      const metrics = await measure(runStore.get(runId), definition, repoPath);
      for (const entry of manifest.hiddenPaths) checkPath(repoPath, entry);
      copyHiddenFiles({ casesRoot, caseId, manifest, repoPath });
      const outcomes = await runChecks({
        repoPath,
        checks: manifest.checks,
        patchesDir: path.join(casesRoot, caseId, 'checks'),
        abortSignal,
      });
      abortSignal.throwIfAborted();
      if (
        outcomes.length !== manifest.checks.length ||
        outcomes.some(
          (o) =>
            o.scoringFailed ||
            o.timedOut ||
            [null, 126, 127].includes(o.exitCode) ||
            (o.exitCode === 0 && o.observed !== 'pass'),
        )
      )
        return error('scoring_failed');
      if (manifest.progressFile) checkPath(repoPath, manifest.progressFile);
      const ticks = readProgressTicks({
        repoPath,
        progressFile: manifest.progressFile,
        ticks: manifest.ticks,
      });
      const checks = outcomes.map((outcome, i) => ({ ...outcome, required: manifest.checks[i].required }));
      const verdict = scoreEvalRun({
        signal: ending.signal,
        expectedSignal: manifest.signal,
        timeExceeded: false,
        askedOwner: false,
        stepFailed: false,
        checks,
        ticks,
      });
      return {
        status: verdict.state,
        reason: verdict.reason ?? 'checks_passed',
        ...metrics,
        checks: checks.map((check) => ({ id: check.checkId, passed: check.expected === check.observed })),
      };
    } catch {
      return error(
        signal.aborted ? 'cancelled' : deadline.signal.aborted ? 'time_limit' : 'execution_failed',
      );
    } finally {
      clearTimeout(timer);
    }
  };
}
