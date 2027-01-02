import { resolveRoundLimits } from '../../shared/round-limits.mjs';
import { workflowCapabilities, canMapVerification, missingVerification } from '../../shared/workflow-capabilities.mjs';
import { createLocalReviewCandidate, createLocalManifest } from '../pipelines/review-protocol.js';
import { attributedAgent, workloadKey } from '../pipelines/team-attribution.js';
import { mountTeamScoring } from './team-scoring.js';
import { mountImprovements } from './improvements.js';
import express from 'express';
import { choiceErrors, reviewLaunch, sourceIdentity } from '../pipelines/launch-review.js';
import { QUALITY_EVENT_KINDS } from '../pipelines/quality-store.js';
import { findTaskLineageRuns, resolveOriginalBases, summarizeRunQuality } from '../pipelines/quality-service.js';
import { recordOwnerDeferral } from '../pipelines/owner-deferrals.js';
import { createHash, randomUUID } from 'node:crypto';
import { execFile as defaultExecFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import {
  validateAgentBody,
  validateRoleBody,
  validateTeamBody,
  teamMemberEffort,
  teamMemberFallbackId,
  validateTeamChange,
  firstReassignableStep,
  liveAgentChangeTiming,
  isLiveAssignmentStatus,
  assignedAgentId,
  isDevelopmentStep,
  teamMemberForRole,
  requiredWorkflowRoles,
  missingTeamRoles,
  validateWorkflowBody,
  validateStepPresetBody,
  validateSettingsBody,
  validateRunStartBody,
  validateRunAnswerBody,
  validateRunApproveBody,
  validateRunFinishBody,
  validateRunContinueBody,
  validateRunSendBackBody,
  validateRunInputField,
  normalizeRunInput,
  runInputMode,
  composePrompt,
  inputFromProgressFilePath,
  isProgressFilePath,
  isUuid,
  loopTargetIndex,
  plannedCheckSteps,
  checksShapeErrors,
  resolveRunChecks,
} from '../../shared/pipeline-definitions.mjs';
import { AGENT_PRESETS, launchCommandAtEffort, parseLaunchCommand } from '../../shared/agent-presets.mjs';
import { defaultNamingProviders } from '../../shared/naming-providers.mjs';
import { renameRoleEverywhere } from '../pipelines/role-migration.js';
import { buildPackage, packageFileName, validatePackage } from '../../shared/workflow-package.mjs';
import { canonicalDefinition } from '../../shared/workflow-changes.mjs';
import { ADAPTIVE_TEMPLATE } from '../../shared/adaptive-workflow.mjs';
import { adaptiveSafeguards as releaseSafeguards, builtinOffer } from '../pipelines/adaptive-definition.js';
import { builtinTemplateDefinition } from '../pipelines/workflow-store.js';
import { chosenProfile, developmentNode, remainingDeveloper, replaceRemainingAgent } from '../pipelines/development-assignment.js';
import { computeActions, progressForAgent } from '../pipelines/run-machine.js';
import { isAdaptiveWorkflow } from '../../shared/adaptive-workflow.mjs';
import { capabilityProblems } from '../pipelines/adaptive-capability.js';
import { attachmentErrors, defaultObjective, pinnedBlock, previewView, readAttachedText, readRequest } from '../pipelines/adaptive-launch.js';
import { cleanupAttempt, parsePipelineStartMultipart } from '../pipelines/multipart-start.js';
import { PROVISIONING_STATES, reservedAttachmentIdentities, serializeStartParams } from '../pipelines/request-store.js';
import {
  AttachmentPublishError,
  attachmentManifest,
  publishAttachmentBatch as defaultPublishAttachments,
  removeUnpublishedAttachments as defaultRemoveManagedAttachments,
} from '../pipelines/attachment-publisher.js';
import os from 'node:os';
import { committedDocumentFs } from '../pipelines/committed-documents.js';
import { createRunProgressReader, isProgressFileInWorktree, closingStepNeedsPhases, parsePhaseBreakdown } from '../pipelines/run-progress.js';
import { applyMainChanges, clearMainChanges, listMainChanges, snapshotMainChanges } from '../tasks/main-changes.js';
import { feedbackPath } from '../pipelines/run-notes.js';
import { LARGEST_PLANNED_CHECK, buildStepGuidance } from '../pipelines/step-guidance.js';
import { buildPrompt as buildPassPrompt } from '../terminal-workflow.js';
import {
  preflight as defaultPreflight,
  planNames as defaultPlanNames,
  resolveHomeRepoPath as defaultResolveHomeRepoPath,
  listWorktrees as defaultListWorktrees,
  readWorktreeChanges as defaultReadWorktreeChanges,
  create as defaultCreateWorktree,
  remove as defaultRemoveWorktree,
  hasCommittedFile,
  findFileOnUpstream,
  runGit,
  readCommittedFile,
  findTodosNamingSpec,
  buildSetupPromptForRepositories,
} from '../pipelines/run-worktree.js';
import { findRunBase } from '../pipelines/run-base.js';
import { createRunPlaces } from '../pipelines/run-places.js';
import { readStoredRepositories } from '../project-repositories.js';
import { parseTodoRepositories } from '../../shared/todo-repositories.mjs';
import { GUIDANCE_MAX } from '../terminal-workflow.js';
import { parseCollectionQuery as parseQuery, paginate } from './collection-query.js';
import { provisionalTaskTitle } from '../tasks/task-naming.js';
import { createRunViewBuilder } from '../pipelines/run-view.js';
import { holdsWorktree, isOpenRun } from '../pipelines/run-worktree-hold.js';
import { getProjectLocation, LOCAL_HOST, normalizeHostName, normalizeProject } from '../project-config.js';
import { syncProjectLocation } from '../git-sync-service.js';
import { validLookupInput, worktreeMatches } from '../pipelines/worktree-matches.js';
import { findWorktreeProgressSuggestions } from '../pipelines/worktree-suggestions.js';

const BASE = '/api/pipelines';
const WORKTREE_SORT = ['path'];
const SETUP_AGENT_MISSING = 'setup_agent_missing';
const OPEN_TASK = new Set(['active', 'pr_open']);
const WORKTREE_REASONS = {
  missing: 'The worktree directory is missing.',
  unreadable: 'Git cannot read this worktree.',
  detached: 'No branch is checked out in this worktree.',
  // Shown for a task and for Main alike, so it names neither.
  in_use: 'An open workflow run is already using it.',
};

const AGENT_SORT = ['name', 'updatedAt'];
const WORKFLOW_SORT = ['name', 'updatedAt'];
const RUN_SORT = ['createdAt', 'updatedAt', 'status'];
const DECISION_SORT = ['createdAt'];
const NOTE_SORT = ['createdAt'];
const REVIEW_SORT = ['createdAt'];
const STEP_FILTER = {
  name: 'stepIndex',
  parse: value => {
    if (typeof value !== 'string' || !/^\d+$/.test(value) || !Number.isSafeInteger(Number(value)) || Number(value) > 32) throw fieldError('stepIndex', 'Use a non-negative step index');
    return Number(value);
  },
};

class PipelineError extends Error {
  constructor(message, status, errors, extra = {}) {
    super(message);
    this.status = status;
    this.errors = errors;
    this.extra = extra;
  }
}

// Only explicit Git ranges pin the base of a standalone review. Resolve object
// IDs in the selected repository, never pass free-form request text to Git.
async function pinnedReviewBase(input, root, head, execFile) {
  const ranges = [
    ...Array.from(input.matchAll(/\b([a-f0-9]{7,64})\.\.([a-f0-9]{7,64})\b/gi), ([, base, tip]) => ({base, tip})),
    ...Array.from(input.matchAll(/\b([a-f0-9]{7,64})\s+against\s+(?:[\w./-]+\s+at\s+)?([a-f0-9]{7,64})\b/gi), ([, tip, base]) => ({base, tip})),
  ];
  if (!ranges.length) return null;
  if (ranges.length !== 1) throw fieldError('input', 'Specify a single review range for this checkout.');
  const git = async (...args) => (await runGit(execFile, ['--no-optional-locks', '-C', root, ...args])).stdout.trim();
  let base, tip;
  try {
    base = await git('rev-parse', '--verify', ranges[0].base + '^{commit}');
    tip = await git('rev-parse', '--verify', ranges[0].tip + '^{commit}');
  } catch {
    throw fieldError('input', 'Both review commits must resolve unambiguously in the selected checkout.');
  }
  if (tip !== head) throw fieldError('input', 'The requested review tip must match the selected checkout HEAD.');
  if (base === tip) throw fieldError('input', 'Specify different base and tip commits for a review range.');
  return base;
}

function fieldError(field, message) {
  return new PipelineError('One or more fields failed validation.', 400, [{ field, message }]);
}

function fieldErrors(errors) {
  return new PipelineError('One or more fields failed validation.', 400, errors);
}

function isText(value) {
  return typeof value === 'string' && value.trim() !== '';
}

function rejectUnknownQuery(query, allowed) {
  for (const key of Object.keys(query)) {
    if (!allowed.includes(key)) throw fieldError(key, 'Unknown query field');
  }
}

const parseCollectionQuery = (query, spec) => parseQuery(query, spec, fieldError);

function queryFor(req, spec) {
  const errors = [];
  for (const [field, value] of Object.entries(req.query)) {
    try {
      if (['page', 'size'].includes(field) && (typeof value !== 'string' || !/^\d+$/.test(value)))
        throw fieldError(field, 'Use a whole number');
      parseCollectionQuery({ [field]: value }, spec);
    } catch (error) {
      if (!(error instanceof PipelineError) || error.status !== 400) throw error;
      errors.push(...error.errors);
    }
  }
  if (errors.length) throw new PipelineError('One or more fields failed validation.', 400, errors);
  return parseCollectionQuery(req.query, spec);
}

function pendingStep() {
  return {
    status: 'pending',
    sessionId: null,
    priorSessionIds: [],
    attempt: 0,
    iteration: 0,
    roundsCompleted: 0,
    detail: null,
    startedAt: null,
    finishedAt: null,
    elapsedMs: 0,
  };
}

function decisionView(decision) {
  return {
    id: decision.id,
    stepIndex: decision.stepIndex,
    stepName: decision.stepName,
    pass: decision.pass,
    questions: decision.questions,
    truncated: decision.truncated,
    answer: decision.answer,
    createdAt: decision.createdAt,
  };
}

/**
 * Why a worktree cannot take a run, or null when it can. The first reason that applies is reported.
 * `changes` is what git read in the worktree, or null for a missing one, which is never read.
 * `reservedPaths` are checkouts held by attached starts that have not published yet.
 */
function worktreeRefusal(worktree, changes, runs, reservedPaths = new Set()) {
  const code = worktree.missing ? 'missing'
    : !changes.readable ? 'unreadable'
      : worktree.branch === null ? 'detached'
        // A finished run is still shown there but no longer holds the place.
        : runs.some(run => holdsWorktree(run, worktree.path)) || reservedPaths.has(worktree.path) ? 'in_use'
          : null;
  return code === null ? null : { code, message: WORKTREE_REASONS[code] };
}

function mapMutationError(err, entity) {
  const message = String(err?.message || err);
  if (/not found/i.test(message)) {
    throw new PipelineError(`${entity} not found`, 404);
  }
  if (/revision conflict/i.test(message)) {
    throw new PipelineError('revision does not match the stored revision', 409);
  }
  if (/source already linked/i.test(message)) {
    throw new PipelineError('This file was already imported', 409);
  }
  if (/name already exists/i.test(message)) {
    throw new PipelineError(`A ${entity.toLowerCase()} with this name already exists`, 409);
  }
  throw err;
}

function resolveExistingRoles(roleStore, items, fieldPrefix) {
  const errors = [];
  const normalized = items.map((item, index) => {
    const raw = typeof item?.role === 'string' ? item.role.trim() : '';
    const found = raw ? roleStore.findByName(raw) : null;
    if (!found) {
      errors.push({ field: `${fieldPrefix}[${index}].role`, message: 'Choose an existing role' });
      return item;
    }
    return { ...item, role: found.name };
  });
  if (errors.length) throw fieldErrors(errors);
  return normalized;
}

function resolveExistingRoleField(roleStore, role) {
  const found = typeof role === 'string' && role.trim() ? roleStore.findByName(role.trim()) : null;
  if (!found) throw fieldError('role', 'Choose an existing role');
  return found.name;
}

function agentAtTeamEffort(agent, effort, role) {
  if (effort === undefined) return agent;
  const { command, errors } = launchCommandAtEffort(agent.launchCommand, effort);
  if (errors.length) throw fieldError('teamId', `${role} · ${agent.name}: ${errors[0].message}`);
  return { ...agent, launchCommand: command };
}

function agentAtOverrideEffort(agent, override) {
  if (typeof override === 'string') return agent;
  const { command, errors } = launchCommandAtEffort(agent.launchCommand, override.effort ?? '');
  if (errors.length) throw fieldError('stepOverrides', errors[0].message);
  return { ...agent, launchCommand: command };
}

function snapshotNodeAgent(agent, source, team, role, agentStore, override) {
  if (source !== 'team') return attributedAgent(source === 'override' ? agentAtOverrideEffort(agent, override) : agent, source, null);
  const member = teamMemberForRole(team, role);
  const { effort, fallbackAgentId, fallbackEffort } = member;
  const snapshot = attributedAgent(agentAtTeamEffort(agent, effort, member.role), source, team);
  if (fallbackAgentId === undefined) return snapshot;
  const fallback = agentStore.get(fallbackAgentId);
  if (!fallback) throw new Error(`team ${team.id}: fallbackAgentId must identify a saved agent`);
  return { ...snapshot, fallbackAgent: attributedAgent(agentAtTeamEffort(fallback, fallbackEffort, member.role), 'fallback', team) };
}

function loopSettings(repeat, settings, index) {
  try {
    return resolveRoundLimits(repeat, settings.roundLimits);
  } catch (error) {
    throw fieldError('nodes[' + index + '].repeat', error.message);
  }
}

function buildDefinitionSnapshot({
  workflow,
  agentStore,
  developmentAgent,
  settings,
  input,
  setupPairs,
  team,
  stepOverrides,
  disabledSteps,
  verificationRoles,
  checkouts,
  withSetup,
}) {
  const errors = [];
  const disabledSet = disabledSteps !== undefined
    ? new Set(disabledSteps.map(name => name.trim().toLowerCase()))
    : null;
  const activeNodes = disabledSet !== null
    ? workflow.nodes.filter(node => !disabledSet.has(node.name.toLowerCase()))
    : workflow.nodes.filter(node => node.enabled !== false);
  if (activeNodes.length === 0) {
    errors.push({ field: 'disabledSteps', message: 'Keep at least one step enabled for this run' });
  }
  activeNodes.forEach((node, index) => {
    if (node.repeat.mode === 'loop_back' && loopTargetIndex(activeNodes, index) < 0) {
      errors.push({ field: 'disabledSteps', message: `${node.name} loops back to ${node.repeat.to}, which is disabled` });
    }
  });
  const needsInput = activeNodes.some(node => String(node.prompt).includes('{input}')) || workflow.progressFile?.includes('{input}');
  if (needsInput && (!input || !input.trim())) {
    errors.push({ field: 'input', message: 'input is required when a node prompt contains {input}' });
  }

  // Setup prepares a worktree CodeDeck has just created; an existing worktree is used as it is.
  const setupAgent = withSetup && settings?.setupAgentId ? agentStore.get(settings.setupAgentId) : null;
  if (withSetup && !setupAgent) {
    errors.push({ field: 'setupAgentId', message: 'Choose a setup agent in Settings → Workflows.' });
  }
  const setupCommand = setupAgent ? launchCommandAtEffort(setupAgent.launchCommand, settings.setupEffort ?? '') : null;
  if (setupCommand?.errors.length) errors.push({ field: 'setupEffort', message: setupCommand.errors[0].message });

  // Setup, when the run has one, is step 0; a loop names the step it returns to by its index.
  const firstNodeStep = withSetup ? 1 : 0;
  const repeatSnapshot = (index) => {
    const { repeat } = activeNodes[index];
    if (repeat.mode === 'once') return { mode: 'once' };
    if (repeat.mode === 'until_complete') return { mode: 'until_complete', max: repeat.max };
    return { mode: 'loop_back', toStepIndex: firstNodeStep + loopTargetIndex(activeNodes, index), ...loopSettings(repeat, settings, index) };
  };

  const managed = node => developmentAgent && isDevelopmentStep(node);
  const missingRoles = missingTeamRoles(activeNodes.filter(node => !managed(node)), team);
  if (missingRoles.length > 0) {
    errors.push({
      field: 'teamId',
      message: `Team "${team.name}" is missing required roles: ${missingRoles.join(', ')}`,
    });
  }

  // The review capability each step runs with, pinned in the run's definition (Spec §5.2).
  const capabilities = workflowCapabilities(activeNodes, verificationRoles, workflow.nodes);
  const nodeSteps = activeNodes.map((node, index) => {
    const id = assignedAgentId(node, team, stepOverrides);
    const agent = managed(node) ? developmentAgent : id && agentStore.get(id);
    if (!agent) {
      if (missingRoles.length === 0) {
        errors.push({ field: 'stepOverrides', message: `Choose an existing agent for ${node.name}` });
      }
      return null;
    }
    const source = Object.hasOwn(stepOverrides ?? {}, node.name) ? 'override' : 'team';
    const prompt = composePrompt(node.prompt, input, errors, 'input');
    return {
      kind: 'node',
      name: node.name,
      role: node.role,
      askOwner: node.askOwner,
      readOnly: node.readOnly,
      approval: node.approval,
      prompt,
      repeat: repeatSnapshot(index),
      ...capabilities.steps[index],
      agent: managed(node) ? attributedAgent(agent, 'override', null)
        : snapshotNodeAgent(agent, source, team, node.role, agentStore, stepOverrides?.[node.name]),
    };
  });

  const progressFile = workflow.progressFile === null ? null : composePrompt(workflow.progressFile, input);
  if (progressFile !== null && !isProgressFilePath(progressFile, 512)) {
    // The owner typed something the template cannot take, often a full path from disk: say what came of it.
    const shown = progressFile.length > 120 ? `${progressFile.slice(0, 120)}…` : progressFile;
    // A full path of a file in one of the project's repositories: say which repository to start in and what to type there.
    const inside = workflow.progressFile === '{input}' && path.isAbsolute(progressFile)
      ? checkouts.map(checkout => ({ repository: checkout.repository, relative: path.relative(checkout.path, progressFile) }))
        .find(candidate => isProgressFilePath(candidate.relative, 512))
      : undefined;
    errors.push({ field: 'input', message: inside
      ? `"${shown}" is a file in ${inside.repository}. Start the run in ${inside.repository} and type its path inside that repository: ${inside.relative}`
      : `This workflow reads its progress from ${workflow.progressFile}. With this input that is "${shown}", which is not the path of a .md file inside the project. Type only the part that replaces {input}.` });
  }

  if (errors.length) throw fieldErrors(errors);

  const setupSteps = withSetup ? [{
    kind: 'setup',
    name: 'Setup',
    role: '',
    askOwner: false,
    readOnly: false,
    approval: false,
    prompt: buildSetupPromptForRepositories(setupPairs),
    repeat: { mode: 'until_complete', max: 3 },
    agent: attributedAgent({ ...setupAgent, launchCommand: setupCommand.command }, 'setup', null),
  }] : [];

  return {
    workflowId: workflow.id,
    workflowName: workflow.name,
    workflowRevision: workflow.revision,
    agentsDecide: workflow.agentsDecide,
    progressFile,
    inputMode: runInputMode(workflow.progressFile),
    // Labelled with the team only when the team supplied the agent of at least one step.
    team: team && nodeSteps.some(step => step.agent.assignment?.source === 'team') ? { name: team.name, changed: false } : null,
    ...(capabilities.closureCapability && { closureCapability: capabilities.closureCapability }),
    steps: [...setupSteps, ...nodeSteps],
  };
}

function mapEngineActionError(err) {
  if (err?.code === 'DEVELOPMENT_UNAVAILABLE') {
    throw new PipelineError(err.message, 503);
  }
  if (err?.code === 'ACTION_REFUSED') {
    throw new PipelineError(err.message || 'Action not allowed', 409);
  }
  if (err?.code === 'ANSWER_UNAVAILABLE') {
    throw new PipelineError(err.message || 'The agent is no longer waiting for an answer', 409);
  }
  if (err?.code === 'WORKTREE_MISSING') {
    throw new PipelineError(err.message || 'The worktree directory is missing', 409);
  }
  throw err;
}

/**
 * @param {object} deps
 * @param {object} deps.agentStore
 * @param {object} deps.workflowStore
 * @param {object} deps.settingsStore
 * @param {object} deps.runStore
 * @param {(name: string) => object|null|undefined} deps.findProject
 * @param {{ start: (runId: string) => unknown }} [deps.engine]
 * @param {(run: object, otherOpenRuns: object[]) => Promise<{ closed: string[], notClosed: string[] }>} deps.closeRunTerminals
 *   closes the terminals a run used (see pipelines/run-terminals.js)
 * @param {typeof defaultPreflight} [deps.preflight]
 * @param {typeof defaultPlanNames} [deps.planNames]
 * @param {typeof defaultResolveHomeRepoPath} [deps.resolveHomeRepoPath]
 * @param {typeof defaultExecFile} [deps.execFile]
 * @param {(path: string) => Promise<string>} [deps.realpath]
 * @param {(fn: Function) => void} [deps.scheduleStart] — defaults to setImmediate
 * @param {string} [deps.attachmentStagingRoot] — private directory for multipart attachment staging
 * @param {typeof defaultPublishAttachments} [deps.publishAttachments]
 * @param {typeof defaultRemoveManagedAttachments} [deps.removeManagedAttachments]
 * @param {typeof defaultCreateWorktree} [deps.createWorktree] — creates an attached selector-free run's checkout
 * @param {typeof defaultRemoveWorktree} [deps.removeWorktree] — removes that checkout when its reservation is closed
 */

/** How many of Main's uncommitted paths a run plan lists; the rest are counted. */
const UNCOMMITTED_LISTED = 50;

const commits = count => `${count} commit${count === 1 ? '' : 's'}`;

/** What to do when the progress file is on the upstream of the branch the run would start from, and not at HEAD. */
function upstreamAdvice({ file, branch, upstream, ahead, behind }, single) {
  const subject = single ? 'It' : file;
  return ahead > 0
    ? `${subject} is on ${upstream}, which ${branch} has diverged from (${commits(ahead)} ahead, ${behind} behind): merge or rebase ${upstream} into ${branch}, then start the run again.`
    : `${subject} is on ${upstream}, which ${branch} is ${commits(behind)} behind: pull ${upstream} into ${branch}, then start the run again.`;
}

export function createPipelinesRouter(deps) {
  const {
    db = null,
    agentStore,
    namingStore,
    roleStore,
    workflowStore,
    settingsStore,
    runStore,
    requestStore,
    decisionStore,
    noteStore,
    phaseRoundStore,
    reviewStore,
    answerStore,
    teamStore,
    templateStore,
    stepPresetStore,
    taskStore,
    taskService,
    findProject,
    engine,
    closeRunTerminals,
    preflight = defaultPreflight,
    planNames = defaultPlanNames,
    resolveHomeRepoPath = defaultResolveHomeRepoPath,
    listWorktrees = defaultListWorktrees,
    resolveHostTools = null,
    syncLocation = syncProjectLocation,
    readWorktreeChanges = defaultReadWorktreeChanges,
    execFile = defaultExecFile,
    realpath,
    scheduleStart = setImmediate,
    progressReader = createRunProgressReader(),
    attachmentStagingRoot = path.join(os.tmpdir(), 'codedeck-pipeline-attachments'),
    publishAttachments = defaultPublishAttachments,
    removeManagedAttachments = defaultRemoveManagedAttachments,
    createWorktree = defaultCreateWorktree,
    removeWorktree = defaultRemoveWorktree,
    // Why an agent must not be started on a host, or null: the owner can switch some agents off.
    launchRefusal = async () => null,
    taskDriverOwns = () => false,
    developmentPolicy,
    // What this release attests about the Adaptive workflow; read on each request.
    adaptiveSafeguards = releaseSafeguards(),
  } = deps ?? {};

  if (!agentStore) throw new Error('pipelines router: agentStore is required');
  // Where a run may work and read, for a run in a place that already exists. Built when first asked for, after the dependencies are checked.
  let readRunPlaces = null;
  const runPlaces = (run, options) => {
    readRunPlaces ??= createRunPlaces({ taskStore, findProject, execFile, resolveHostTools, resolveHomeRepoPath });
    return readRunPlaces(run, options);
  };
  if (!workflowStore) throw new Error('pipelines router: workflowStore is required');
  if (!settingsStore) throw new Error('pipelines router: settingsStore is required');
  if (!runStore) throw new Error('pipelines router: runStore is required');
  if (!decisionStore) throw new Error('pipelines router: decisionStore is required');
  if (!noteStore) throw new Error('pipelines router: noteStore is required');
  if (typeof reviewStore?.list !== 'function') throw new Error('pipelines router: reviewStore is required');
  if (typeof answerStore?.list !== 'function') throw new Error('pipelines router: answerStore is required');
  if (typeof templateStore?.list !== 'function') throw new Error('pipelines router: templateStore is required');
  if (typeof stepPresetStore?.list !== 'function') throw new Error('pipelines router: stepPresetStore is required');
  if (typeof teamStore?.list !== 'function') throw new Error('pipelines router: teamStore is required');
  if (typeof roleStore?.list !== 'function') throw new Error('pipelines router: roleStore is required');
  if (typeof taskStore?.get !== 'function') throw new Error('pipelines router: taskStore is required');
  if (typeof taskService?.plan !== 'function' || typeof taskService?.createPlanned !== 'function') throw new Error('pipelines router: taskService is required');
  if (['get', 'reserve', 'setTaskId', 'release', 'assertMatchingParams', 'assignRunId', 'setPlacement', 'transition', 'getByRunId', 'listUnpublished'].some(method => typeof requestStore?.[method] !== 'function')) {
    throw new Error('pipelines router: requestStore is required');
  }
  if (typeof launchRefusal !== 'function') throw new Error('pipelines router: launchRefusal must be a function');
  if (developmentPolicy !== undefined) {
    for (const method of ['select', 'checkRoot', 'owns']) {
      if (typeof developmentPolicy?.[method] !== 'function') throw new Error(`pipelines router: developmentPolicy.${method} must be a function`);
    }
  }
  if (typeof closeRunTerminals !== 'function') throw new Error('pipelines router: closeRunTerminals must be a function');
  if (typeof findProject !== 'function') throw new Error('pipelines router: findProject must be a function');

  const asRunView = createRunViewBuilder({ runStore, taskStore, workflowStore, decisionStore, noteStore, phaseRoundStore, progressReader, resolveHostTools, ...(developmentPolicy && { ownsDevelopment: developmentPolicy.owns }) });

  const router = express.Router();
  const route = fn => (req, res, next) => Promise.resolve().then(() => fn(req, res)).catch(next);

  router.use(BASE, (req, res, next) => {
    req.pipelinesTraceId = randomUUID();
    res.set('X-Trace-Id', req.pipelinesTraceId);
    next();
  });
  router.use(BASE, express.json({ limit: '512kb' }));

  if (deps.teamScoring) {
    mountTeamScoring({ router, service: deps.teamScoring, route, parseCollectionQuery, fieldError, PipelineError });
  }
  if (deps.improvements) {
    mountImprovements({ router, queryFor, links: deps.links, service: deps.improvements, teamScoring: deps.teamScoring, route, parseCollectionQuery, fieldError, PipelineError });
  }

  // --- Agents ---

  router.get(`${BASE}/agents`, route((req, res) => {
    const query = parseCollectionQuery(req.query, {
      sortFields: AGENT_SORT,
      defaultSort: 'name,asc',
      filters: [{
        name: 'name',
        parse: value => {
          if (!isText(value)) throw fieldError('name', 'A name filter is required');
          return value;
        },
      }],
    });
    let records = agentStore.list();
    if (query.filters.name !== undefined) {
      records = records.filter(record => record.name === query.filters.name);
    }
    res.json(paginate(records, query));
  }));

  router.post(`${BASE}/agents`, route((req, res) => {
    const errors = validateAgentBody(req.body, { revisionRequired: false });
    if (errors.length) throw fieldErrors(errors);
    try {
      const created = agentStore.create(req.body);
      res.status(201).json(created);
    } catch (err) {
      mapMutationError(err, 'Agent');
    }
  }));

  router.get(`${BASE}/agents/:id`, route((req, res) => {
    if (!isUuid(req.params.id)) throw new PipelineError('Agent not found', 404);
    const agent = agentStore.get(req.params.id);
    if (!agent) throw new PipelineError('Agent not found', 404);
    res.json(agent);
  }));

  // Efforts are chosen where an agent is used, so an edit must not leave one the new command cannot launch.
  function effortsBrokenBy(agentId, launchCommand) {
    const unsupported = effort => effort != null && launchCommandAtEffort(launchCommand, effort).errors.length > 0;
    const broken = [];
    for (const team of teamStore.list()) {
      for (const member of team.members) {
        if (member.agentId === agentId && unsupported(member.effort)) broken.push(`${team.name} · ${member.role} · ${member.effort}`);
        if (member.fallbackAgentId === agentId && unsupported(member.fallbackEffort)) {
          broken.push(`${team.name} · ${member.role} fallback · ${member.fallbackEffort}`);
        }
      }
    }
    const settings = settingsStore.get();
    if (settings.setupAgentId === agentId && unsupported(settings.setupEffort)) broken.push(`Setup · ${settings.setupEffort}`);
    return broken;
  }

  function selectedAgentBrokenBy(agentId, launchCommand) {
    const selected = parseLaunchCommand(launchCommand);
    const broken = [];
    for (const [label, choice, reviewer] of [
      ['Session naming', namingStore?.storedSelection?.(), false],
      ['Workflow reviewer', deps.improvements?.storedSelection?.(), true],
    ]) {
      if (choice?.agentId !== agentId) continue;
      let reason = null;
      if (!selected) reason = 'this is a custom command';
      else if (!defaultNamingProviders.some(profile => profile.id === selected.provider)) reason = 'this provider has no naming profile';
      else if (reviewer && !['claude', 'codex'].includes(selected.provider)) reason = 'background review requires a Claude or Codex agent';
      else if (choice.effort !== null && !AGENT_PRESETS.find(preset => preset.id === selected.provider)?.efforts.includes(choice.effort)) reason = `effort ${choice.effort} is not offered by this provider`;
      if (reason) broken.push({ field: 'launchCommand', message: `${label} uses this agent; ${reason}. Change that setting first` });
    }
    return broken;
  }

  router.put(`${BASE}/agents/:id`, route((req, res) => {
    if (!isUuid(req.params.id)) throw new PipelineError('Agent not found', 404);
    const errors = validateAgentBody(req.body, { revisionRequired: true });
    if (errors.length) throw fieldErrors(errors);
    const broken = effortsBrokenBy(req.params.id, req.body.launchCommand);
    if (broken.length) {
      throw new PipelineError('This command does not offer an effort chosen for this agent', 409,
        broken.map(where => ({ field: 'launchCommand', message: `${where} is not offered by this command; change that effort first` })));
    }
    const selectedBroken = selectedAgentBrokenBy(req.params.id, req.body.launchCommand);
    if (selectedBroken.length) throw new PipelineError('This command would break an agent selection', 409, selectedBroken);
    try {
      res.json(agentStore.update(req.params.id, req.body));
    } catch (err) {
      mapMutationError(err, 'Agent');
    }
  }));

  router.delete(`${BASE}/agents/:id`, route((req, res) => {
    if (!isUuid(req.params.id)) throw new PipelineError('Agent not found', 404);
    const agent = agentStore.get(req.params.id);
    if (!agent) throw new PipelineError('Agent not found', 404);
    const settings = settingsStore.get();
    if (settings.setupAgentId === agent.id) {
      throw new PipelineError('Cannot delete the current setup agent', 409);
    }
    if (namingStore?.storedSelection?.()?.agentId === agent.id) {
      throw new PipelineError('Cannot delete the agent used for session naming', 409);
    }
    if (deps.improvements?.storedSelection?.()?.agentId === agent.id) {
      throw new PipelineError('Cannot delete the agent used as the workflow reviewer', 409);
    }
    if (teamStore.list().some(team => team.members.some(member => member.agentId === agent.id || member.fallbackAgentId === agent.id))) {
      throw new PipelineError('Cannot delete an agent used by a team', 409);
    }
    agentStore.remove(agent.id);
    res.status(204).end();
  }));

  // --- Workflows ---

  // The API view of a workflow's source (§4.4): read-only metadata the client shows but never sends.
  function workflowSourceView(record) {
    const { kind, id, version, updatedAt } = record.source;
    let latestVersion = null;
    let shipped = null;
    if (kind === 'builtin') {
      const template = builtinOffer(adaptiveSafeguards).templates.find(item => item.id === id);
      shipped = template !== undefined;
      latestVersion = template?.version ?? null;
    }
    return {
      kind,
      id,
      version,
      latestVersion,
      updateAvailable: kind === 'builtin' && latestVersion !== null && version !== null && latestVersion > version,
      updatedToVersionAt: updatedAt,
      shipped,
    };
  }

  function workflowView(record) {
    const { source, ...rest } = record;
    void source;
    return { ...rest, source: workflowSourceView(record) };
  }

  // Roles of a package file no team on this install gives an agent to yet.
  function missingPackageRoles(workflow) {
    const covered = new Set();
    for (const team of teamStore.list()) {
      for (const member of team.members ?? []) {
        if (typeof member?.role === 'string' && member.role.trim()) covered.add(member.role.trim().toLowerCase());
      }
    }
    const missing = [];
    const seen = new Set();
    for (const node of workflow.nodes) {
      const role = typeof node?.role === 'string' ? node.role.trim() : '';
      if (!role || seen.has(role.toLowerCase())) continue;
      seen.add(role.toLowerCase());
      if (!covered.has(role.toLowerCase())) missing.push(role);
    }
    return missing;
  }

  // Roles named in a package file that do not yet exist in the install's structured role catalog.
  function newPackageRoles(workflow) {
    return requiredWorkflowRoles(workflow.nodes).filter(role => !roleStore.findByName(role));
  }

  function ensureWorkflowRoles(nodes) {
    return nodes.map(node => {
      const ensured = roleStore.ensureRole(node.role);
      return { ...node, role: ensured.name };
    });
  }

  function requirePackage(body) {
    if (body === null || typeof body !== 'object' || Array.isArray(body)) {
      throw fieldError('body', 'A JSON object with a package is required');
    }
    for (const key of Object.keys(body)) {
      if (!['package', 'target'].includes(key)) throw fieldError(key, 'Unknown field');
    }
    const pkg = body.package ?? null;
    if (pkg === null || typeof pkg !== 'object' || Array.isArray(pkg)) {
      throw fieldErrors([{ field: 'package', message: 'A workflow package object is required' }]);
    }
    const errors = validatePackage(pkg);
    if (errors.length) {
      throw fieldErrors(errors.map(error => ({ field: `package.${error.field}`, message: error.message })));
    }
    return pkg;
  }

  function sameDefinition(record, definition) {
    return JSON.stringify(canonicalDefinition(record)) === JSON.stringify(canonicalDefinition(definition));
  }

  // Prefill "<name> (imported)", then " (imported) 2"… until free; the owner can still edit it.
  function suggestedImportName(name, taken) {
    const suffix = ' (imported)';
    const stem = name.slice(0, 64 - suffix.length).trimEnd() || 'Workflow';
    const base = `${stem}${suffix}`;
    if (!taken.has(base.toLowerCase())) return base;
    for (let number = 2; number < 1000; number += 1) {
      const numbered = ` ${number}`;
      const candidate = `${base.slice(0, 64 - numbered.length)}${numbered}`;
      if (!taken.has(candidate.toLowerCase())) return candidate;
    }
    throw new PipelineError('Could not choose a unique import name', 409);
  }

  function previewImportTarget(pkg) {
    const workflows = workflowStore.list();
    const linked = workflows.find(item => item.source.kind === 'imported' && item.source.id === pkg.source.id);
    const sameName = workflows.find(item => item.name.trim().toLowerCase() === pkg.workflow.name.trim().toLowerCase());
    if (!linked && !sameName) return { mode: 'new' };
    if (!linked) {
      const taken = new Set(workflows.map(item => item.name.trim().toLowerCase()));
      return {
        mode: 'name-clash',
        workflowId: sameName.id,
        revision: sameName.revision,
        suggestedName: suggestedImportName(pkg.workflow.name, taken),
      };
    }
    if (pkg.source.version > linked.source.version) {
      return { mode: 'update', workflowId: linked.id, revision: linked.revision, fromVersion: linked.source.version };
    }
    if (pkg.source.version === linked.source.version && sameDefinition(linked, pkg.workflow)) {
      return { mode: 'up-to-date', workflowId: linked.id };
    }
    throw new PipelineError(
      `This file is version ${pkg.source.version}; ${linked.name} already took version ${linked.source.version} from it.`,
      409,
    );
  }

  router.get(`${BASE}/workflows`, route((req, res) => {
    const query = parseCollectionQuery(req.query, {
      sortFields: WORKFLOW_SORT,
      defaultSort: 'name,asc',
      filters: [{
        name: 'name',
        parse: value => {
          if (!isText(value)) throw fieldError('name', 'A name filter is required');
          return value;
        },
      }],
    });
    let records = workflowStore.list();
    if (query.filters.name !== undefined) {
      records = records.filter(record => record.name === query.filters.name);
    }
    const page = paginate(records, query);
    res.json({ ...page, data: page.data.map(workflowView) });
  }));

  router.post(`${BASE}/workflows`, route((req, res) => {
    const errors = validateWorkflowBody(req.body, { revisionRequired: false });
    if (errors.length) throw fieldErrors(errors);
    const nodes = resolveExistingRoles(roleStore, req.body.nodes, 'nodes');
    try {
      const created = workflowStore.create({ ...req.body, nodes });
      res.status(201).json(workflowView(created));
    } catch (err) {
      mapMutationError(err, 'Workflow');
    }
  }));

  router.get(`${BASE}/workflows/:id`, route((req, res) => {
    if (!isUuid(req.params.id)) throw new PipelineError('Workflow not found', 404);
    const workflow = workflowStore.get(req.params.id);
    if (!workflow) throw new PipelineError('Workflow not found', 404);
    res.json(workflowView(workflow));
  }));

  router.get(`${BASE}/workflows/:id/export`, route((req, res) => {
    if (!isUuid(req.params.id)) throw new PipelineError('Workflow not found', 404);
    const workflow = workflowStore.get(req.params.id);
    if (!workflow) throw new PipelineError('Workflow not found', 404);
    const roleLess = workflow.nodes.filter(node => !node.role || !node.role.trim()).map(node => node.name);
    if (roleLess.length) {
      throw new PipelineError(`Give every step a role before exporting: ${roleLess.join(', ')}.`, 409);
    }
    res.set('Content-Disposition', `attachment; filename="${packageFileName(workflow.name)}"`);
    res.json(buildPackage(workflow));
  }));

  router.post(`${BASE}/workflow-imports/previews`, route((req, res) => {
    if (req.body !== null && typeof req.body === 'object' && !Array.isArray(req.body)) {
      for (const key of Object.keys(req.body)) {
        if (key !== 'package') throw fieldError(key, 'Unknown field');
      }
    }
    const pkg = requirePackage(req.body);
    res.json({
      target: previewImportTarget(pkg),
      workflow: pkg.workflow,
      // The per-change comparison of §6.2 arrives with updates in Phase 3; a new file has nothing to compare.
      changes: [],
      missingRoles: missingPackageRoles(pkg.workflow),
      newRoles: newPackageRoles(pkg.workflow),
    });
  }));

  router.post(`${BASE}/workflow-imports`, route((req, res) => {
    if (req.body !== null && typeof req.body === 'object' && !Array.isArray(req.body)) {
      for (const key of Object.keys(req.body)) {
        if (!['package', 'target'].includes(key)) throw fieldError(key, 'Unknown field');
      }
    }
    const pkg = requirePackage(req.body);
    const target = req.body.target ?? null;
    if (target === null || typeof target !== 'object' || Array.isArray(target)) {
      throw fieldError('target', 'A target object with a mode is required');
    }
    // Spec §7: a malformed choice is a 400 naming target.mode, not a 409.
    // Mode is checked before the Phase-1 key allowlist so a Spec-shaped replace/update
    // body (workflowId, revision, take) still gets the Phase-3 "not offered" 409.
    if (typeof target.mode !== 'string' || !['new', 'replace', 'update'].includes(target.mode)) {
      throw fieldError('target.mode', 'Use one of new, replace or update');
    }
    // Update and replace modes arrive with the §6 comparison in Phase 3.
    if (target.mode !== 'new') {
      throw new PipelineError(`Importing with mode "${target.mode}" is not offered in this release.`, 409);
    }
    for (const key of Object.keys(target)) {
      if (!['mode', 'name'].includes(key)) throw fieldError(`target.${key}`, 'Unknown field');
    }
    let name = pkg.workflow.name;
    if (target.name !== undefined) {
      if (typeof target.name !== 'string') throw fieldError('target.name', 'Use a workflow name');
      const trimmed = target.name.trim();
      const nameError = validateWorkflowBody({ ...pkg.workflow, name: trimmed }, { template: true })
        .find(error => error.field === 'name');
      if (nameError) throw fieldError('target.name', nameError.message);
      name = trimmed;
    }
    const clash = workflowStore.list().find(item => item.name.trim().toLowerCase() === name.trim().toLowerCase());
    if (clash) throw new PipelineError('A workflow with this name already exists', 409);
    try {
      const nodes = ensureWorkflowRoles(pkg.workflow.nodes);
      const created = workflowStore.create(
        { ...pkg.workflow, name, nodes },
        { source: { kind: 'imported', id: pkg.source.id, version: pkg.source.version, base: { ...pkg.workflow, nodes }, updatedAt: null } },
      );
      res.status(201).json(workflowView(created));
    } catch (err) {
      mapMutationError(err, 'Workflow');
    }
  }));

  router.put(`${BASE}/workflows/:id`, route((req, res) => {
    if (!isUuid(req.params.id)) throw new PipelineError('Workflow not found', 404);
    const errors = validateWorkflowBody(req.body, { revisionRequired: true });
    if (errors.length) throw fieldErrors(errors);
    const nodes = resolveExistingRoles(roleStore, req.body.nodes, 'nodes');
    try {
      res.json(workflowView(workflowStore.update(req.params.id, { ...req.body, nodes })));
    } catch (err) {
      mapMutationError(err, 'Workflow');
    }
  }));

  router.delete(`${BASE}/workflows/:id`, route((req, res) => {
    if (!isUuid(req.params.id)) throw new PipelineError('Workflow not found', 404);
    const workflow = workflowStore.get(req.params.id);
    if (!workflow) throw new PipelineError('Workflow not found', 404);
    workflowStore.remove(workflow.id);
    res.status(204).end();
  }));

  // --- Built-in workflows (§5.3) ---

  const BUILTIN_SORT = ['name'];
  const BUILTIN_STATUS = ['new', 'linked', 'dismissed'];

  const updatePath = BASE + '/workflows/:id/builtin-update';
  function builtinPreview(req) {
    const id = req.params.id;
    const saved = isUuid(id) && workflowStore.get(id);
    if (!saved) throw new PipelineError('Workflow not found', 404);
    const { source, revision } = saved;
    const template = builtinOffer(adaptiveSafeguards).templates.find((t) => t.id === source.id);
    if (source.kind !== 'builtin' || !template || template.version <= source.version)
      throw new PipelineError('No newer built-in version. Refresh workflows.', 409);
    // A renamed workflow keeps its display name. Compare every other canonical field.
    const fields = (value) => ({ ...canonicalDefinition(value), name: saved.name });
    const installed = fields(saved);
    const target = fields(builtinTemplateDefinition(template));
    const conflict = !source.base
      ? 'No saved baseline. Review your copy manually.'
      : JSON.stringify(installed) !== JSON.stringify(fields(source.base))
        ? 'This copy was edited. Review the differences and keep your custom settings.'
        : null;
    const changes = [];
    function compare(field, before, after) {
      if (before === after) return;
      if (before && after && typeof before === 'object' && typeof after === 'object') {
        for (const key of new Set([...Object.keys(before), ...Object.keys(after)]))
          compare(field ? field + '.' + key : key, before[key], after[key]);
        return;
      }
      const display = (v) => (v === undefined ? '(absent)' : typeof v === 'string' ? v : JSON.stringify(v));
      changes.push({ field, before: display(before), after: display(after) });
    }
    compare('', installed, target);
    const version = template.version;
    const digest = createHash('sha256')
      .update(JSON.stringify([id, revision, source, installed, target, version]))
      .digest('hex');
    return { template, preview: { revision, version, digest, conflict, changes } };
  }
  router.get(
    updatePath,
    route((req, res) => {
      if (Object.keys(req.query).length) throw fieldError('query', 'No query parameters expected');
      res.json(builtinPreview(req).preview);
    }),
  );
  router.post(
    updatePath,
    route((req, res) => {
      if (!req.get('Origin') || req.get('Sec-Fetch-Site') !== 'same-origin')
        throw new PipelineError('Review this update in the owner browser.', 403);
      const errors = [];
      if (Object.keys(req.query).length)
        errors.push({ field: 'query', message: 'No query parameters expected' });
      if (typeof req.body?.digest !== 'string' || !/^[a-f0-9]{64}$/.test(req.body.digest))
        errors.push({ field: 'digest', message: 'Supply the reviewed update digest' });
      if (Object.keys(req.body ?? {}).some((key) => key !== 'digest'))
        errors.push({ field: 'body', message: 'Unexpected update fields' });
      if (errors.length) throw fieldErrors(errors);
      const { template, preview } = builtinPreview(req);
      if (preview.conflict || req.body.digest !== preview.digest)
        throw new PipelineError('Workflow changed. Review the update again.', 409);
      const { updated } = workflowStore.applyBuiltinUpdates({
        templates: [template],
        expected: { id: req.params.id, revision: preview.revision },
      });
      if (updated.length !== 1)
        throw new PipelineError('Workflow update could not be applied. Refresh workflows.', 409);
      res.json({ revision: preview.revision + 1, version: preview.version });
    }),
  );

  function requireOffered(id) {
    const { templates, missing } = builtinOffer(adaptiveSafeguards);
    const template = templates.find(item => item.id === id);
    if (template) return template;
    if (id === ADAPTIVE_TEMPLATE.id) {
      throw new PipelineError(`${ADAPTIVE_TEMPLATE.name} is not offered yet. Missing safeguards: ${missing.join(', ')}`, 409);
    }
    throw new PipelineError('Built-in workflow not found', 404);
  }

  function builtinLinkage() {
    const linkedByTemplate = new Map();
    for (const workflow of workflowStore.list()) {
      if (workflow.source.kind === 'builtin' && workflow.source.id) {
        linkedByTemplate.set(workflow.source.id, workflow.id);
      }
    }
    const dismissed = new Set(workflowStore.builtinDismissals().map(row => row.templateId));
    return { linkedByTemplate, dismissed };
  }

  router.get(`${BASE}/builtin-workflows`, route((req, res) => {
    const query = parseCollectionQuery(req.query, {
      sortFields: BUILTIN_SORT,
      defaultSort: 'name,asc',
      filters: [{
        name: 'status',
        parse: value => {
          if (!BUILTIN_STATUS.includes(value)) throw fieldError('status', 'Use one of new, linked or dismissed');
          return value;
        },
      }],
    });
    const { linkedByTemplate, dismissed } = builtinLinkage();
    let rows = builtinOffer(adaptiveSafeguards).templates.map(template => ({
      id: template.id,
      name: template.name,
      kind: template.kind,
      description: template.description,
      version: template.version,
      status: linkedByTemplate.has(template.id) ? 'linked' : dismissed.has(template.id) ? 'dismissed' : 'new',
      workflowId: linkedByTemplate.get(template.id) ?? null,
    }));
    if (query.filters.status !== undefined) {
      rows = rows.filter(row => row.status === query.filters.status);
    }
    res.json(paginate(rows, query));
  }));

  router.post(`${BASE}/builtin-workflows/:id/additions`, route((req, res) => {
    const template = requireOffered(req.params.id);
    const linked = workflowStore.list().find(workflow => workflow.source.kind === 'builtin' && workflow.source.id === template.id);
    if (linked) {
      throw new PipelineError(`"${linked.name}" is already linked to the built-in ${template.name}`, 409);
    }
    const clash = workflowStore.list().find(workflow => workflow.name.trim().toLowerCase() === template.name.trim().toLowerCase());
    if (clash) {
      throw new PipelineError(`A workflow with this name already exists: ${clash.name}`, 409);
    }
    try {
      const definition = builtinTemplateDefinition(template);
      const nodes = ensureWorkflowRoles(definition.nodes);
      const created = workflowStore.create({ ...definition, nodes }, {
        source: { kind: 'builtin', id: template.id, version: template.version, base: { ...definition, nodes }, updatedAt: null },
      });
      // Adding a dismissed built-in links it again and lifts the dismissal (§4.2).
      workflowStore.undismissBuiltinTemplate(template.id);
      res.status(201).json(workflowView(created));
    } catch (err) {
      mapMutationError(err, 'Workflow');
    }
  }));

  router.post(`${BASE}/builtin-workflows/:id/dismissals`, route((req, res) => {
    const template = requireOffered(req.params.id);
    const linked = workflowStore.list().find(workflow => workflow.source.kind === 'builtin' && workflow.source.id === template.id);
    if (linked) {
      throw new PipelineError(`"${linked.name}" is already linked to the built-in ${template.name}`, 409);
    }
    workflowStore.dismissBuiltinTemplate(template.id);
    res.status(204).end();
  }));

  // --- Structured Roles ---

  function roleUsageParts(roleName) {
    const key = roleName.trim().toLowerCase();
    const parts = [];
    const workflows = workflowStore.list().filter(w => w.nodes.some(n => n.role.toLowerCase() === key)).length;
    if (workflows) parts.push(`${workflows} ${workflows === 1 ? 'workflow' : 'workflows'}`);
    const teams = teamStore.list().filter(t => t.members.some(m => m.role.toLowerCase() === key)).length;
    if (teams) parts.push(`${teams} ${teams === 1 ? 'team' : 'teams'}`);
    const templates = templateStore.list().filter(t => t.nodes.some(n => n.role.toLowerCase() === key)).length;
    if (templates) parts.push(`${templates} ${templates === 1 ? 'template' : 'templates'}`);
    const presets = stepPresetStore.list().filter(p => p.role.toLowerCase() === key).length;
    if (presets) parts.push(`${presets} ${presets === 1 ? 'saved step' : 'saved steps'}`);
    return parts;
  }

  router.get(`${BASE}/roles`, route((req, res) => {
    const query = parseCollectionQuery(req.query, {
      sortFields: WORKFLOW_SORT,
      defaultSort: 'name,asc',
      filters: [{
        name: 'name',
        parse: value => {
          if (!isText(value)) throw fieldError('name', 'A name filter is required');
          return value;
        },
      }],
    });
    const records = roleStore.list().filter(record => Object.entries(query.filters).every(([field, value]) => record[field] === value));
    res.json(paginate(records, query));
  }));

  router.post(`${BASE}/roles`, route((req, res) => {
    const errors = validateRoleBody(req.body, { revisionRequired: false });
    if (errors.length) throw fieldErrors(errors);
    try { res.status(201).json(roleStore.create(req.body)); }
    catch (err) { mapMutationError(err, 'Role'); }
  }));

  router.get(`${BASE}/roles/:id`, route((req, res) => {
    const record = isUuid(req.params.id) ? roleStore.get(req.params.id) : null;
    if (!record) throw new PipelineError('Role not found', 404);
    res.json(record);
  }));

  router.put(`${BASE}/roles/:id`, route((req, res) => {
    if (!isUuid(req.params.id)) throw new PipelineError('Role not found', 404);
    const errors = validateRoleBody(req.body, { revisionRequired: true });
    if (errors.length) throw fieldErrors(errors);
    const current = roleStore.get(req.params.id);
    if (!current) throw new PipelineError('Role not found', 404);
    try {
      const applyUpdate = () => {
        const updated = roleStore.update(req.params.id, req.body);
        if (db && current.name !== updated.name) {
          renameRoleEverywhere(db, current.name, updated.name);
        }
        return updated;
      };
      res.json(db ? db.transaction(applyUpdate)() : applyUpdate());
    } catch (err) {
      mapMutationError(err, 'Role');
    }
  }));

  router.delete(`${BASE}/roles/:id`, route((req, res) => {
    const record = isUuid(req.params.id) ? roleStore.get(req.params.id) : null;
    if (!record) throw new PipelineError('Role not found', 404);
    const usedBy = roleUsageParts(record.name);
    if (usedBy.length) {
      throw new PipelineError(`Cannot delete role "${record.name}" while it is used by ${usedBy.join(', ')}`, 409);
    }
    roleStore.remove(record.id);
    res.status(204).end();
  }));

  // Team, template and step definitions share revision-checked library operations.

  function mountLibrary(segment, store, entity, validate, filters = [], prepare = body => body) {
    const notFound = () => new PipelineError(`${entity} not found`, 404);
    router.get(`${BASE}/${segment}`, route((req, res) => {
      const query = parseCollectionQuery(req.query, { sortFields: WORKFLOW_SORT, defaultSort: 'name,asc', filters });
      const records = store.list().filter(record => Object.entries(query.filters).every(([field, value]) => record[field] === value));
      res.json(paginate(records, query));
    }));
    router.post(`${BASE}/${segment}`, route((req, res) => {
      const errors = validate(req.body, { revisionRequired: false });
      if (errors.length) throw fieldErrors(errors);
      const prepared = prepare(req.body);
      try { res.status(201).json(store.create(prepared)); }
      catch (err) { mapMutationError(err, entity); }
    }));
    router.get(`${BASE}/${segment}/:id`, route((req, res) => {
      const record = isUuid(req.params.id) ? store.get(req.params.id) : null;
      if (!record) throw notFound();
      res.json(record);
    }));
    router.put(`${BASE}/${segment}/:id`, route((req, res) => {
      if (!isUuid(req.params.id)) throw notFound();
      const errors = validate(req.body, { revisionRequired: true, id: req.params.id });
      if (errors.length) throw fieldErrors(errors);
      const prepared = prepare(req.body);
      try { res.json(store.update(req.params.id, prepared)); }
      catch (err) { mapMutationError(err, entity); }
    }));
    router.delete(`${BASE}/${segment}/:id`, route((req, res) => {
      const record = isUuid(req.params.id) ? store.get(req.params.id) : null;
      if (!record) throw notFound();
      store.remove(record.id);
      res.status(204).end();
    }));
  }
  mountLibrary('teams', teamStore, 'Team', (body, options) => {
    const existing = options.id ? teamStore.get(options.id) : null;
    const current = existing && existing.revision === body?.revision ? existing : null;
    const errors = validateTeamBody(body, { ...options, current });
    if (Array.isArray(body?.members)) body.members.forEach((member, index) => {
      if (typeof member?.role === 'string' && member.role.trim()
        && !errors.some(error => error.field === `members[${index}].role`)
        && !roleStore.findByName(member.role)) {
        errors.push({ field: `members[${index}].role`, message: 'Choose an existing role' });
      }
      const fallbackAgentId = typeof member?.role === 'string'
        ? teamMemberFallbackId(member, current?.members)
        : member?.fallbackAgentId;
      for (const [id, idKey, effortKey] of [
        [member?.agentId, 'agentId', 'effort'],
        [fallbackAgentId, 'fallbackAgentId', 'fallbackEffort'],
      ]) {
        const idField = `members[${index}].${idKey}`;
        if (!isUuid(id) || errors.some(error => error.field === idField)) continue;
        const agent = agentStore.get(id);
        if (!agent) {
          errors.push({ field: idField, message: 'Choose an existing agent' });
          continue;
        }
        const field = `members[${index}].${effortKey}`;
        const effort = teamMemberEffort(member, effortKey, current?.members);
        if (effort == null || errors.some(error => error.field === field)) continue;
        const { errors: effortErrors } = launchCommandAtEffort(agent.launchCommand, effort);
        if (effortErrors.length) errors.push({ field, message: effortErrors[0].message });
      }
    });
    return errors;
  }, [{ name: 'name', parse: value => {
    if (!isText(value)) throw fieldError('name', 'A name filter is required');
    return value;
  } }], body => ({ ...body, members: resolveExistingRoles(roleStore, body.members, 'members') }));
  mountLibrary('templates', templateStore, 'Template',
    (body, options) => validateWorkflowBody(body, { ...options, template: true }),
    [],
    body => ({ ...body, nodes: resolveExistingRoles(roleStore, body.nodes, 'nodes') }),
  );
  mountLibrary('step-presets', stepPresetStore, 'Saved step',
    validateStepPresetBody,
    [],
    body => ({ ...body, role: resolveExistingRoleField(roleStore, body.role) }),
  );

  // --- What a step's agent is sent, for a workflow that may not be saved yet ---
  // Built with the same functions a run uses. What only a real run knows is shown as a
  // placeholder: the task's folder, the run notes folder and the pass identifier.
  const PREVIEW = { worktreePath: '/path/to/the/task', notesDir: '.codedeck/runs/00000000', identifier: '<pass identifier>' };

  router.post(`${BASE}/prompt-previews`, route((req, res) => {
    const body = req.body;
    if (body === null || typeof body !== 'object' || Array.isArray(body)) throw fieldError('body', 'A JSON object is required');
    const unknown = Object.keys(body).filter(field => !['workflow', 'nodeIndex', 'input'].includes(field));
    if (unknown.length) throw fieldErrors(unknown.map(field => ({ field, message: 'Unknown field' })));
    const errors = validateWorkflowBody(body.workflow, { template: true }).map(error => ({ field: `workflow.${error.field}`, message: error.message }));
    if (typeof body.input !== 'string' || body.input.length > 4096 || /[\x00-\x1f\x7f]/.test(body.input)) {
      errors.push({ field: 'input', message: 'Use 0–4096 characters on one line without control characters' });
    }
    const nodes = Array.isArray(body.workflow?.nodes) ? body.workflow.nodes : [];
    if (!Number.isInteger(body.nodeIndex) || body.nodeIndex < 0 || body.nodeIndex >= Math.max(nodes.length, 1)) {
      errors.push({ field: 'nodeIndex', message: 'Use the position of one of the workflow nodes, counting from 0' });
    }
    if (errors.length) throw fieldErrors(errors);

    const previewSettings = settingsStore.get();
    // A draft may leave the progress file out: it then has none. An empty example input keeps the placeholder.
    const progressTemplate = typeof body.workflow.progressFile === 'string' ? body.workflow.progressFile.trim() : null;
    const progressFile = progressTemplate === null ? null : composePrompt(progressTemplate, body.input === '' ? '{input}' : body.input);
    if (progressFile !== null && progressFile.length > 512) {
      throw fieldErrors([{ field: 'input', message: 'With this input the progress file path is longer than 512 characters' }]);
    }
    const definition = {
      agentsDecide: body.workflow.agentsDecide,
      progressFile,
      notesDir: PREVIEW.notesDir,
      steps: nodes.map((node, index) => ({
        kind: 'node',
        name: node.name.trim(),
        role: node.role,
        prompt: node.prompt,
        // The note path helper wants every step to name its agent; the name is not part of what is sent.
        agent: { name: 'not chosen yet' },
        readOnly: node.readOnly === true,
        askOwner: node.askOwner === true,
        repeat: node.repeat.mode === 'loop_back' ? { mode: 'loop_back', toStepIndex: loopTargetIndex(nodes, index), ...loopSettings(node.repeat, previewSettings, index) } : node.repeat,
      })),
    };
    const node = nodes[body.nodeIndex];
    // An empty example input leaves the placeholder visible instead of an empty gap.
    const command = composePrompt(node.prompt, body.input === '' ? '{input}' : body.input, errors, 'input');
    if (errors.length) throw fieldErrors(errors);
    const guidance = buildStepGuidance(definition, body.nodeIndex, { worktreePath: PREVIEW.worktreePath });
    res.json({
      stepName: definition.steps[body.nodeIndex].name,
      prompt: buildPassPrompt(command, PREVIEW.identifier, guidance),
      placeholders: PREVIEW,
      // A leading /skill is written $skill for Codex; which CLI runs the step is only known in a run.
      skillRewrite: /^\/(?=[A-Za-z0-9][A-Za-z0-9_-]*(?:\s|$))/.test(command),
    });
  }));

  // --- Settings ---

  router.get(`${BASE}/settings`, route((_req, res) => {
    res.json(settingsStore.get());
  }));

  router.put(`${BASE}/settings`, route((req, res) => {
    const errors = validateSettingsBody(req.body);
    if (errors.length) throw fieldErrors(errors);
    const setupAgent = req.body.setupAgentId === null ? null : agentStore.get(req.body.setupAgentId);
    if (req.body.setupAgentId !== null && !setupAgent) {
      throw fieldError('setupAgentId', 'Use null or a UUID of an existing agent');
    }
    if (req.body.setupEffort != null) {
      const result = launchCommandAtEffort(setupAgent.launchCommand, req.body.setupEffort);
      if (result.errors.length) throw fieldError('setupEffort', result.errors[0].message);
    }
    try {
      res.json(settingsStore.update(req.body));
    } catch (err) {
      mapMutationError(err, 'Settings');
    }
  }));

  // --- Preflight ---

  router.get(`${BASE}/preflight`, route(async (req, res) => {
    rejectUnknownQuery(req.query, ['project', 'host']);
    if (!isText(req.query.project)) throw fieldError('project', 'A project name is required');
    const rawProject = findProject(req.query.project);
    if (!rawProject) throw new PipelineError('Project not found', 404);
    const project = normalizeProject(rawProject);
    const targetHost = isText(req.query.host) ? normalizeHostName(req.query.host) : project.defaultHost;
    const location = getProjectLocation(project, targetHost);
    if (!location) throw new PipelineError(`Project "${project.name}" has no checkout on host "${targetHost}".`, 404);
    const tools = typeof resolveHostTools === 'function' ? resolveHostTools(location.host) : null;
    const settings = settingsStore.get();
    const result = await preflight({
      projectPath: location.path,
      projectHost: location.host,
      allowRemote: Boolean(tools),
      setupAgentId: settings.setupAgentId,
      execFile: tools ? tools.execFile : execFile,
      realpath: tools ? tools.realpath : realpath,
    });
    res.json({
      project: project.name,
      host: location.host,
      eligible: result.eligible,
      reasons: result.reasons,
      branch: result.branch,
      head: result.head,
      dirty: result.dirty,
    });
  }));

  // --- Worktrees ---

  /** Preflight for a project, refusing with 409 unless the only thing missing is `ignoredCode`. */
  async function requireRunnableProject(project, ignoredCode, { host: requestedHost } = {}) {
    const norm = normalizeProject(project);
    const targetHost = requestedHost ? normalizeHostName(requestedHost) : norm.defaultHost;
    const location = getProjectLocation(norm, targetHost);
    if (!location) throw new PipelineError(`Project "${norm.name}" has no checkout on host "${targetHost}".`, 404);
    const tools = typeof resolveHostTools === 'function' ? resolveHostTools(location.host) : null;
    const settings = settingsStore.get();
    const check = await preflight({
      projectPath: location.path,
      projectHost: location.host,
      allowRemote: Boolean(tools),
      setupAgentId: settings.setupAgentId,
      execFile: tools ? tools.execFile : execFile,
      realpath: tools ? tools.realpath : realpath,
    });
    const blocking = check.reasons.filter(reason => reason.code !== ignoredCode);
    if (blocking.length > 0) {
      const unreachable = blocking.some(r => r.code === 'host_unreachable');
      throw new PipelineError(
        blocking[0]?.message || 'Run start preconditions failed',
        unreachable ? 503 : 409,
        undefined,
        { reasons: blocking, host: location.host },
      );
    }
    return { settings, location, tools, check };
  }

  /**
   * What a run of this workflow with this input would work from, before anything is started:
   * which of the project's repositories holds the progress file at its current commit, and what
   * that file's Repositories line says about the others. Reads only; saves nothing.
   */
  router.post(`${BASE}/run-plans`, route(async (req, res) => {
    const body = req.body;
    if (body === null || typeof body !== 'object' || Array.isArray(body)) throw fieldError('body', 'A JSON object is required');
    const errors = Object.keys(body).filter(field => !['workflowId', 'project', 'input', 'host'].includes(field)).map(field => ({ field, message: 'Unknown field' }));
    if (!isUuid(body.workflowId)) errors.push({ field: 'workflowId', message: 'Use a workflow UUID' });
    if (!isText(body.project) || body.project.length > 200) errors.push({ field: 'project', message: 'Use the name of a project' });
    if (body.host !== undefined && !isText(body.host)) errors.push({ field: 'host', message: 'Use a host name' });
    // Nonempty string first so empty input is named with other field errors; line breaks
    // and controls wait for the workflow's input mode below.
    if (typeof body.input !== 'string' || body.input.length < 1) {
      errors.push({ field: 'input', message: 'Use 1–4096 characters' });
    }
    if (errors.length) throw fieldErrors(errors);

    const workflow = workflowStore.get(body.workflowId);
    if (!workflow) throw new PipelineError('Workflow not found', 404);
    const project = findProject(body.project);
    if (!project) throw new PipelineError('Project not found', 404);

    const inputMode = runInputMode(workflow.progressFile);
    const input = normalizeRunInput(body.input);
    const inputError = validateRunInputField(input, { mode: inputMode });
    if (inputError) throw fieldError('input', inputError);

    const nothing = { progressFile: null, input, foundIn: null, problem: null, repositories: null, uncommitted: null };
    const template = workflow.progressFile;
    if (template === null) return res.json(nothing);
    // The two ways an input names the progress file: as the part that replaces {input}, or as the file's whole path.
    const part = inputFromProgressFilePath(template, input);
    const readings = [{ file: composePrompt(template, input), input }, ...(part === null ? [] : [{ file: input, input: part }])]
      .filter(reading => isProgressFilePath(reading.file, 512));
    if (readings.length === 0) return res.json(nothing);

    const { location, tools } = await requireRunnableProject(project, SETUP_AGENT_MISSING, { host: body.host });
    const hostExecFile = tools ? tools.execFile : execFile;
    const ownName = path.basename(await resolveHomeRepoPath({ projectPath: location.path, execFile: hostExecFile }));
    const checkouts = [{ repository: ownName, path: location.path }, ...readStoredRepositories({ name: project.name, repositories: location.repositories }).map(entry => ({ repository: entry.name, path: entry.path }))];

    let found = null;
    for (const reading of readings) {
      for (const checkout of checkouts) {
        if (await hasCommittedFile({ repoPath: checkout.path, progressFile: reading.file, execFile: hostExecFile })) { found = { ...reading, checkout }; break; }
      }
      if (found) break;
    }
    if (!found) {
      // Written in Main and never committed: a new task can take it along with Main's other uncommitted changes.
      const hostFs = tools ? tools.fs : fs.promises;
      for (const reading of readings) {
        for (const checkout of checkouts) {
          if (await isProgressFileInWorktree({ worktreePath: checkout.path, progressFile: reading.file, fs: hostFs })) {
            const paths = await listMainChanges({ repoPath: checkout.path, execFile: hostExecFile });
            // A todo Git ignores would not move with the changes.
            if (!paths.includes(reading.file)) continue;
            return res.json({ ...nothing, progressFile: reading.file, input: reading.input,
              uncommitted: { repository: checkout.repository, paths: paths.slice(0, UNCOMMITTED_LISTED), more: Math.max(0, paths.length - UNCOMMITTED_LISTED) } });
          }
        }
      }
      return res.json({ ...nothing, progressFile: readings[0].file, input: readings[0].input });
    }

    const plan = { progressFile: found.file, input: found.input, foundIn: found.checkout.repository, problem: null, repositories: null, uncommitted: null };
    const header = parseTodoRepositories(await readCommittedFile({ repoPath: found.checkout.path, file: found.file, execFile: hostExecFile }));
    if (!header.found) return res.json(plan);
    if (header.problem !== null) return res.json({ ...plan, problem: header.problem });
    const claimed = header.entries.find(entry => entry.role === 'this');
    if (claimed && claimed.repository !== found.checkout.repository) {
      return res.json({ ...plan, problem: `The Repositories line says this todo belongs to ${claimed.repository}, but it is in ${found.checkout.repository}.` });
    }

    const repositories = [];
    for (const entry of header.entries) {
      const checkout = checkouts.find(candidate => candidate.repository === entry.repository) ?? null;
      // The input a run of this workflow takes for another repository's todo; null when its path does not fit the Progress file.
      const input = entry.role !== 'todo' ? null : template === '{input}' ? entry.todo : inputFromProgressFilePath(template, entry.todo);
      const present = entry.role === 'todo' && checkout ? await hasCommittedFile({ repoPath: checkout.path, progressFile: entry.todo, execFile: hostExecFile }) : null;
      repositories.push({ repository: entry.repository, role: entry.role, todo: entry.todo, input, listed: checkout !== null, present });
    }
    res.json({ ...plan, repositories });
  }));

  router.get(`${BASE}/worktree-matches`, route(async (req, res) => {
    const nameFilter = name => ({ name, parse(value) {
      if (!isText(value) || value.length > 200 || /[\x00-\x1f\x7f]/.test(value)) throw fieldError(name, 'Use a name of 1–200 characters on one line');
      return value;
    } });
    const query = queryFor(req, {
      sortFields: ['path'], defaultSort: 'path,asc',
      filters: [
        nameFilter('project'), nameFilter('host'),
        { name: 'workflowId', parse(value) {
          if (!isUuid(value)) throw fieldError('workflowId', 'Use a workflow UUID');
          return value;
        } },
        { name: 'input', parse(value) {
          if (!validLookupInput(value)) throw fieldError('input', 'Use a file path of 1–4096 characters without empty segments, . or ..');
          return value;
        } },
      ],
    });
    for (const field of ['project', 'workflowId', 'input']) {
      if (query.filters[field] === undefined) throw fieldError(field, 'This field is required');
    }
    const { project: name, host, workflowId, input } = query.filters;
    const workflow = workflowStore.get(workflowId);
    if (!workflow) throw new PipelineError('Workflow not found', 404);
    if (runInputMode(workflow.progressFile) !== 'path') throw fieldError('workflowId', 'Choose a workflow with a progress file containing {input}');
    const project = findProject(name);
    if (!project) throw new PipelineError('Project not found', 404);
    const { location, tools } = await requireRunnableProject(project, SETUP_AGENT_MISSING, { host });
    if (location.host !== LOCAL_HOST && (!tools?.fs || typeof tools.execFile !== 'function')) {
      throw new PipelineError('Worktree lookup is unavailable on this host.', 503);
    }
    const repositories = readStoredRepositories({ name, repositories: location.repositories });
    const worktrees = [];
    for (const projectPath of [location.path, ...repositories.map(repo => repo.path)]) {
      const listed = await listWorktrees({ projectPath, execFile: tools ? tools.execFile : execFile });
      if (!Array.isArray(listed)) throw new Error('Git worktrees must be an array');
      worktrees.push(...listed);
    }
    const matches = await worktreeMatches({ worktrees, template: workflow.progressFile, input, fs: tools ? tools.fs : fs.promises });
    if (matches === null) throw new PipelineError('This file is outside the worktrees of the selected project.', 404);
    res.json(paginate(matches, query));
  }));

  /**
   * What a saved path workflow could continue from inside a worktree. Reads only the worktree's
   * matching Markdown files; the path must be a current candidate or an open task's worktree.
   */
  router.get(`${BASE}/worktree-suggestions`, route(async (req, res) => {
    const allowed = ['project', 'worktreePath', 'host'];
    const errors = [];
    const repeated = new Set();
    for (const [field, value] of Object.entries(req.query)) {
      if (!allowed.includes(field)) errors.push({ field, message: 'Unknown query field' });
      else if (Array.isArray(value)) {
        repeated.add(field);
        errors.push({ field, message: 'Use one value' });
      }
    }
    if (!repeated.has('project') && (typeof req.query.project !== 'string' || req.query.project.trim() === '' || req.query.project.length > 200)) {
      errors.push({ field: 'project', message: 'A project name is required' });
    }
    if (!repeated.has('worktreePath') && (typeof req.query.worktreePath !== 'string' || req.query.worktreePath.length > 4096
      || !path.isAbsolute(req.query.worktreePath) || req.query.worktreePath.includes('\0'))) {
      errors.push({ field: 'worktreePath', message: 'Use the absolute path of a worktree' });
    }
    if (!repeated.has('host') && req.query.host !== undefined
      && (typeof req.query.host !== 'string' || req.query.host.trim() === '' || req.query.host.length > 200)) {
      errors.push({ field: 'host', message: 'Use a host name' });
    }
    if (errors.length) throw fieldErrors(errors);

    const project = findProject(req.query.project);
    if (!project) throw new PipelineError('Project not found', 404);
    const host = req.query.host;
    const worktreePath = path.resolve(req.query.worktreePath);
    if (typeof taskService.listWorktreeCandidates !== 'function') {
      throw new PipelineError('Worktree suggestions are unavailable.', 503);
    }
    const candidates = await taskService.listWorktreeCandidates(project.name, host === undefined ? undefined : { host });
    if (!Array.isArray(candidates)) throw new Error('Task service returned an invalid worktree candidate list');
    const candidate = candidates.find(entry => entry.path === worktreePath) ?? null;
    let task = null;
    if (!candidate && typeof taskStore.findOpenByWorktreePath === 'function') {
      task = taskStore.findOpenByWorktreePath(worktreePath);
      if (task && (task.project !== project.name || (host !== undefined && (task.host ?? LOCAL_HOST) !== host))) task = null;
    }
    if (!candidate && !task) throw new PipelineError('This folder is not a worktree of this project.', 404);
    if (candidate && !candidate.selectable) {
      throw new PipelineError(candidate.reason?.message ?? 'This worktree cannot take a run.', 409);
    }

    const local = host === undefined || host === LOCAL_HOST;
    const suggestions = local
      ? await findWorktreeProgressSuggestions({ worktreePath, workflows: workflowStore.list() })
      : [];
    res.json({ worktreePath, suggestions });
  }));

  router.get(`${BASE}/worktrees`, route(async (req, res) => {
    const query = parseCollectionQuery(req.query, {
      sortFields: WORKTREE_SORT,
      defaultSort: 'path,asc',
      filters: [
        {
          name: 'project',
          parse: (value) => {
            if (!isText(value)) throw fieldError('project', 'A project name is required');
            return value;
          },
        },
        {
          name: 'host',
          parse: (value) => {
            if (!isText(value)) throw fieldError('host', 'A host name is required');
            return value;
          },
        },
      ],
    });
    if (query.filters.project === undefined) throw fieldError('project', 'A project name is required');
    const project = findProject(query.filters.project);
    if (!project) throw new PipelineError('Project not found', 404);
    // Listing worktrees needs a git repository, not a setup agent.
    const { location, tools } = await requireRunnableProject(project, SETUP_AGENT_MISSING, { host: query.filters.host });
    const hostExecFile = tools ? tools.execFile : execFile;
    const hostRealpath = tools ? tools.realpath : (realpath ?? fs.promises.realpath);

    const worktrees = await listWorktrees({ projectPath: location.path, execFile: hostExecFile });
    const projectPath = await hostRealpath(location.path);
    const runs = runStore.list();
    const reserved = reservedElsewhere(null).paths;
    const page = paginate(worktrees.map(worktree => ({ ...worktree, id: worktree.path })), query);
    const data = await Promise.all(page.data.map(async (worktree) => {
      const changes = worktree.missing ? null : await readWorktreeChanges({ worktreePath: worktree.path, execFile: hostExecFile });
      const reason = worktreeRefusal(worktree, changes, runs, reserved);
      return {
        path: worktree.path,
        name: path.basename(worktree.path),
        branch: worktree.branch,
        head: worktree.head,
        current: worktree.path === projectPath,
        dirty: changes?.readable ? changes.dirty : null,
        selectable: reason === null,
        reason,
      };
    }));
    res.json({ data, page: page.page });
  }));

  // --- Runs ---

  router.get(`${BASE}/runs`, route(async (req, res) => {
    const query = parseCollectionQuery(req.query, {
      sortFields: RUN_SORT,
      defaultSort: 'createdAt,desc',
      filters: [
        {
          name: 'status',
          parse: value => {
            if (!isText(value)) throw fieldError('status', 'A status filter is required');
            return value;
          },
        },
        {
          name: 'project',
          parse: value => {
            if (!isText(value)) throw fieldError('project', 'A project filter is required');
            return value;
          },
        },
        {
          name: 'workflowId',
          parse: value => {
            if (!isUuid(value)) throw fieldError('workflowId', 'Use a workflow UUID');
            return value;
          },
        },
        {
          name: 'open',
          parse: value => {
            if (value !== 'true' && value !== 'false') {
              throw fieldError('open', 'Use true or false');
            }
            return value === 'true';
          },
        },
        {
          name: 'taskId',
          parse: value => {
            if (!isUuid(value)) throw fieldError('taskId', 'Use a task UUID');
            return value;
          },
        },
      ],
    });

    // Eval runs are measurements, not work: the Evals tab shows them from their eval
    // run, never from a project list, task strip or counts (Spec §8.9).
    let records = runStore.list().filter((run) => run.purpose !== 'eval');
    const { status, project, workflowId, open } = query.filters;
    if (status !== undefined) records = records.filter(run => run.status === status);
    if (project !== undefined) records = records.filter(run => run.project === project);
    if (workflowId !== undefined) records = records.filter(run => run.workflowId === workflowId);
    if (open !== undefined) records = records.filter(run => isOpenRun(run) === open);
    if (query.filters.taskId !== undefined) records = records.filter(run => run.taskId === query.filters.taskId);

    const page = paginate(records, query);
    res.json({
      data: await Promise.all(page.data.map(run => asRunView(run))),
      page: page.page,
    });
  }));

  const startsInFlight = new Map();
  async function checkDevelopment(operation) {
    try {
      return await operation();
    } catch (error) {
      if ([409, 503].includes(error.status)) throw new PipelineError(error.message, error.status);
      throw error;
    }
  }
  function requireSoloDeveloper(optOut, step, agent) {
    if (optOut && isDevelopmentStep(step) && agent && developmentPolicy?.owns(agent.launchCommand)) {
      throw new PipelineError('Choose an individual agent for ' + step.name + ' before opting out of automatic development.', 409);
    }
  }
  /** A refusal of the request's own content becomes a field error; a conflict stays one. */
  async function checkRequest(operation) {
    try {
      return await operation();
    } catch (error) {
      if (error instanceof PipelineError) throw error;
      if (error.status === 400) throw error.errors ? fieldErrors(error.errors) : fieldError(error.field ?? 'input', error.message);
      if (error.status === 409) throw new PipelineError(error.message, 409);
      throw error;
    }
  }
  const selectAdaptive = selection => {
    if (typeof developmentPolicy?.selectAdaptive !== 'function') {
      throw new PipelineError('The Adaptive workflow needs automatic development, which this instance does not have.', 409);
    }
    return checkDevelopment(() => developmentPolicy.selectAdaptive({ ...selection, agents: agentStore.list() }));
  };
  /** The verifier of an adaptive run stays apart from its developer, also when the team changes. */
  function requireIndependentVerifier(run, step, agent) {
    if (!run.definition.adaptive || developmentNode(step)) return;
    const developers = run.definition.steps.filter(developmentNode).map(item => (item.nextAgent ?? item.agent).id);
    if (developers.includes(agent.id) || developmentPolicy?.owns(agent.launchCommand)) {
      throw fieldError('stepOverrides', `${step.name} needs an agent that does not develop in this run`);
    }
  }
  const reviewRequired = pendingCount => new PipelineError('Review the current dependencies in Run workflow before starting.', 409, undefined,
    { code: 'dependency_review_required', preview: BASE + '/runs/preflight', pendingCount });
  const reusedRequest = () => new PipelineError('This requestId was already used with a different body', 409);

  /** Checkouts and tasks held by other attached starts that have recorded a placement but not published. */
  function reservedElsewhere(requestId) {
    const paths = new Set();
    const taskIds = new Set();
    for (const record of requestStore.listUnpublished()) {
      if (record.requestId === requestId || record.placement === null) continue;
      paths.add(record.placement.worktreePath);
      const { place } = JSON.parse(record.params);
      if (place.kind === 'task') taskIds.add(place.taskId);
      if (record.taskId !== null) taskIds.add(record.taskId);
    }
    return { paths, taskIds };
  }

  /** The selector-free checkout of an attached start: created once, and found again on a retry. */
  async function ensureRunCheckout({ homePath, names, projectPath }) {
    const existing = (await listWorktrees({ projectPath: homePath, execFile })).find(candidate => candidate.path === names.worktreePath);
    if (existing) return existing.head;
    const { baseCommit } = await createWorktree({ homePath, worktreePath: names.worktreePath, branch: names.branch, projectPath, execFile });
    return baseCommit;
  }

  /**
   * The planned checks of a run with these steps, or null where it has none. Without a request they come
   * from the workflow or the defaults; a request that does not fit the run is refused with the reason.
   */
  function checksForRun(enabled, overrides, { team, developmentAgent, saved, requested }) {
    // The loops are read among the steps this run has, whatever the workflow switches on.
    const steps = plannedCheckSteps(enabled.map(node => ({ ...node, enabled: true })));
    if (requested !== undefined) {
      const errors = checksShapeErrors(steps?.shape ?? null, requested);
      if (errors.length) throw fieldErrors(errors);
    }
    if (!steps) return null;
    if (steps.shape === 'each_phase') {
      if (requested !== undefined) throw fieldError('checks.verifyRepairs', 'A run cannot change this for a workflow that checks after every phase yet');
      return null;
    }
    const develop = enabled[steps.developIndex];
    const agent = developmentAgent ?? agentStore.get(assignedAgentId(develop, team, overrides));
    if (agent && developmentPolicy?.owns(agent.launchCommand)) {
      if (requested !== undefined) throw fieldError('checks', 'Automatic development builds this run and checks its own work. Switch it off for this run, or choose another agent for Develop, to plan the checks.');
      return null;
    }
    return resolveRunChecks(steps.shape, saved, requested);
  }

  /**
   * `publication`, for an attached start, is the staged batch. Its checkout is recorded on the
   * reservation and made ready, and the batch is published there before the run is recorded with
   * its manifest; no run exists until then.
   */
  async function provisionRun(body, reservation, publication = null, preview = null) {
    // A run works in a new worktree of its own, in a worktree named by path, in an existing
    // task, or in a task created for it. Only a worktree CodeDeck has just created gets Setup.
    const inTask = body.taskId !== undefined;
    const forNewTask = body.newTask !== undefined;
    const useExisting = body.worktreePath !== undefined || inTask;
    const saved = workflowStore.get(body.workflowId);
    if (!saved) throw new PipelineError('Workflow not found', 404);
    if (body.checks !== undefined && isAdaptiveWorkflow(saved)) throw fieldError('checks', 'This workflow plans its own checks');
    const request = isAdaptiveWorkflow(saved) ? await checkRequest(() => readRequest(body.input)) : null;
    if (preview?.attachments !== undefined && !request) throw fieldError('attachments', 'Unknown preflight field');
    if (request && !preview && !body.preflight) throw reviewRequired(0);
    // An adaptive request may name its todo in its own words; the workflow has no template for it.
    const workflow = request ? { ...saved, progressFile: request.progressFile } : saved;

    const inputMode = runInputMode(workflow.progressFile);
    const inputError = validateRunInputField(body.input, { mode: inputMode });
    if (inputError) throw fieldError('input', inputError);

    const rawProject = findProject(body.project);
    if (!rawProject) throw new PipelineError('Project not found', 404);
    const project = normalizeProject(rawProject);

    // Refused before anything is provisioned; the run store checks it again where the run is stored.
    if (body.objective && body.objective.continuesRunId !== null) {
      const problem = runStore.quality.objectives.continuationProblem(body.objective.continuesRunId, { project: project.name, purpose: 'work' });
      if (problem) throw fieldError('objective.continuesRunId', problem);
    }

    const team = teamStore.get(body.teamId);
    if (!team) throw fieldError('teamId', 'Choose an existing team');
    if (Object.keys(body.stepOverrides ?? {}).some(name => !workflow.nodes.some(node => node.name === name))) {
      throw fieldError('stepOverrides', 'An overridden step no longer exists in this workflow');
    }
    const enabled = workflow.nodes.filter(node => body.disabledSteps === undefined ? node.enabled !== false
      : !body.disabledSteps.some(name => name.trim().toLowerCase() === node.name.toLowerCase()));
    if (body.developmentProfile !== undefined && !(developmentPolicy && enabled.some(isDevelopmentStep))) {
      throw fieldError('developmentProfile', 'This run has no step for automatic development');
    }
    for (const name of Object.keys(body.verificationRoles ?? {})) {
      if (!enabled.some(node => node.name === name && canMapVerification(node)))
        throw fieldError('verificationRoles', 'Choose an enabled step without a verification role');
    }
    if (missingVerification(workflow.nodes, enabled))
      throw fieldError('disabledSteps', 'Keep a verification loop enabled for this workflow');
    if ((body.disabledSteps ?? []).some(name => !workflow.nodes.some(node => node.name.toLowerCase() === name.trim().toLowerCase()))) {
      throw fieldError('disabledSteps', 'A disabled step no longer exists in this workflow');
    }

    let task = null;
    if (inTask) {
      task = taskStore.get(body.taskId);
      if (!task) throw new PipelineError('Task not found', 404);
      if (task.project !== project.name) throw fieldError('taskId', 'This task belongs to another project');
    } else if (forNewTask && reservation.taskId !== null) {
      task = taskStore.get(reservation.taskId);
    }
    if (task && !OPEN_TASK.has(task.state)) throw new PipelineError('This task is finished.', 409);

    const requestedHost = task?.host ?? body.host ?? project.defaultHost;
    // A new worktree is prepared by the Setup step, so only that case needs a setup agent.
    const { settings, location, tools, check } = await requireRunnableProject(project, useExisting ? SETUP_AGENT_MISSING : null, { host: requestedHost });
    const runHost = location.host;
    // The saved choice governs later loop passes and is checked again on Resume.
    const selected = request ? await selectAdaptive({ host: runHost, intent: request.intent, ...chosenProfile(body.developmentProfile) }) : null;
    const developmentAgent = selected ? selected.agent : developmentPolicy && !body.developmentOptOut && enabled.some(isDevelopmentStep)
      ? await checkDevelopment(() => developmentPolicy.select({ host: runHost, agents: agentStore.list(), ...chosenProfile(body.developmentProfile) }))
      : null;
    const effectiveOverrides = { ...body.stepOverrides };
    if (developmentAgent) {
      for (const node of enabled.filter(isDevelopmentStep)) effectiveOverrides[node.name] = developmentAgent.id;
    }
    for (const node of enabled) {
      const id = assignedAgentId(node, team, effectiveOverrides);
      const agent = developmentAgent && isDevelopmentStep(node) ? developmentAgent : id && agentStore.get(id);
      // A step without an agent is reported with the rest of the definition, below.
      // An adaptive start refuses the opt-out itself, with everything else it cannot do.
      if (!request) requireSoloDeveloper(body.developmentOptOut, node, agent);
      const refusal = agent && await launchRefusal({ launchCommand: agent.launchCommand, host: runHost });
      if (refusal) throw fieldError('stepOverrides', `${node.name}: ${refusal}`);
    }
    const checks = request ? null : checksForRun(enabled, effectiveOverrides, { team, developmentAgent, saved: saved.checks ?? null, requested: body.checks });
    const runExecFile = tools ? tools.execFile : execFile;
    const runFs = tools ? tools.fs : fs.promises;

    // The project's repositories on this host: its own, at its location path, and the others it lists.
    const ownHome = await resolveHomeRepoPath({ projectPath: location.path, execFile: runExecFile });
    const ownName = path.basename(ownHome);
    const otherRepositories = readStoredRepositories({ name: project.name, repositories: location.repositories });
    const checkouts = [{ repository: ownName, path: location.path }, ...otherRepositories.map(entry => ({ repository: entry.name, path: entry.path }))];
    const several = otherRepositories.length > 0;

    let adaptive = null;
    if (request) {
      const verify = enabled.findLast(node => node.repeat.mode === 'loop_back');
      const verifierId = verify && assignedAgentId(verify, team, effectiveOverrides);
      const verifier = verifierId ? agentStore.get(verifierId) ?? null : null;
      const repositories = task ? task.worktrees.filter(entry => OPEN_TASK.has(entry.state)).map(entry => entry.repository)
        : forNewTask ? [...new Set([body.startIn, ...(body.newTask.repositories ?? [])].filter(Boolean))] : [ownName];
      const existing = inTask ? task.worktrees.find(entry => OPEN_TASK.has(entry.state))?.worktreePath : body.worktreePath;
      // Main's changes that move into a new task are in it before the run starts.
      const dirty = body.moveMainChanges === true
        || (existing !== undefined && (await readWorktreeChanges({ worktreePath: existing, execFile: runExecFile })).dirty === true);
      const problems = capabilityProblems({
        host: runHost, repositories: repositories.length ? repositories : [ownName], nodes: workflow.nodes.map(node => ({ ...node, kind: 'node' })),
        disabledSteps: workflow.nodes.filter(node => !enabled.includes(node)).map(node => node.name),
        developmentOptOut: body.developmentOptOut === true, developer: selected.agent, verifier, owns: developmentPolicy.owns, intent: request.intent, dirty,
      });
      if (problems.length) throw fieldErrors(problems);
      adaptive = {
        request,
        attachments: preview ? preview.attachments ?? [] : publication?.files ?? [],
        attachedText: await checkRequest(() => readAttachedText(publication?.files ?? [])),
        profile: selected.profile,
        verifier: { agentId: verifier.id, name: verifier.name, revision: verifier.revision },
      };
    }

    /**
     * The repository of the project that Git lists this path for, with that listing: the own checkout
     * of one of them, or a worktree of one. The project's own repository is asked first.
     */
    async function repositoryListing(worktreePath) {
      const exact = checkouts.find(checkout => checkout.path === worktreePath);
      for (const checkout of exact ? [exact] : checkouts) {
        const entries = await listWorktrees({ projectPath: checkout.path, execFile: runExecFile });
        if (entries.some(entry => entry.path === worktreePath)) return { checkout, entries };
      }
      return null;
    }

    /** The checkouts a new task is made from. */
    function askedRoots() {
      const selected = new Set([body.startIn, ...(body.newTask.repositories ?? [])].filter(Boolean));
      if (!selected.size) return [location.path];
      return [...selected].map(name => {
        const checkout = checkouts.find(c => c.repository === name);
        if (!checkout) throw fieldError('newTask.repositories','Choose a repository in this project');
        return checkout.path;
      });
    }

    // Preview, Start and task creation must agree on the branch. A null base starts at HEAD.
    const baseBranch = forNewTask ? body.newTask.baseBranch ?? settings.defaultBaseBranch : null;
    async function inspectLaunch(resolved, originalIdentity) {
      let roots = [location.path];
      if (task) {
        roots = task.worktrees.filter(w => OPEN_TASK.has(w.state))
          .sort((a,b) => Number(b.repository === body.startIn) - Number(a.repository === body.startIn))
          .map(w => w.worktreePath);
      } else if (body.worktreePath) {
        if (!resolved) {
          const listing = await repositoryListing(body.worktreePath);
          if (!listing?.entries.some(w => w.path === body.worktreePath && !w.missing))
            throw new PipelineError('Worktree not found for this project',404);
        }
        roots = [body.worktreePath];
      } else if (resolved && taskPlan) {
        roots = taskPlan.worktrees.map(entry => entry.checkoutPath);
      } else if (forNewTask) {
        roots = askedRoots();
      }
      // A new task excludes Main's local files. Once it exists, inspect the actual worktree.
      const fromCommit = forNewTask && !task && body.moveMainChanges !== true;
      if (developmentAgent) await checkDevelopment(() => developmentPolicy.checkRoot(roots[0], {
        host: runHost, intent: request?.intent ?? 'deliver', launchCommand: developmentAgent.launchCommand,
        ...(fromCommit && { base: baseBranch === null ? 'HEAD' : 'refs/heads/' + baseBranch }),
      }));
      const choices = preview ?? body.preflight ?? {decisions:[], additions:[]};
      const template = workflow.progressFile;
      const progressFile = resolved ? resolved.progressFile : template !== null
        ? (inputFromProgressFilePath(template,body.input) !== null ? body.input : composePrompt(template,body.input))
        : null;
      // A retry of an adaptive start whose task already exists was reviewed in the checkouts the task came from.
      const reviewedRoots = request && forNewTask && task ? askedRoots() : roots;
      const identity = originalIdentity ?? {
        workflowId:workflow.id, revision:workflow.revision, project:project.name, host:runHost,
        teamId: team.id, roots: reviewedRoots,
        stepOverrides: effectiveOverrides,
        ...(body.developmentOptOut !== undefined && { developmentOptOut: body.developmentOptOut }),
        ...(body.developmentProfile !== undefined && { developmentProfile: body.developmentProfile }),
        disabledSteps: body.disabledSteps ?? [],
        ...(checks && { checks }),
        ...(body.verificationRoles && {verificationRoles:body.verificationRoles}),
        baseBranch,
        startIn:reviewedRoots.length > 1 ? body.startIn ?? null : null, moveMain:body.moveMainChanges === true,
        head:check.head, dirty:check.dirty,
      };
      try {
        if (!originalIdentity) identity.revisions = await Promise.all(reviewedRoots.map(root =>
          (deps.sourceIdentity ?? sourceIdentity)(root, runExecFile, runFs)));
      } catch {
        throw new PipelineError('Cannot inspect the selected checkout. Refresh the dependency preview.', 503);
      }
      if (body.worktreePath && workflowCapabilities(enabled, body.verificationRoles, workflow.nodes).closureCapability === 'report-v1') {
        const base = await pinnedReviewBase(body.input, body.worktreePath, identity.revisions[0].head, runExecFile);
        if (base) identity.reviewBase = base;
      }
      let lineage = null;
      if (task) {
        const priorRuns = runStore.list()
          .filter(r => r.taskId === task.id && r.project === project.name)
          .sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));
        const currentRepos = task.worktrees.filter(w => OPEN_TASK.has(w.state)).map(w => ({
          repository: w.repository,
          baseCommit: w.baseCommit,
        }));
        const originalBases = runStore.quality
          ? resolveOriginalBases(priorRuns, runStore.quality, currentRepos)
          : Object.fromEntries(currentRepos.map(r => [r.repository, r.baseCommit]));
        lineage = {
          taskId: task.id,
          predecessorRunIds: priorRuns.map(r => r.id),
          originalBases,
        };
      } else if (identity.revisions?.length) {
        const originalBases = {};
        roots.forEach((rootPath, idx) => {
          const checkout = checkouts.find(c => c.path === rootPath);
          const repoName = checkout?.repository ?? path.basename(rootPath);
          const head = identity.reviewBase ?? identity.revisions[idx]?.head;
          if (repoName && head) originalBases[repoName] = head;
        });
        lineage = { taskId: null, predecessorRunIds: [], originalBases };
      }
      let result;
      try {
        // Adaptive tasks have one repository. Review the same plan and manifests the
        // task will receive, then compare the actual worktree to that review after creation.
        const reviewFs = deps.dependencyFs ?? (fromCommit && adaptive
          ? committedDocumentFs({ root: roots[0], head: identity.revisions[0].head, baseBranch, execFile: runExecFile })
          : runFs);
        result = await reviewLaunch({input:body.input, progressFile, host:runHost, fs:reviewFs, roots, choices, identity, lineage, ...(adaptive && {adaptive})});
      } catch (error) {
        if (error.status === 400) throw error.errors ? fieldErrors(error.errors) : fieldError(error.field ?? 'preflight',error.message);
        if ([409,503].includes(error.status)) throw new PipelineError(error.message,error.status);
        throw error;
      }
      if (!preview && (result.pendingCount || (body.preflight && body.preflight.digest !== result.digest))) {
        throw reviewRequired(result.pendingCount);
      }
      return result;
    }
    if (preview) return inspectLaunch();
    // What an adaptive run pins is needed for its definition, so a stale preview is refused before anything is planned.
    let inspected = adaptive ? await inspectLaunch() : undefined;
    const pinned = adaptive ? pinnedBlock({ adaptive: inspected.body.adaptive, obligations: inspected.obligations }) : null;

    // Automatic `git pull --ff-only` before starting a workflow run (unless skipped or targeting an existing task).
    // Moving Main's uncommitted changes needs the task cut from the commit they were made on, so nothing is pulled.
    const moveMain = body.moveMainChanges === true;
    if (tools && project.autoSync !== false && !body.skipSync && !moveMain && !inTask) {
      inspected ??= await inspectLaunch();
      let targetRepoPaths = [{ repository: ownName, repoPath: location.path }];
      if (forNewTask) {
        const askedRepos = body.newTask.repositories;
        const repoNames = body.startIn === undefined
          ? (askedRepos ?? [ownName])
          : [body.startIn, ...(askedRepos ?? []).filter(name => name !== body.startIn)];
        const byName = new Map(checkouts.map(c => [c.repository, c.path]));
        targetRepoPaths = repoNames.filter(n => byName.has(n)).map(n => ({ repository: n, repoPath: byName.get(n) }));
      } else if (body.worktreePath !== undefined) {
        const matched = checkouts.find(c => c.path === body.worktreePath);
        if (matched) targetRepoPaths = [{ repository: matched.repository, repoPath: matched.path }];
      }
      const syncOutcome = await syncLocation({
        project,
        host: runHost,
        repoPaths: targetRepoPaths,
        runner: tools.runner,
        resolveRunner: h => resolveHostTools?.(h)?.runner ?? null,
      });
      if (!syncOutcome.ok) {
        throw new PipelineError(syncOutcome.message, syncOutcome.status, undefined, {
          code: syncOutcome.code,
          host: syncOutcome.host,
          results: syncOutcome.results,
        });
      }
    }

    // Where the run works: `checkoutPath` is the checkout of the repository it starts in, `homePath` that repository's home.
    let homePath = ownHome;
    let checkoutPath = location.path;
    let startRepository = ownName;
    // Prefer the durable identity reserved for this request so retries keep the same run id.
    const runId = reservation.runId ?? randomUUID();
    let names;
    let worktree = null;
    let taskPlan = null;
    // What a step is told about where it may work and read, for the instructions' length check.
    let places;
    // Setup prepares every worktree of a task created for the run, the one it works in first.
    let setupPairs = null;
    // The repository the run starts in is the one a new task starts in: its worktree comes first.
    const asked = forNewTask ? body.newTask.repositories : undefined;
    if (forNewTask && !task) {
      const repositories = body.startIn === undefined ? asked : [body.startIn, ...(asked ?? []).filter(name => name !== body.startIn)];
      try {
        const typed = body.newTask.title !== undefined;
        // Untitled new tasks need nonblank input; whitespace alone is blank for this rule.
        if (!typed && !String(body.input ?? '').trim()) {
          throw fieldError('input', 'Provide a title or nonblank input for a new task');
        }
        taskPlan = await taskService.plan({
          project: project.name,
          host: runHost,
          title: typed ? body.newTask.title : provisionalTaskTitle(body.input, workflow.name),
          titleSource: typed ? 'owner' : 'input',
          ...(repositories === undefined ? {} : { repositories }),
          ...(baseBranch === null ? {} : { baseBranch }),
        });
      } catch (err) {
        if (!Number.isInteger(err?.status)) throw err;
        if (err.status === 400) {
          throw fieldErrors((err.errors ?? []).map(item => ({
            field: item.field === 'title' ? 'newTask.title' : item.field === 'repositories' ? (asked === undefined ? 'startIn' : 'newTask.repositories')
              : item.field === 'baseBranch' ? 'newTask.baseBranch' : item.field,
            message: item.message,
          })));
        }
        throw new PipelineError(err.message, err.status);
      }
      names = { worktreePath: taskPlan.worktreePath, branch: taskPlan.branch };
      const first = taskPlan.worktrees[0];
      homePath = first.homePath;
      checkoutPath = first.checkoutPath;
      startRepository = first.repository;
      setupPairs = taskPlan.worktrees.map(entry => ({ repository: entry.repository, homePath: entry.homePath, worktreePath: entry.worktreePath }));
      const included = new Set(taskPlan.worktrees.map(entry => entry.repository));
      places = {
        current: first.repository,
        worktrees: taskPlan.worktrees.map(entry => ({ repository: entry.repository, path: entry.worktreePath })),
        readOnly: checkouts.filter(entry => !included.has(entry.repository)),
      };
    } else if (useExisting || task) {
      let wantedPath;
      let listed = null;
      if (task) {
        // The run starts in the repository named, or where a terminal of the task would open. A task
        // recorded for an earlier attempt of this request is used the same way.
        const open = task.worktrees.filter(candidate => OPEN_TASK.has(candidate.state));
        const target = body.startIn === undefined ? open[0] : open.find(candidate => candidate.repository === body.startIn);
        if (!target) throw fieldError('startIn', 'Use the name of a repository of this task that is still open');
        wantedPath = target.worktreePath;
        const checkoutOf = candidate => (candidate.own ? location.path : candidate.repositoryPath);
        checkoutPath = checkoutOf(target);
        startRepository = target.repository;
        if (forNewTask) {
          setupPairs = [];
          for (const entry of [target, ...open.filter(candidate => candidate !== target)]) {
            setupPairs.push({ repository: entry.repository, homePath: await resolveHomeRepoPath({ projectPath: checkoutOf(entry), execFile: runExecFile }), worktreePath: entry.worktreePath });
          }
        }
      } else {
        wantedPath = body.worktreePath;
        // Main reaches every repository of the project: the path may be the own checkout of one of the others,
        // and an existing worktree may be one of any of them.
        const listing = await repositoryListing(wantedPath);
        listed = listing?.entries ?? [];
        if (listing && listing.checkout.path !== location.path) { checkoutPath = listing.checkout.path; startRepository = listing.checkout.repository; }
      }
      if (checkoutPath !== location.path) homePath = await resolveHomeRepoPath({ projectPath: checkoutPath, execFile: runExecFile });
      // The path is only ever one git itself reported for a repository of this project.
      const worktrees = listed ?? await listWorktrees({ projectPath: checkoutPath, execFile: runExecFile });
      worktree = worktrees.find(candidate => candidate.path === wantedPath) ?? null;
      const taskFilesMissing = () => new PipelineError("This task's files are no longer on disk.", 409);
      if (task && !worktree) throw taskFilesMissing();
      if (!worktree) throw new PipelineError('Worktree not found for this project', 404);
      if (forNewTask) {
        // A locked worktree can still be listed without Git marking it prunable.
        if (worktree.missing) throw taskFilesMissing();
        const directory = await runFs.stat(worktree.path).catch(error => {
          if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return null;
          throw error;
        });
        if (!directory?.isDirectory()) throw taskFilesMissing();
      }
      const changes = worktree.missing ? null : await readWorktreeChanges({ worktreePath: worktree.path, execFile: runExecFile });
      const reserved = reservedElsewhere(body.requestId);
      const refusal = worktreeRefusal(worktree, changes, runStore.list(), reserved.paths);
      if (refusal) throw new PipelineError(refusal.message, 409, undefined, { reasons: [refusal] });
      // A task takes one unfinished run at a time: two could change the same worktrees.
      if (inTask && (reserved.taskIds.has(task.id) || runStore.list().some(run => run.taskId === task.id && run.status !== 'complete' && isOpenRun(run)))) {
        const busy = { code: 'task_in_use', message: 'An open workflow run is working in another repository of this task. Stop it or let it finish first.' };
        throw new PipelineError(busy.message, 409, undefined, { reasons: [busy] });
      }
      if (inTask && taskDriverOwns(task.id)) {
        const busy = { code: 'task_driver', message: 'A task driver is working in this task. Switch it off first.' };
        throw new PipelineError(busy.message, 409, undefined, { reasons: [busy] });
      }
      names = { worktreePath: worktree.path, branch: worktree.branch };
      places = await runPlaces({ host: runHost, project: project.name, taskId: task ? task.id : null, worktreePath: worktree.path });
    } else {
      names = planNames({
        runId,
        workflowName: workflow.name,
        homeRepoPath: homePath,
      });
      places = { current: ownName, worktrees: [{ repository: ownName, path: names.worktreePath }], readOnly: checkouts.slice(1) };
    }

    // The definition a run with this input would have; refuses what cannot be told to its steps.
    // Attachment guidance is counted here against GUIDANCE_MAX using the projected managed paths.
    const projectedAttachments = publication?.files?.length
      ? attachmentManifest({ notesDir: `.codedeck/runs/${runId.slice(0, 8)}`, files: publication.files })
      : [];
    const snapshot = (forInput) => {
      const built = buildDefinitionSnapshot({
        workflow,
        team,
        stepOverrides: effectiveOverrides,
        developmentAgent,
        disabledSteps: body.disabledSteps,
        verificationRoles: body.verificationRoles,
        agentStore,
        settings,
        input: forInput,
        setupPairs: setupPairs ?? [{ repository: startRepository, homePath, worktreePath: names.worktreePath }],
        checkouts,
        withSetup: !useExisting,
      });
      if (body.developmentOptOut !== undefined) built.developmentOptOut = body.developmentOptOut;
      if (body.developmentProfile !== undefined) built.developmentProfile = body.developmentProfile;
      if (pinned) built.adaptive = pinned;
      if (checks) built.checks = checks;
      built.notesDir = `.codedeck/runs/${runId.slice(0, 8)}`;
      // Its text comes only when a check starts; without room for it the run would fail in the middle.
      const pacing = checks ? plannedCheckSteps(built.steps) : null;
      for (let index = 0; index < built.steps.length; index++) {
        const guidance = buildStepGuidance(built, index, {
          ...(pacing?.checkIndex === index ? LARGEST_PLANNED_CHECK : {}),
          worktreePath: names.worktreePath,
          places,
          ...(built.steps[index].approval ? { feedbackPath: feedbackPath(built, index) } : {}),
          ...(projectedAttachments.length ? { attachments: projectedAttachments } : {}),
        });
        if (guidance !== undefined && guidance.length > GUIDANCE_MAX) {
          throw fieldError('project', places.worktrees.length + places.readOnly.length > 1
            ? `The paths of this project's repositories are too long for the step instructions: ${[...places.worktrees, ...places.readOnly].map(entry => entry.repository).join(', ')}`
            : 'The worktree path is too long for the step instructions');
        }
      }
      return built;
    };
    // The input the run is recorded with: what was typed, or the part of it that replaces {input} (below).
    let input = body.input;
    let definition = snapshot(input);

    if (definition.progressFile !== null) {
      // The progress file is read in the worktree the run works in: a new one copies the commit of its repository's checkout.
      // Changes moved from Main go with the task, so its todo may be one of Main's files rather than committed.
      const present = file => (useExisting
        ? isProgressFileInWorktree({ worktreePath: names.worktreePath, progressFile: file, fs: runFs })
        : moveMain
          // A retry whose task was already made has the changes in that task, and Main is clear of them.
          ? isProgressFileInWorktree({ worktreePath: task ? names.worktreePath : checkoutPath, progressFile: file, fs: runFs })
          : hasCommittedFile({ repoPath: checkoutPath, progressFile: file, execFile: runExecFile, baseBranch }));
      if (!(await present(definition.progressFile))) {
        // The owner may have typed the file's whole path, not only the part that replaces {input}.
        // Read that way the progress file is the input itself, and the run starts with the part.
        const part = inputFromProgressFilePath(workflow.progressFile, body.input);
        const whole = part !== null && isProgressFilePath(body.input, 512) ? body.input : null;
        if (whole === null || !(await present(whole))) {
          const missing = whole === null ? `${definition.progressFile} is not` : `Neither ${definition.progressFile} nor ${whole} is`;
          // A todo written in Main and never committed would go with the task if Main's changes moved.
          let onlyInMain = null;
          if (!useExisting && !moveMain) {
            for (const file of whole === null ? [definition.progressFile] : [definition.progressFile, whole]) {
              if (await isProgressFileInWorktree({ worktreePath: checkoutPath, progressFile: file, fs: runFs })) { onlyInMain = file; break; }
            }
          }
          if (onlyInMain !== null) {
            throw fieldError('input', `${missing} in ${several ? startRepository : 'this repository'} at its current commit: ${whole === null ? 'it is' : `${onlyInMain} is`} only in Main's uncommitted files. Move Main's uncommitted changes into the new task, or commit it first.`);
          }
          // A todo committed elsewhere and pushed is on the upstream (as last fetched) when Main has not caught up with it.
          let onUpstream = null;
          if (!useExisting) {
            for (const file of whole === null ? [definition.progressFile] : [definition.progressFile, whole]) {
              const found = await findFileOnUpstream({ repoPath: checkoutPath, progressFile: file, execFile: runExecFile });
              if (found) { onUpstream = { file, ...found }; break; }
            }
          }
          const where = several ? startRepository : 'this repository';
          const message = useExisting
            ? `${missing} in the chosen worktree. Add it there, or choose the worktree that contains it.`
            : onUpstream
              ? `${missing} in ${where} at its current commit. ${upstreamAdvice(onUpstream, whole === null)}`
              : several
                ? `${missing} in ${startRepository} at its current commit. Commit it there, or start the run in the repository that contains it.`
                : `${missing} in this repository at its current commit. Commit it, or start the run from the project that contains it.`;
          throw fieldError('input', message);
        }
        input = part;
        definition = snapshot(input);
        if (definition.progressFile !== whole) throw new Error(`pipelines: progress file ${definition.progressFile} does not match the path typed`);
      }

      // A closing Test step checks every phase of the progress file. When no step before its loop
      // can write the phases, a file without them (a specification typed for its todo) never finishes.
      if (closingStepNeedsPhases(definition)) {
        const folder = useExisting ? names.worktreePath : moveMain ? (task ? names.worktreePath : checkoutPath) : null;
        const text = folder === null
          ? await readCommittedFile({ repoPath: checkoutPath, file: definition.progressFile, execFile: runExecFile, baseBranch })
          : await runFs.readFile(path.join(folder, definition.progressFile), 'utf8');
        if (parsePhaseBreakdown(text).length === 0) {
          const todos = await findTodosNamingSpec({ repoPath: folder ?? checkoutPath, spec: definition.progressFile, committed: folder === null, execFile: runExecFile });
          const typed = todos.map(todo => inputFromProgressFilePath(workflow.progressFile, todo) ?? todo);
          // Typing another input changes the file only when the template takes one.
          const instead = todos.length === 0 || !workflow.progressFile.includes('{input}')
            ? 'Start it with the todo that lists the phases.'
            : `${todos.join(' and ')} ${todos.length === 1 ? 'names' : 'name'} it as ${todos.length === 1 ? 'its' : 'their'} spec: type ${typed.join(' or ')}.`;
          throw fieldError('input', `${definition.progressFile} has no "## Phase N" sections, so this run could never finish: its closing Test step checks that every phase's tasks are ticked. ${instead}`);
        }
      }
    }

    const reviewed = await inspectLaunch(definition);
    if ((inspected && inspected.digest !== reviewed.digest) || workflowStore.get(workflow.id)?.revision !== workflow.revision)
      throw new PipelineError('Workflow or dependencies changed. Refresh Run workflow.',409);
    // Everything that can refuse the run has been checked. An attached start records where it will
    // publish first, so the place is held against other starts and is found again after a failure.
    if (publication) {
      reservation.placement = requestStore.setPlacement(body.requestId, { worktreePath: names.worktreePath, homePath, startRepository },
        { from: PROVISIONING_STATES.RESERVED }).placement;
    }
    // Main's changes are recorded before the task exists: the task must start from the commit they were made on.
    let moved = null;
    if (taskPlan && moveMain) {
      const first = taskPlan.worktrees[0];
      try {
        moved = await snapshotMainChanges({ repoPath: checkoutPath, execFile: runExecFile });
      } catch (err) {
        throw new PipelineError(`Main's uncommitted changes could not be read: ${String(err?.message || err)}`, 409);
      }
      // The todo must be one of the changes that move: one Git ignores stays in Main.
      if (definition.progressFile !== null && !moved.paths.includes(definition.progressFile) && !(await hasCommittedFile({ repoPath: checkoutPath, progressFile: definition.progressFile, execFile: runExecFile }))) {
        throw new PipelineError(`${definition.progressFile} is ignored by Git in ${startRepository}, so it would not move with Main's uncommitted changes. Commit it, or stop ignoring it.`, 409);
      }
      if (first.startBranch !== null && first.startBranch !== undefined) {
        const tip = (await runGit(runExecFile, ['-C', checkoutPath, 'rev-parse', '--verify', `refs/heads/${first.startBranch}^{commit}`])).stdout.trim();
        if (tip !== moved.parent) {
          throw new PipelineError(`Main of ${startRepository} is not at the latest commit of ${first.startBranch}, which the task starts from, so its uncommitted changes cannot move into it. Put Main on ${first.startBranch}, or commit the changes.`, 409);
        }
      }
    }
    // Only now is the task's worktree created.
    if (taskPlan) {
      requestStore.setTaskId(body.requestId, taskPlan.id);
      reservation.taskId = taskPlan.id;
      try {
        task = await taskService.createPlanned(taskPlan);
      } catch (err) {
        if (!Number.isInteger(err?.status)) throw err;
        throw new PipelineError(err.message, err.status);
      }
    }
    if (moved) {
      // The task holds the changes first; Main is cleared only once it does, and only if it is still as recorded.
      const worktreeOf = task.worktrees?.find(entry => entry.repository === startRepository)?.worktreePath ?? task.worktreePath;
      try {
        await applyMainChanges({ worktreePath: worktreeOf, snapshot: moved, execFile: runExecFile });
      } catch (err) {
        throw new PipelineError(`The task "${task.title}" was made, but Main's uncommitted changes could not be moved into it: ${String(err?.message || err)}. Nothing was removed from Main.`, 409);
      }
    }
    if (taskPlan) {
      // The destination has a new path and may have a new commit. Compare the
      // documents and decisions against the original source before clearing Main.
      const destination = await inspectLaunch(definition, reviewed.body.identity);
      if (destination.digest !== reviewed.digest)
        throw new PipelineError('The task has different dependency files. Review the new task before starting.', 409);
    }
    if (moved) {
      try {
        await clearMainChanges({ repoPath: checkoutPath, snapshot: moved, execFile: runExecFile });
      } catch (err) {
        throw new PipelineError(`Main's uncommitted changes are in the task "${task.title}", but could not be removed from Main: ${String(err?.message || err)}. The run was not started; start it in that task.`, 409);
      }
    }

    let worktreeState = taskPlan || worktree ? 'external' : 'not_created';
    // A task owns its worktree, so to the run it is one that already existed: never removed by the run.
    let baseCommit = reviewed.body.identity.reviewBase ?? (forNewTask ? task.baseCommit : worktree ? worktree.head : null);
    let attachments = [];
    if (publication) {
      // The engine creates a selector-free run's checkout when it starts; an attached run needs it before publication.
      if (worktreeState === 'not_created') {
        baseCommit = await ensureRunCheckout({ homePath, names, projectPath: project.path });
        worktreeState = 'present';
      }
      ({ attachments } = await publishAttachments({
        checkoutPath: names.worktreePath, notesDir: definition.notesDir, attemptId: publication.attemptId, files: publication.files, execFile,
      }));
    }
    const discardBatch = async () => {
      if (attachments.length) {
        await removeManagedAttachments({
          checkoutPath: names.worktreePath,
          notesDir: definition.notesDir,
          files: attachments.map(({ name, sizeBytes, digest }) => ({ name, sizeBytes, digest })),
        });
      }
    };

    // The checks above awaited, so another start may have taken this worktree since. The refusal and
    // the insert stay together so no other request runs between them. An attached start also
    // awaited its publication, so it refreshes the listing and Git readability first; an
    // attachment-free start keeps its original timing (no further Git reads).
    if (worktree && !publication) {
      const taken = worktreeRefusal(worktree, { readable: true }, runStore.list(), reservedElsewhere(body.requestId).paths);
      if (taken) throw new PipelineError(taken.message, 409, undefined, { reasons: [taken] });
    }
    if (worktree && publication) {
      const refreshed = (await listWorktrees({ projectPath: checkoutPath, execFile: runExecFile }))
        .find(candidate => candidate.path === worktree.path) ?? null;
      if (!refreshed || refreshed.missing) {
        await discardBatch();
        throw new PipelineError(
          refreshed?.missing ? "This task's files are no longer on disk." : 'Worktree not found for this project',
          refreshed?.missing ? 409 : 404,
        );
      }
      let changes;
      try {
        changes = await readWorktreeChanges({ worktreePath: refreshed.path, execFile: runExecFile });
      } catch (error) {
        // A checkout Git can no longer open (corrupt index, for example) is refused as unreadable
        // at publication, not left to 500 after the batch was already written.
        console.error(`[pipelines] could not re-read worktree after attachment publication path=${refreshed.path}`, error);
        changes = { readable: false };
      }
      const taken = worktreeRefusal(refreshed, changes, runStore.list(), reservedElsewhere(body.requestId).paths);
      if (taken) {
        await discardBatch();
        throw new PipelineError(taken.message, 409, undefined, { reasons: [taken] });
      }
    }
    if (publication && requestStore.get(body.requestId)?.provisioningState !== PROVISIONING_STATES.RESERVED) {
      await discardBatch();
      throw new PipelineError('This start was closed before its files were published.', 409);
    }

    let run;
    try {
      run = runStore.create({
        qualitySnapshot: {digest:reviewed.digest,body:reviewed.body},
        ...(body.objective && { objective: body.objective }),
        id: runId,
        requestId: body.requestId,
        workflowId: workflow.id,
        project: project.name,
        host: runHost,
        input,
        status: 'pending',
        stopReason: null,
        currentStepIndex: 0,
        error: null,
        definition,
        steps: definition.steps.map(() => pendingStep()),
        homePath,
        worktreePath: names.worktreePath,
        worktreeBranch: names.branch,
        baseCommit,
        worktreeState,
        worktreeDetail: null,
        inputRequest: null,
        taskId: task ? task.id : null,
        attachments,
        finishedAt: null,
      }, {
        team,
        mixed: Object.keys(effectiveOverrides).length > 0,
        workload: workloadKey(task ? task.worktrees.map(w => w.repository) : [homePath], workflow.progressFile, input),
        reserve: deps.teamScoring?.trials.reserve,
      });
    } catch (err) {
      if (/requestId already exists/i.test(String(err?.message || err))) {
        const raced = runStore.getByRequestId(body.requestId);
        if (raced) return { run: raced, status: 200 };
      }
      await discardBatch();
      throw err;
    }
    requestStore.transition(body.requestId, { from: PROVISIONING_STATES.RESERVED, to: PROVISIONING_STATES.PUBLISHED });

    // The new run takes the place of a finished one that was still shown there.
    for (const other of runStore.list()) {
      if (other.id !== run.id && other.status === 'complete' && other.worktreeState === 'external' && other.worktreePath === run.worktreePath) {
        runStore.update(other.id, { worktreeState: 'released', worktreeDetail: null });
      }
    }

    return { run, status: 201 };
  }

  router.post(`${BASE}/runs/preflight`, route(async (req,res) => {
    if (!req.body || typeof req.body !== 'object' || Array.isArray(req.body)) throw fieldError('body','Expected a launch preview');
    const {intent,attachments,...choices} = req.body;
    if (typeof intent?.input === 'string') intent.input = normalizeRunInput(intent.input);
    const errors = [...validateRunStartBody(intent), ...choiceErrors(choices,false),
      ...(attachments === undefined ? [] : attachmentErrors(attachments))];
    if (errors.length) throw fieldErrors(errors);
    const query = queryFor(req,{
      sortFields:['id'], defaultSort:'id,asc',
      filters:['critical','available'].map(name => ({name,parse(value) {
        if (!['true','false'].includes(value)) throw fieldError(name,'Use true or false');
        return value === 'true';
      }})),
    });
    const {digest,pendingCount,body} = await provisionRun(intent,{taskId:null},null,
      attachments === undefined ? choices : {...choices,attachments});
    const visible = body.dependencies.filter(d => Object.entries(query.filters).every(([k,v]) => d[k] === v));
    res.json({digest,ready:pendingCount === 0,pendingCount,...paginate(visible,query),
      ...(body.adaptive && {adaptive:previewView(body.adaptive)})});
  }));

  router.post(`${BASE}/runs`, route(async (req, res) => {
    let staged = null;
    const contentType = req.headers['content-type'] ?? '';
    if (/multipart\/form-data/i.test(contentType)) {
      try {
        fs.mkdirSync(attachmentStagingRoot, { recursive: true, mode: 0o700 });
        staged = await parsePipelineStartMultipart(req, { stagingRoot: attachmentStagingRoot });
        req.body = staged.run;
      } catch (err) {
        if (err?.code === 'pipeline_multipart') {
          throw new PipelineError(err.message || 'Multipart start failed.', err.status || 400, err.errors);
        }
        throw err;
      }
    }

    // The start publishes from staging, so this attempt's staging is removed once the start has
    // ended, before it is answered: published, replayed, or failed and recorded on its reservation.
    let outcome;
    try {
      outcome = await startRun(req, staged);
    } finally {
      if (staged) await cleanupAttempt(attachmentStagingRoot, staged.attemptId);
    }
    res.status(outcome.status).json(outcome.view);

    if (outcome.status === 201 && engine && typeof engine.start === 'function') {
      const runId = outcome.run.id;
      scheduleStart(() => {
        Promise.resolve(engine.start(runId)).catch(err => {
          console.warn(
            `[pipelines] engine.start failed runId=${runId} traceId=${req.pipelinesTraceId} error=${err?.message || err}`,
          );
        });
      });
    }
  }));

  /**
   * What a failed start leaves behind. A definitive rejection before anything was provisioned
   * releases the reservation, so the same ID and body can be sent again. An attached start that
   * had recorded its checkout or created its task is kept as `failed`, and its problem names the
   * reservation, so the owner can retry it with the same ID or close it. An adaptive start is kept
   * the same way: its request is measured, also when it never became a run.
   */
  function settleFailedStart(requestId, error, { attached, adaptive }) {
    const current = requestStore.get(requestId);
    if (!current || runStore.getByRequestId(requestId)) return error;
    const taskExists = current.taskId !== null && Boolean(taskStore.get(current.taskId));
    if (!taskExists && current.placement === null) {
      requestStore.release(requestId);
      return error;
    }
    if (!attached && !adaptive) return error;
    const failed = requestStore.transition(requestId, { from: PROVISIONING_STATES.RESERVED, to: PROVISIONING_STATES.FAILED }) ?? current;
    const reservation = { requestId, runId: failed.runId, taskId: failed.taskId, provisioningState: failed.provisioningState };
    if (error instanceof PipelineError) {
      error.extra = { ...error.extra, reservation };
      return error;
    }
    if (error instanceof AttachmentPublishError) return new PipelineError(error.message, error.status, error.errors, { reservation });
    return Object.assign(new PipelineError(`The ${attached ? 'attached ' : ''}start could not be provisioned. Retry it to resume.`, 500, undefined, { reservation }), { cause: error });
  }

  /** @returns {Promise<{ run: object, status: 200 | 201, view: object }>} */
  async function startRun(req, staged) {
    let body = req.body;
    if (typeof body?.input === 'string') body.input = normalizeRunInput(body.input);
    const fields = body && typeof body === 'object' && !Array.isArray(body) ? {...body} : body;
    const errors = [];
    if (fields && Object.hasOwn(fields,'preflight')) {
      errors.push(...choiceErrors(fields.preflight,true));
      delete fields.preflight;
    }
    errors.push(...validateRunStartBody(fields));
    if (errors.length) throw fieldErrors(errors);

    // The private instance authenticates the browser. Programmatic launches cannot
    // supply owner choices even if a caller knows the digest of a valid preview.
    if (body.preflight?.decisions.length &&
        (!req.get?.('Origin') || req.get('Sec-Fetch-Site') !== 'same-origin')) {
      throw new PipelineError('Use the owner browser to confirm dependency decisions.', 403);
    }
    const { requestId } = body;
    const existing = runStore.getByRequestId(requestId);
    // Every adaptive run is measured. A replay asks the recorded run, whose workflow may be gone by now.
    const adaptive = existing ? existing.definition.adaptive !== undefined : isAdaptiveWorkflow(workflowStore.get(body.workflowId));
    if (adaptive && body.objective === undefined) body = { ...body, objective: defaultObjective() };
    const attachmentIdentities = staged?.files?.length
      ? staged.files.map(file => ({ name: file.name, sizeBytes: file.sizeBytes, digest: file.digest }))
      : undefined;
    const reviewHash = body.preflight && createHash('sha256').update(JSON.stringify(body.preflight)).digest('hex');
    const params = serializeStartParams({ ...body, reviewHash, attachments: attachmentIdentities });
    let reservation = requestStore.get(requestId);
    if (!reservation && existing) throw reusedRequest();
    if (!reservation) reservation = requestStore.reserve(requestId, params);
    else {
      try {
        reservation = requestStore.assertMatchingParams(requestId, params);
      } catch (err) {
        if (err?.code === 'request_conflict') throw reusedRequest();
        throw err;
      }
    }
    if (reservation.provisioningState === PROVISIONING_STATES.CLOSED) {
      throw new PipelineError('This requestId was closed and cannot be reused', 409);
    }

    const pending = startsInFlight.get(requestId);
    if (pending) {
      const { run, view } = await pending;
      return { run, status: 200, view };
    }
    // A run is recorded only once its batch is published, so a recorded run answers a matching replay.
    if (existing) return { run: existing, status: 200, view: await asRunView(existing) };

    if (reservation.runId === null) {
      reservation = requestStore.assignRunId(requestId, randomUUID());
    }
    // A failed attached start is retried under the same reservation, task and checkout.
    if (reservation.provisioningState === PROVISIONING_STATES.FAILED) {
      const reopened = requestStore.transition(requestId, { from: PROVISIONING_STATES.FAILED, to: PROVISIONING_STATES.RESERVED });
      if (!reopened) throw new PipelineError('This start changed while it was being retried. Try again.', 409);
      reservation = reopened;
    }
    const publication = attachmentIdentities ? { attemptId: staged.attemptId, files: staged.files } : null;

    const start = Promise.resolve().then(async () => {
      try {
        const { run, status } = await provisionRun(body, reservation, publication);
        return { run, status, view: await asRunView(run) };
      } catch (error) {
        throw settleFailedStart(requestId, error, { attached: publication !== null, adaptive });
      } finally {
        startsInFlight.delete(requestId);
      }
    });
    startsInFlight.set(requestId, start);
    return start;
  }

  router.get(`${BASE}/runs/:id`, route(async (req, res) => {
    if (!isUuid(req.params.id)) throw new PipelineError('Run not found', 404);
    const run = runStore.get(req.params.id);
    if (!run) throw new PipelineError('Run not found', 404);
    res.json(await asRunView(run));
  }));

  function loadRun(id) {
    if (!isUuid(id)) throw new PipelineError('Run not found', 404);
    const run = runStore.get(id);
    if (!run) throw new PipelineError('Run not found', 404);
    return run;
  }

  /** Carries out an owner action and answers the run as it then stands. */
  async function performOwnerAction(req, action, ...args) {
    loadRun(req.params.id);
    if (!engine || typeof engine[action] !== 'function') {
      throw new PipelineError(`Run ${action} is not available`, 500);
    }
    try {
      await engine[action](req.params.id, ...args);
    } catch (err) {
      mapEngineActionError(err);
    }
    const updated = runStore.get(req.params.id);
    if (!updated) throw new PipelineError('Run not found', 404);
    return updated;
  }

  async function runOwnerAction(req, res, action, ...args) {
    res.json(await asRunView(await performOwnerAction(req, action, ...args)));
  }

  /** What the terminal layer says it closed and could not close. */
  function requireClosedTerminals(result) {
    for (const field of ['closed', 'notClosed']) {
      if (!Array.isArray(result?.[field]) || result[field].some(id => typeof id !== 'string' || id.trim() === '')) {
        throw new TypeError(`closeRunTerminals: ${field} must be a list of session ids`);
      }
    }
    return { terminalsClosed: result.closed, terminalsNotClosed: result.notClosed };
  }

  router.post(`${BASE}/runs/:id/stop`, route(async (req, res) => {
    await runOwnerAction(req, res, 'stop');
  }));

  /** Reassigns a run's team or one step's agent; returns the updated run. */
  async function changeRunTeam(runId, body) {
    const run = loadRun(runId);
    const errors = validateTeamChange(body);
    if (errors.length) throw fieldErrors(errors);
    const { expectedUpdatedAt, teamId, stepOverrides = {} } = body;
    const conflict = () => new PipelineError('The run changed. Review its current assignments before trying again.', 409);
    if (run.updatedAt !== expectedUpdatedAt) throw conflict();
    const stopped = computeActions(run).resume;
    const developmentOptOut = body.developmentOptOut ?? run.definition.developmentOptOut;
    if (body.nextIteration && !isLiveAssignmentStatus(run.status)) throw conflict();
    if (!stopped && body.developmentOptOut !== undefined) {
      throw new PipelineError('Stop the run to change its automatic development setting.', 409);
    }
    if (run.definition.adaptive && developmentOptOut) {
      throw new PipelineError('An Adaptive run cannot opt out of automatic development.', 409);
    }
    const developer = stopped && developmentPolicy
      ? await checkDevelopment(() => remainingDeveloper(run, {
        select: selection => developmentPolicy.select({ ...selection, agents: agentStore.list() }),
        selectAdaptive,
        checkRoot: developmentPolicy.checkRoot,
      }, developmentOptOut)) : null;
    const managed = step => developmentNode(step) && (stopped ? developer !== null
      : developmentPolicy?.owns(step.agent.launchCommand));
    for (const step of run.definition.steps) {
      if (Object.hasOwn(stepOverrides, step.name) && managed(step)) {
        throw new PipelineError(step.name + ' uses automatic development. To choose an individual agent, opt out in Change team while stopped.', 409);
      }
    }
    if (!stopped && !body.nextIteration) {
      const names = Object.keys(stepOverrides);
      if (!isLiveAssignmentStatus(run.status)
        || teamId !== undefined || names.length !== 1) {
        throw new PipelineError('Only one step can change agents while the run is active', 409);
      }
      const [name] = names;
      const index = run.definition.steps.findIndex(step => step.name === name);
      const timing = liveAgentChangeTiming(run.status, run.definition.steps, run.steps, run.currentStepIndex, index);
      if (timing === null) throw fieldError('stepOverrides', 'Choose a workflow step with work remaining');
      const override = stepOverrides[name];
      const agent = agentStore.get(typeof override === 'string' ? override : override.agentId);
      if (!agent) throw fieldError('stepOverrides', 'Choose an existing agent for the step');
      requireSoloDeveloper(developmentOptOut, run.definition.steps[index], agent);
      requireIndependentVerifier(run, run.definition.steps[index], agent);
      const replacement = attributedAgent(agentAtOverrideEffort(agent, override), 'override', null);
      const { nextAgent, nextAgentRound, ...step } = run.definition.steps[index];
      if (agent.id === (nextAgent ?? step.agent).id && replacement.launchCommand === (nextAgent ?? step.agent).launchCommand) return run;

      const progress = [...run.steps];
      let assignment = step;
      if (agent.id !== step.agent.id || replacement.launchCommand !== step.agent.launchCommand) {
        if (timing === 'dispatch') {
          progress[index] = progressForAgent(progress[index], step.agent, replacement);
          assignment = { ...step, agent: replacement };
        } else {
          assignment = { ...step, nextAgent: replacement };
        }
      }
      const label = run.definition.team ? { ...run.definition.team, changed: true } : null;
      const steps = run.definition.steps.map((item, i) => i === index ? assignment : item);
      const updated = runStore.update(run.id, { definition: { ...run.definition, team: label, steps }, steps: progress },
        { expectedUpdatedAt, mixed: agent.id !== step.agent.id || replacement.launchCommand !== step.agent.launchCommand, team: null });
      if (!updated) throw conflict();
      return updated;
    }
    const team = teamId === undefined ? null : teamStore.get(teamId);
    if (teamId !== undefined && !team) throw fieldError('teamId', 'Choose an existing team');
    const first = firstReassignableStep(run.definition.steps, run.currentStepIndex);
    const eligible = run.definition.steps.slice(first).filter(step => step.kind === 'node');
    if (Object.keys(stepOverrides).some(name => !eligible.some(step => step.name === name))) {
      throw fieldError('stepOverrides', 'Choose a current or later workflow step');
    }
    if (team) {
      const missing = missingTeamRoles(eligible.filter(step => !managed(step)), team);
      if (missing.length > 0) {
        throw fieldError('teamId', `Team "${team.name}" is missing required roles: ${missing.join(', ')}`);
      }
    }

    // Keep the entire in-flight loop on its original lineup, including nodes
    // that have not dispatched yet. A later independent step can start fresh.
    const roundEnd = body.nextIteration ? run.definition.steps.findLastIndex((step, index) =>
      index >= run.currentStepIndex && step.repeat.mode === 'loop_back'
      && step.repeat.toStepIndex <= run.currentStepIndex) : -1;
    const progress = [...run.steps];
    const steps = run.definition.steps.map((step, index) => {
      if (index < first || step.kind !== 'node') return step;
      if (managed(step)) return stopped ? replaceRemainingAgent(run, index, progress, developer) : step;
      if (!Object.hasOwn(stepOverrides, step.name) && !(team && step.role)) {
        requireSoloDeveloper(developmentOptOut, step, step.nextAgent ?? step.agent);
        return step;
      }
      const id = assignedAgentId(step, team, stepOverrides);
      const agent = id && agentStore.get(id);
      if (!agent) throw fieldError('stepOverrides', `Choose an agent for ${step.name}`);
      const source = Object.hasOwn(stepOverrides, step.name) ? 'override' : 'team';
      const replacement = snapshotNodeAgent(agent, source, team, step.role, agentStore, stepOverrides[step.name]);
      requireSoloDeveloper(developmentOptOut, step, replacement);
      requireIndependentVerifier(run, step, replacement);
      if (index <= roundEnd) return { ...step, nextAgent: replacement, nextAgentRound: true };
      if (body.nextIteration && index === run.currentStepIndex && progress[index].status !== 'pending') {
        return { ...step, nextAgent: replacement };
      }
      return replaceRemainingAgent(run, index, progress, replacement);
    });
    const selected = team && steps.some((step, index) => step !== run.definition.steps[index]
      && (step.nextAgent ?? step.agent).assignment?.teamId === team.id);
    // The label follows the team chosen here; overriding steps alone keeps the name the run had.
    const label = team ? { name: team.name, changed: true }
      : run.definition.team ? { name: run.definition.team.name, changed: true } : null;
    const definition = { ...run.definition, team: label, steps };
    if (developmentOptOut !== undefined) definition.developmentOptOut = developmentOptOut;
    const updated = runStore.update(run.id, { definition, steps: progress },
      { expectedUpdatedAt, mixed: true, team: selected ? team : null });
    if (!updated) throw conflict();
    return updated;
  }

  router.put(`${BASE}/runs/:id/team`, route(async (req, res) => {
    res.json(await asRunView(await changeRunTeam(req.params.id, req.body)));
  }));

  router.post(`${BASE}/runs/:id/resume`, route(async (req, res) => {
    await runOwnerAction(req, res, 'resume');
  }));

  router.post(`${BASE}/runs/:id/continue`, route(async (req, res) => {
    loadRun(req.params.id);
    const errors = validateRunContinueBody(req.body);
    if (errors.length > 0) throw fieldErrors(errors);
    // No grant: a client from before pause-bound grants still means the current pause.
    const grant = req.body === undefined || Object.keys(req.body).length === 0 ? undefined
      : { stepIndex: req.body.stepIndex, roundsCompleted: req.body.roundsCompleted,
        ...(req.body.extraRounds === undefined ? {} : { extraRounds: req.body.extraRounds }),
        ...(req.body.phaseGranted === undefined ? {} : { phaseGranted: req.body.phaseGranted }) };
    await runOwnerAction(req, res, 'continue', grant);
  }));

  // The owner finishes a run paused at its closing verification step with items still open.
  // Not offered to the assistant or any agent: it is not among the run actions they can propose.
  router.post(`${BASE}/runs/:id/finish`, route(async (req, res) => {
    // Refuses callers without browser provenance. A local process can forge these headers.
    if (!req.get('Origin') || req.get('Sec-Fetch-Site') !== 'same-origin')
      throw new PipelineError('Finish this run in the owner browser.', 403);
    loadRun(req.params.id);
    const errors = validateRunFinishBody(req.body);
    if (errors.length > 0) throw fieldErrors(errors);
    await runOwnerAction(req, res, 'finish');
  }));

  router.post(`${BASE}/runs/:id/answer`, route(async (req, res) => {
    loadRun(req.params.id);
    const errors = validateRunAnswerBody(req.body);
    if (errors.length > 0) throw fieldErrors(errors);
    await runOwnerAction(req, res, 'answer', req.body.answer);
  }));

  router.post(`${BASE}/runs/:id/approve`, route(async (req, res) => {
    loadRun(req.params.id);
    const errors = validateRunApproveBody(req.body);
    if (errors.length) throw fieldErrors(errors);
    await runOwnerAction(req, res, 'approve');
  }));

  router.post(`${BASE}/runs/:id/send-back`, route(async (req, res) => {
    loadRun(req.params.id);
    const errors = validateRunSendBackBody(req.body);
    if (errors.length) throw fieldErrors(errors);
    await runOwnerAction(req, res, 'sendBack', req.body.comment);
  }));

  /**
   * Close run for an attached start that never published. The reservation is fenced first, so
   * neither a replay nor an attempt still finishing can publish under it. Then only the files
   * CodeDeck manages are cleared. A checkout the start created for itself is removed as a run's
   * own worktree is, and kept when Git refuses; a task's or Main's checkout is left as it is.
   */
  async function closeReservation(reservation) {
    const { requestId } = reservation;
    if (startsInFlight.has(requestId)) throw new PipelineError('This start is still being provisioned. Wait for it to finish.', 409);
    const closed = requestStore.transition(requestId, { from: reservation.provisioningState, to: PROVISIONING_STATES.CLOSED });
    if (!closed) throw new PipelineError('This start changed while it was being closed. Try again.', 409);
    const view = { requestId, runId: closed.runId, taskId: closed.taskId, provisioningState: closed.provisioningState, worktree: null, terminalsClosed: [], terminalsNotClosed: [] };
    const { placement } = closed;
    if (placement === null) return view;
    const { worktreePath, homePath } = placement;
    await removeManagedAttachments({
      checkoutPath: worktreePath,
      notesDir: `.codedeck/runs/${closed.runId.slice(0, 8)}`,
      files: reservedAttachmentIdentities(closed.params),
    });
    view.worktree = { path: worktreePath, state: 'external', detail: null };
    if (JSON.parse(closed.params).place.kind !== 'new') return view;
    const owned = (await listWorktrees({ projectPath: homePath, execFile })).some(candidate => candidate.path === worktreePath);
    if (!owned) return { ...view, worktree: { ...view.worktree, state: 'not_created' } };
    const removed = await removeWorktree({ homePath, worktreePath, execFile });
    view.worktree = removed?.ok
      ? { path: worktreePath, state: 'removed', detail: null }
      : { path: worktreePath, state: 'removal_blocked', detail: String(removed?.detail || 'git worktree remove failed').slice(0, 2000) };
    return view;
  }

  // Close run. Only this, the owner's own action, closes the terminals the run used: a run closed because
  // another one started in its place, or because its task was finished, is not closed here.
  router.post(`${BASE}/runs/:id/cleanup`, route(async (req, res) => {
    if (isUuid(req.params.id) && !runStore.get(req.params.id)) {
      const reservation = requestStore.getByRunId(req.params.id);
      if (reservation && [PROVISIONING_STATES.RESERVED, PROVISIONING_STATES.FAILED].includes(reservation.provisioningState)) {
        return res.json(await closeReservation(reservation));
      }
    }
    const closed = await performOwnerAction(req, 'cleanup');
    // A run whose own worktree could not be removed is still on screen, and keeps its terminals.
    const terminals = isOpenRun(closed) ? { closed: [], notClosed: [] }
      : await closeRunTerminals(closed, runStore.list().filter(isOpenRun));
    res.json({ ...(await asRunView(closed)), ...requireClosedTerminals(terminals) });
  }));

  // What the run's agents were asked to settle themselves, in the order it happened.
  router.get(`${BASE}/runs/:id/decisions`, route((req, res) => {
    const run = loadRun(req.params.id);
    const query = parseCollectionQuery(req.query, { sortFields: DECISION_SORT, defaultSort: 'createdAt,asc', filters: [STEP_FILTER] });
    const stepIndex = query.filters.stepIndex ?? null;
    const total = decisionStore.count(run.id, stepIndex);
    const records = decisionStore.list(run.id, {
      offset: query.page * query.size,
      limit: query.size,
      direction: query.direction,
      stepIndex,
    });
    res.json({
      data: records.map(decisionView),
      page: {
        currentPage: query.page,
        size: query.size,
        totalElements: total,
        totalPages: Math.ceil(total / query.size),
        hasNextPage: (query.page + 1) * query.size < total,
      },
    });
  }));

  // What the owner answered when an agent asked, in the order the answers were given.
  router.get(`${BASE}/runs/:id/answers`, route((req, res) => {
    const run = loadRun(req.params.id);
    const query = parseCollectionQuery(req.query, { sortFields: REVIEW_SORT, defaultSort: 'createdAt,asc', filters: [STEP_FILTER] });
    // A run has a handful of answers at most; the store returns them oldest first.
    const all = answerStore.list(run.id, { stepIndex: query.filters.stepIndex ?? null });
    const ordered = query.direction === 'desc' ? all.reverse() : all;
    const total = ordered.length;
    res.json({
      data: ordered.slice(query.page * query.size, (query.page + 1) * query.size)
        .map(({ id, stepIndex, stepName, pass, questions, answer, createdAt }) => ({ id, stepIndex, stepName, pass, questions, answer, createdAt })),
      page: { currentPage: query.page, size: query.size, totalElements: total, totalPages: Math.ceil(total / query.size), hasNextPage: (query.page + 1) * query.size < total },
    });
  }));

  // The owner's approvals and send-backs, in the order they were given.
  router.get(`${BASE}/runs/:id/reviews`, route((req, res) => {
    const run = loadRun(req.params.id);
    const query = parseCollectionQuery(req.query, { sortFields: REVIEW_SORT, defaultSort: 'createdAt,asc', filters: [STEP_FILTER] });
    const stepIndex = query.filters.stepIndex;
    // A run has at most a handful of reviews; the store returns them oldest first.
    const all = reviewStore.list(run.id).filter(review => stepIndex === undefined || review.stepIndex === stepIndex);
    const ordered = query.direction === 'desc' ? all.reverse() : all;
    const total = ordered.length;
    res.json({
      data: ordered.slice(query.page * query.size, (query.page + 1) * query.size)
        .map(({ id, stepIndex: index, stepName, attempt, verdict, comment, createdAt }) => ({ id, stepIndex: index, stepName, attempt, verdict, comment, createdAt })),
      page: { currentPage: query.page, size: query.size, totalElements: total, totalPages: Math.ceil(total / query.size), hasNextPage: (query.page + 1) * query.size < total },
    });
  }));

  router.get(`${BASE}/runs/:id/audit`, route((req, res) => {
    const run = loadRun(req.params.id);
    const query = parseCollectionQuery(req.query, {sortFields:['id'], defaultSort:'id,asc', filters:[{
      name:'stepIndex', parse(value) {
        if (typeof value !== 'string' || !/^\d+$/.test(value) || Number(value) > 32) throw fieldError('stepIndex','Use a step index from 0 to 32');
        return Number(value);
      },
    }]});
    res.json(runStore.auditPage(run.id,{...query, stepIndex:query.filters.stepIndex ?? null}));
  }));

  router.get(`${BASE}/runs/:id/notes`, route((req, res) => {
    const run = loadRun(req.params.id);
    const query = parseCollectionQuery(req.query, { sortFields: NOTE_SORT, defaultSort: 'createdAt,asc', filters: [{
      name: 'stepIndex',
      parse: value => {
        if (typeof value !== 'string' || !/^\d+$/.test(value) || !Number.isSafeInteger(Number(value)) || Number(value) > 32) throw fieldError('stepIndex', 'Use a non-negative step index');
        return Number(value);
      },
    }] });
    const stepIndex = query.filters.stepIndex ?? null;
    const total = noteStore.count(run.id, stepIndex);
    const records = noteStore.list(run.id, { offset: query.page * query.size, limit: query.size, direction: query.direction, stepIndex });
    res.json({
      data: records.map(({ id, stepIndex: index, stepName, attempt, pass, status, summary, content, createdAt }) => ({ id, stepIndex: index, stepName, attempt, pass, status, summary, content, createdAt })),
      page: { currentPage: query.page, size: query.size, totalElements: total, totalPages: Math.ceil(total / query.size), hasNextPage: (query.page + 1) * query.size < total },
    });
  }));

  router.get(`${BASE}/runs/:id/quality`, route(async (req, res) => {
    const unknownParams = Object.keys(req.query ?? {});
    if (unknownParams.length > 0) {
      throw fieldErrors(unknownParams.map(field => ({ field, message: 'Unknown query parameter' })));
    }
    const run = loadRun(req.params.id);
    const repositories = [];
    if (run.host === 'local') {
      const task = run.taskId ? taskStore.get(run.taskId) : null;
      const candidates = task
        ? await Promise.all(task.worktrees.filter(w => ['active', 'pr_open'].includes(w.state)).map(async w => ({
            repository: w.repository,
            worktreePath: w.worktreePath,
            baseCommit: await findRunBase({ ...w, execFile: deps.execFile ?? defaultExecFile }),
            originalBaseCommit: w.baseCommit,
            progressFile: w.worktreePath === run.worktreePath ? run.definition.progressFile : null,
          })))
        : [{
            repository: run.project,
            worktreePath: run.worktreePath,
            baseCommit: run.baseCommit,
            progressFile: run.definition.progressFile,
          }];
      for (const entry of candidates) {
        if (entry.worktreePath && fs.existsSync(entry.worktreePath)) {
          repositories.push(entry);
        }
      }
    }
    // The engine's own candidate builder: a review is judged stale against the identity it recorded.
    const reviewCandidate = run.host === 'local' ? async () => {
      try {
        return await createLocalReviewCandidate({ listRunPlaces: runPlaces })(run);
      } catch (error) {
        console.warn(`[pipeline-quality] run=${run.id} review candidate unavailable: ${error?.message || error}`);
        return { digest: null, repositories: [] };
      }
    } : undefined;
    const summary = await summarizeRunQuality({
      run,
      reviewCandidate,
      ...(run.definition.closureCapability === 'delivery-v1' && {
        deliveryManifest: () => createLocalManifest({listRunPlaces:runPlaces,qualityStore:runStore.quality})(run),
      }),
      allRuns: runStore.list(),
      qualityStore: runStore.quality,
      repositories,
      execFile: deps.execFile ?? defaultExecFile,
      fs: deps.dependencyFs,
    });
    res.json(summary);
  }));

  // The owner defers one check of a run (an owner check, an accepted flaky suite). Agents and
  // scripts cannot: the private instance authenticates the browser, as for launch decisions.
  router.post(`${BASE}/runs/:id/quality/dispositions`, route((req, res) => {
    if (!req.get('Origin') || req.get('Sec-Fetch-Site') !== 'same-origin')
      throw new PipelineError('Record this decision in the owner browser.', 403);
    const run = loadRun(req.params.id);
    const errors = Object.keys(req.query ?? {}).map(field => ({ field, message: 'Unknown query parameter' }));
    const body = req.body;
    if (body === null || typeof body !== 'object' || Array.isArray(body)) {
      errors.push({ field: 'body', message: 'Send a JSON object with checkId and reason' });
    } else {
      for (const field of Object.keys(body)) {
        if (!['checkId', 'reason'].includes(field)) errors.push({ field, message: 'Unknown field' });
      }
      if (!isText(body.checkId) || body.checkId.trim().length > 200)
        errors.push({ field: 'checkId', message: 'Give the ID of the check to defer, up to 200 characters' });
      if (!isText(body.reason) || body.reason.trim().length > 500)
        errors.push({ field: 'reason', message: 'Say why the check is deferred, in up to 500 characters' });
    }
    if (errors.length) throw fieldErrors(errors);
    const result = recordOwnerDeferral({
      qualityStore: runStore.quality, runId: run.id, checkId: body.checkId.trim(), reason: body.reason.trim(),
    });
    if (result.error) {
      throw result.status === 400 ? fieldError('checkId', result.error) : new PipelineError(result.error, result.status);
    }
    res.status(result.replayed ? 200 : 201).json(result.data);
  }));

  router.get(`${BASE}/runs/:id/quality/records`, route((req, res) => {
    const run = loadRun(req.params.id);
    const query = queryFor(req, {
      sortFields: ['seq', 'createdAt'],
      defaultSort: 'seq,asc',
      filters: [
        {
          name: 'kind',
          parse: value => {
            if (typeof value !== 'string' || !QUALITY_EVENT_KINDS.has(value)) {
              throw fieldError('kind', `Use one of: ${[...QUALITY_EVENT_KINDS].join(', ')}`);
            }
            return value;
          },
        },
        {
          name: 'checkId',
          parse: value => {
            if (typeof value !== 'string' || !value.trim() || value.length > 128) {
              throw fieldError('checkId', 'Use 1–128 characters');
            }
            return value.trim();
          },
        },
        {
          name: 'status',
          parse: value => {
            if (typeof value !== 'string' || !value.trim() || value.length > 64) {
              throw fieldError('status', 'Use 1–64 characters');
            }
            return value.trim();
          },
        },
        {
          name: 'includeLinked',
          parse: value => {
            if (value !== 'true' && value !== 'false') {
              throw fieldError('includeLinked', 'Use true or false');
            }
            return value === 'true';
          },
        },
      ],
    });
    const includeLinked = query.filters.includeLinked ?? true;
    const runIds = includeLinked
      ? findTaskLineageRuns(run, runStore.list()).map(r => r.id)
      : [run.id];
    const result = runStore.quality.queryRecords({
      runIds,
      filters: {
        kind: query.filters.kind,
        checkId: query.filters.checkId,
        status: query.filters.status,
      },
      page: query.page,
      size: query.size,
      sort: `${query.field},${query.direction}`,
    });
    res.json({
      data: result.data,
      page: result.page,
      corruptRecords: result.corruptRecords,
    });
  }));

  router.use(BASE, (_req, _res, next) => next(new PipelineError('Pipelines endpoint not found', 404)));

  router.use((error, req, res, next) => {
    if (!req.originalUrl.startsWith(BASE)) return next(error);
    const status = error instanceof PipelineError
      ? error.status
      : error.type === 'entity.parse.failed' ? 400
        : error.type === 'entity.too.large' ? 413
          : 500;
    const isValidation = status === 400;
    const message = error instanceof PipelineError
      ? error.message
      : isValidation ? 'Malformed JSON body'
        : status === 413 ? 'Request body too large'
          : 'Pipelines request failed';
    const traceId = req.pipelinesTraceId ?? randomUUID();
    const route = `${req.method} ${String(req.originalUrl).split('?')[0]}`;
    // A refusal logs once with the route and the offending field names, never values.
    const fieldNames = Array.isArray(error.errors)
      ? [...new Set(error.errors.map(item => item?.field).filter(field => typeof field === 'string' && field !== ''))]
      : [];
    if (status >= 500) {
      console.error(`[pipelines] request failed status=${status} traceId=${traceId} route=${route}`, error);
    } else if (fieldNames.length) {
      console.warn(`[pipelines] request refused status=${status} traceId=${traceId} route=${route} fields=${fieldNames.join(',')}`);
    } else {
      console.warn(`[pipelines] request failed status=${status} traceId=${traceId} route=${route}`);
    }
    const fieldErrorsList = error.errors?.length
      ? error.errors
      : (isValidation ? [{ field: 'body', message }] : undefined);
    res.status(status).type('application/problem+json').json({
      type: 'about:blank',
      title: isValidation ? 'Validation Error' : status === 413 ? 'Payload Too Large' : 'Pipelines Error',
      status,
      detail: message,
      error: isValidation ? 'Validation Error' : status === 413 ? 'Payload Too Large' : 'Pipelines Error',
      message,
      timestamp: new Date().toISOString(),
      path: req.originalUrl.split('?')[0],
      ...(req.path.endsWith('/builtin-update') || req.path === BASE+'/runs' || req.path === BASE+'/runs/preflight' || /^\/api\/pipelines\/runs\/[^/]+\/quality(?:\/records|\/dispositions)?$/.test(req.path) || req.path.startsWith(BASE+'/improvements/quality') || req.path.startsWith(BASE+'/improvements/proposals/') || req.path === BASE+'/improvements/trusted-agents' || req.path === BASE+'/improvements/experiments/start' ? {instance:req.path} : {}),
      traceId,
      ...(fieldErrorsList ? { errors: fieldErrorsList } : {}),
      ...(error instanceof PipelineError && error.extra ? error.extra : {}),
    });
  });

  // What an approved assistant proposal does to a run: the same checks and engine calls as the
  // owner's buttons, returning the run's view. Errors keep their status (400, 404, 409).
  const ownerAction = async (runId, action, ...args) => asRunView(await performOwnerAction({ params: { id: runId } }, action, ...args));
  router.runActions = Object.freeze({
    stop: runId => ownerAction(runId, 'stop'),
    resume: runId => ownerAction(runId, 'resume'),
    // An answer is written for the run as it was; once it changed, the question may be another one.
    answer: async (runId, answer, expectedUpdatedAt) => {
      const run = loadRun(runId);
      const errors = validateRunAnswerBody({ answer });
      if (errors.length > 0) throw fieldErrors(errors);
      if (run.updatedAt !== expectedUpdatedAt) throw new PipelineError('The run changed after this answer was proposed. Ask the assistant again for its current question.', 409);
      return ownerAction(runId, 'answer', answer);
    },
    continue: async (runId, grant) => {
      loadRun(runId);
      const errors = validateRunContinueBody(grant);
      if (errors.length > 0) throw fieldErrors(errors);
      return ownerAction(runId, 'continue', grant);
    },
    changeTeam: async (runId, teamId, expectedUpdatedAt) => asRunView(await changeRunTeam(runId, { expectedUpdatedAt, teamId })),
  });

  router.startRun = async (body) => {
    const outcome = await startRun({ body: { ...body } }, null);
    if (outcome.status === 201 && engine && typeof engine.start === 'function') {
      const runId = outcome.run.id;
      scheduleStart(() => {
        Promise.resolve(engine.start(runId)).catch(err => {
          console.warn(`[pipelines] engine.start failed runId=${runId} error=${err?.message || err}`);
        });
      });
    }
    return outcome.view;
  };

  return router;
}
