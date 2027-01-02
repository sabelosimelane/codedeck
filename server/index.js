import { createWorkflowExperiments } from './pipelines/workflow-experiments.js';
import { createWorkflowExecutor, experimentCase, incompatibility } from './evals/workflow-executor.js';
import { createPerformanceMonitor, startPerformanceMonitor } from './pipelines/performance-monitor.js';
import { sourceFingerprint } from './pipelines/repair-evidence.js';
import CircuitBreaker from 'opossum';
import { createTeamTrials } from './pipelines/team-trials.js';
import { createTeamObservations } from './pipelines/team-observations.js';
import { createReviewCycle } from './pipelines/team-review-cycle.js';
import { createQualityLinks } from './pipelines/quality-links.js';
import { createImprovements } from './pipelines/improvements.js';
import express from 'express';
import { WebSocketServer } from 'ws';
import { createServer } from 'http';
import fs from 'fs/promises';
import path from 'path';
import { execFile, execFileSync } from 'child_process';
import * as fsSync from 'node:fs';
import os from 'node:os';
import db from './db.js';
import {
  handleWsConnection,
  reseedRemoteDetachedSessions,
  computeSessionHealth,
  computeStallReason,
  sanitizePreviewLine,
  attachBackgroundSessionAsync,
  backgroundSessionAvailableAsync,
} from './ws-handler.js';
import { createTerminalWorkflow } from './terminal-workflow.js';
import { findAgentProfile } from './agent-profiles/index.js';
import { createAgentStore } from './pipelines/agent-store.js';
import { createWorkflowStore } from './pipelines/workflow-store.js';
import { seedBuiltInWorkflows } from './pipelines/workflow-seed.js';
import { createSettingsStore } from './pipelines/settings-store.js';
import { createRunStore } from './pipelines/run-store.js';
import { createRequestStore } from './pipelines/request-store.js';
import { attachmentStagingRootFor, reconcileAttachmentStarts } from './pipelines/attachment-reconcile.js';
import { createDecisionStore } from './pipelines/decision-store.js';
import { createNoteStore } from './pipelines/note-store.js';
import { createPhaseRoundStore } from './pipelines/phase-round-store.js';
import { createReviewStore } from './pipelines/review-store.js';
import { createAnswerStore } from './pipelines/answer-store.js';
import { createRoleStore, createTeamStore, createTemplateStore, createStepPresetStore } from './pipelines/library-store.js';
import { migrateRolesAndWorkflows } from './pipelines/role-migration.js';
import { migrateAgentEfforts } from './pipelines/agent-effort-migration.js';
import {
  create as createPipelineWorktree,
  remove as removePipelineWorktree,
  listDirtyPaths as listPipelineDirtyPaths,
  listWorktrees as listPipelineWorktrees,
  inspectCommitWorktree as inspectPipelineCommitWorktree,
} from './pipelines/run-worktree.js';
import {
  prepare as preparePipelineNotes,
  readNote as readPipelineNote,
  readGradleReceipts,
  writeFeedback as writePipelineFeedback,
  writeBrief as writePipelineBrief,
  writeCommitNote as writePipelineCommitNote,
} from './pipelines/run-notes.js';
import { verifyAttachmentCopies as verifyPipelineAttachments } from './pipelines/attachment-verify.js';
import { createRunEngine } from './pipelines/run-engine.js';
import { sharedVerifyLockDir } from './pipelines/heavy-verify.js';
import { createTerminalInFolder } from './pipelines/terminal-folder.js';
import { canReclaimReleasedTaskRun } from './pipelines/released-task-run.js';
import { createRunTerminalCloser, createTerminalPlaces } from './pipelines/run-terminals.js';
import { createRunPlaces } from './pipelines/run-places.js';
import { setObservedTerminalMuted } from './pipelines/terminal-muting-adapter.js';
import { createRunProgressReader, loopProgressCount, readRunProgress } from './pipelines/run-progress.js';
import { classify as classifyAgentReadiness } from './pipelines/agent-readiness.js';
import { createPipelinesRouter } from './routes/pipelines.js';
import { createAgentReliabilityRouter } from './routes/agent-reliability.js';
import { createAgentReliability } from './pipelines/agent-reliability.js';
import { createResumeCausesRouter } from './routes/resume-causes.js';
import { createRunTurnsRouter } from './routes/run-turns.js';
import { createResumeCauses } from './pipelines/resume-causes.js';
import { createObjectiveCollector } from './pipelines/objective-collector.js';
import { createBoardRecords } from './pipelines/board-records.js';
import { createObjectiveProjection } from './pipelines/objective-projection.js';
import { createRecoveryRelay } from './pipelines/recovery-relay.js';
import { createCommittedRuleReader, createOwnerDecisions } from './pipelines/owner-decisions.js';
import { readQuestions } from './pipelines/run-notes.js';
import { createObjectivesRouter } from './routes/objectives.js';
import { createAgentPluginsRouter } from './routes/agent-plugins.js';
import { createCrewSettings, verificationDeliveries } from './crew-settings.js';
import { createCrewSettingsRouter } from './routes/crew-settings.js';
import { createClaudePlugins } from './pipelines/claude-plugins.js';
import {
  createHostTerminalRuntime,
  createTerminalRuntime,
  getTerminalRuntimeStatus,
  TERMINAL_EXECUTION_DEAD,
  TERMINAL_EXECUTION_UNKNOWN,
  TERMINAL_SNAPSHOT_WINDOW_LINES,
} from './terminal-runtime.js';
import { createPaneStatusWatcher } from './program-status/watcher.js';
import { createCommandRunner, isTransportFailure, STATUS_POLL_TIMEOUT_MS } from './command-runner.js';
import { createHostReachabilityManager } from './host-reachability.js';
import { findHostByName } from './host-service.js';
import { createHostRuntimeResolver } from './host-runtime-resolver.js';
import { allocateTerminalSessionId } from './terminal-session-service.js';
import { listTerminalSessions } from './terminal-session-status-service.js';
import { createTerminalStatusCache } from './terminal-session-status-cache.js';
import { pruneTerminalSessions, pruneRemoteTerminalSessions } from './session-gc.js';
import { registerFileBrowsing } from './routes/file-browsing.js';
import { createFileActions } from './routes/file-actions.js';
import { normalizeProjects, getProjectLocation, listProjectHosts, LOCAL_HOST, normalizeHostName } from './project-config.js';
import { createTerminalSessionHostStore } from './terminal-session-host-store.js';
import { syncProjectLocation } from './git-sync-service.js';
import { createHostExecFile, resolveHostRunner } from './host-exec.js';
import { createHostFs } from './host-fs.js';
import { createHostToolsResolver } from './host-tools.js';
import { createHostsRouter } from './routes/hosts.js';
import { createConfigRouter } from './routes/config.js';
import { createPromptSuggestionsRouter, isSuggestionPath } from './routes/prompt-suggestions.js';
import { createSuggestionSettingsStore } from './prompt-suggestions/settings-store.js';
import { createPromptSuggestionService } from './prompt-suggestions/service.js';
import { createProjectsRouter } from './routes/projects.js';
import { createProjectRepositoriesRouter, REPOSITORIES_PATH } from './routes/project-repositories.js';
import { createAssistantRouter, ASSISTANT_PATH } from './routes/assistant.js';
import { composeSituation } from './assistant/situation.js';
import { createConversationStore } from './assistant/conversation-store.js';
import { createProposalStore } from './assistant/proposal-store.js';
import { createProposalExecutor } from './assistant/proposal-executor.js';
import { createMainCommit } from './assistant/main-commit.js';
import { createSessionTokens } from './assistant/session-tokens.js';
import { createAssistantSettingsStore } from './assistant/assistant-settings-store.js';
import { createAssistantSocketHandler, routeUpgrade } from './assistant/ws-upgrade.js';
import { createRunViewBuilder } from './pipelines/run-view.js';
import { createProjectRepositories } from './project-repositories.js';
import { createProjectDeletionService } from './project-deletion-service.js';
import { collectSystemResources } from './system-resources.js';
import { stripNodeWatchEnvironment } from './shell-env.js';
import { createNamingStore } from './session-naming-store.js';
import { createCliNamingClient } from './cli-naming-client.js';
import { createNamingService } from './session-naming-service.js';
import { createNamingRouter } from './routes/session-naming.js';
import { createTerminalWaitingStore } from './terminal-waiting-store.js';
import { createTerminalSessionWorktreeStore } from './terminal-session-worktree-store.js';
import { createWorktreeSessionStarter } from './terminal-session-worktree-start.js';
import { createTerminalWaitingRouter } from './routes/terminal-waiting.js';
import { createTerminalWorktreeService } from './terminal-worktree-service.js';
import { createTerminalWorktreesRouter } from './routes/terminal-worktrees.js';
import { createRunClock } from './pipelines/run-clock.js';
import { createEvalCaseStore } from './evals/case-store.js';
import { createEvalRunStore } from './evals/run-store.js';
import { createEvalBatchService } from './evals/batch-service.js';
import { createEvalQueue } from './evals/eval-queue.js';
import { createEvalPipeline } from './evals/eval-pipeline.js';
import { createEvalsRouter, EVAL_CASES_ROOT, EVAL_WORK_ROOT, resolveEvalCheckout } from './routes/evals.js';
import { launchCommandAtEffort } from '../shared/agent-presets.mjs';
import { createTaskStore } from './tasks/task-store.js';
import { createTaskService } from './tasks/task-service.js';
import { createTaskNaming } from './tasks/task-naming.js';
import { createTasksRouter } from './routes/tasks.js';
import { adoptWorktrees } from './tasks/task-adoption.js';
import { createTaskLanding } from './tasks/task-landing.js';
import { createWorktreeRemoval } from './tasks/worktree-removal.js';
import { createShutdown } from './shutdown.js';
import { createTaskChanges } from './tasks/task-changes.js';
import { createTaskTerminalCloser } from './tasks/task-terminals.js';
import { createTerminalDeleteHandler, createTerminalSessionDeleter } from './routes/terminal-delete.js';
import { createSessionAttention } from './session-attention.js';
import { createSessionStateService } from './session-state-service.js';
import { isLiveRunStepSession } from './pipelines/run-terminal-muting.js';
import { createSessionAttentionRouter } from './routes/session-attention.js';
import { fileURLToPath } from 'node:url';
import { isDriverPath } from './routes/terminal-drivers.js';
import { isTaskDriverPath } from './routes/task-drivers.js';
import { createTerminalDriverService, mountPrivateAccess } from './terminal-driver/service.js';
import { createTaskDriverService } from './task-driver/service.js';
import { createTaskDriversRouter } from './routes/task-drivers.js';
import { workflowOwns } from './terminal-driver/start-rules.js';
import { describeCompanionAccess, readLaunchSettings, resolveLaunchSettings } from './launch-settings.js';
import { createMobileStore, MobileError } from './mobile-store.js';
import { createMobileSessionStarter } from './mobile-session-start.js';
import { createAgentHistory } from './agent-history/index.js';
import { createRemoteAgentHistory } from './agent-history/remote.js';
import { createSessionMaterializer } from './agent-history/transfer.js';
import { createAgentSessionsRouter } from './routes/agent-sessions.js';
import { submitDetachedCommand } from './agent-history/submit.js';
import { createMobileRouter } from './routes/mobile.js';
import { createMobileDiscovery } from './mobile-integration.js';
import { createMobileNotifications, DESKTOP_PRESENCE_MS, initializeFcmProvider } from './mobile-notifications.js';
import { prepareMobileDatabase } from './mobile-migration.js';
import { pendingSshAuthCheck } from './ssh-auth-check.js';

// Node's watch supervisor injects this internal flag into the backend child.
// Keep it out of every terminal and tool process spawned by CodeDeck.
stripNodeWatchEnvironment(process.env);

const app = express();
// The owner keeps the companion's settings in a private file, so a restart
// that passes no environment still lets the phone in.
const launchSettingsFile = path.join(os.homedir(), '.codedeck', 'launch.env');
const launchSettings = resolveLaunchSettings(process.env, readLaunchSettings(launchSettingsFile), launchSettingsFile);
console.log(`[companion] ${describeCompanionAccess(launchSettings)}`);
const { http: driverHttp, privateAccess } = mountPrivateAccess(app, {
  access: {
    owner: launchSettings.CODEDECK_TAILSCALE_OWNER,
    serveOrigin: launchSettings.CODEDECK_SERVE_ORIGIN,
    localOrigins: ['http://localhost:43000', 'http://127.0.0.1:43000', `http://localhost:${process.env.PORT || 43001}`, `http://127.0.0.1:${process.env.PORT || 43001}`],
  },
  logger: console,
});
app.use(createFileActions({
  loadHosts,
  createRunner: createReachabilityAwareRunner,
  editorCommand: () => getConfig('editorCommand'),
}));
app.use(createConfigRouter({ db }));
// Dedicated route parsers keep malformed bodies under their Problem Details handlers.
app.use((req, res, next) => req.path.startsWith('/api/session-naming/') || req.path.startsWith('/api/terminal-waiting') || req.path.startsWith('/api/terminal-worktrees') || req.path.startsWith('/api/pipelines') || req.path.startsWith('/api/agent-sessions') || req.path.startsWith('/api/evals') || req.path.startsWith('/api/mobile/v1') || /^\/api\/crew-performance(?:\/|$)/i.test(req.path) || REPOSITORIES_PATH.test(req.path) || ASSISTANT_PATH.test(req.path) || isDriverPath(req.path) || isTaskDriverPath(req.path) || isSuggestionPath(req.path) ? next() : express.json()(req, res, next));

// -------------------------------------------------------------------
// Config helpers (SQLite-backed)
// -------------------------------------------------------------------
function getConfig(key) {
  const row = db.prepare('SELECT value FROM configs WHERE key = ?').get(key);
  return row ? JSON.parse(row.value) : null;
}

function setConfig(key, value) {
  db.prepare('INSERT INTO configs (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
    .run(key, JSON.stringify(value));
}

function loadProjects() {
  const projects = getConfig('projects') || [];
  return normalizeProjects(projects);
}

function saveProjects(projects) {
  setConfig('projects', projects);
}

function loadHosts() {
  return getConfig('hosts') || [];
}

function saveHosts(hosts) {
  setConfig('hosts', hosts);
}

// Commit the hosts and projects configs in a single SQLite transaction so a
// host rename can never leave projects referencing the old name (Spec §6.1).
const saveHostsAndProjects = db.transaction((hosts, projects) => {
  setConfig('hosts', hosts);
  setConfig('projects', projects);
});

// -------------------------------------------------------------------
// Host runtime resolution (remote host connectors)
// -------------------------------------------------------------------
const hostReachability = createHostReachabilityManager({
  probeHost: (host) => createCommandRunner(host).run('true', [], { timeout: STATUS_POLL_TIMEOUT_MS }),
  onRecovered: async (hostName, host) => {
    const liveHost = findHostByName(loadHosts(), hostName) ?? host;
    const hostRuntime = getHostRuntime(liveHost);
    await reseedRemoteDetachedSessions({ sessions, host: hostName, hostRuntime });
    terminalStatusCache.refreshSessionList();
  },
});

function createReachabilityAwareRunner(host) {
  return hostReachability.wrapRunner(host, createCommandRunner(host));
}

const resolveHostTools = createHostToolsResolver({
  loadHosts,
  createRunner: createReachabilityAwareRunner,
  getReachability: hostReachability.getReachability,
  localExecFile: execFile,
});

const terminalSessionHostStore = createTerminalSessionHostStore(db);

const {
  getHostRuntime,
  resolveHostRuntime,
  listAllSessionIds: listAllHostSessionIds,
} = createHostRuntimeResolver({
  loadProjects,
  loadHosts,
  sessionHostStore: terminalSessionHostStore,
  getReachability: hostReachability.getReachability,
  createRuntime: (host) => createHostTerminalRuntime(createReachabilityAwareRunner(host), host.name),
});

// -------------------------------------------------------------------
// REST API: Hosts (remote host connectors)
// -------------------------------------------------------------------
app.use(createHostsRouter({
  loadHosts,
  saveHosts,
  loadProjects,
  saveProjects,
  saveHostsAndProjects,
  createRunner: createReachabilityAwareRunner,
  getReachability: hostReachability.getReachability,
  onHostRenamed: (previousName, nextName) => {
    terminalSessionHostStore.rewriteHost(previousName, nextName);
    taskStore?.rewriteHost?.(previousName, nextName);
    pipelineRunStore?.rewriteHost?.(previousName, nextName);
  },
}));

// -------------------------------------------------------------------
// REST API: Projects (host-aware, extracted to routes/projects.js)
// -------------------------------------------------------------------
let deleteProject;
app.use(createProjectsRouter({
  loadProjects,
  saveProjects,
  loadHosts,
  getLocalDefaultRoot: () => getConfig('defaultPath'),
  createRunner: createReachabilityAwareRunner,
  getReachability: hostReachability.getReachability,
  deleteProject: name => deleteProject(name),
}));
// A project's other repositories: a list in CodeDeck's configuration, nothing changed on disk.
const projectRepositories = createProjectRepositories({
  loadProjects,
  saveProjects,
  execFile,
  resolveHostTools,
  // The session starter is set up further down; it is read when a terminal is asked for.
  startSession: (project, options) => startSessionWithWorktree(project, options),
});
app.use(createProjectRepositoriesRouter({ service: projectRepositories }));

// -------------------------------------------------------------------
// REST API: Local system resources
// -------------------------------------------------------------------
app.get('/api/system/resources', async (req, res) => {
  try {
    res.json(await collectSystemResources());
  } catch (error) {
    console.error('Failed to get system resources:', error);
    res.status(500).json({ error: 'Failed to retrieve system resources' });
  }
});

// -------------------------------------------------------------------
// REST API: File tree
// -------------------------------------------------------------------
registerFileBrowsing(app, { loadHosts, createRunner: createReachabilityAwareRunner });

// -------------------------------------------------------------------
// REST API: Terminal session allocation (backend authoritative)
// -------------------------------------------------------------------
app.post('/api/terminal', async (req, res) => {
  const projectName = typeof req.body?.projectName === 'string'
    ? req.body.projectName.trim()
    : '';

  if (!projectName) {
    return res.status(400).json({ error: 'projectName required' });
  }

  const host = typeof req.body?.host === 'string' && req.body.host.trim()
    ? req.body.host.trim()
    : undefined;
  const skipSync = req.body?.skipSync === true;

  const outcome = await reserveTerminalSession(projectName, { host, skipSync });
  res.status(outcome.status).json(outcome.body);
});

/**
 * Reserve the next `${project}-N` id on the requested host (defaulting to the
 * project's `defaultHost`). Runs automatic `git pull --ff-only` when `autoSync`
 * is enabled and `skipSync` is not set.
 */
async function reserveTerminalSession(projectName, { host: requestedHost, skipSync = false } = {}) {
  const project = normalizeProjects(loadProjects()).find(candidate => candidate.name === projectName);
  if (!project) {
    return { status: 404, body: { error: 'project not found' } };
  }

  const targetHostName = normalizeHostName(requestedHost || project.defaultHost);
  const location = getProjectLocation(project, targetHostName);
  if (!location) {
    return { status: 404, body: { error: `project "${projectName}" has no location on host "${targetHostName}"`, host: targetHostName } };
  }

  const projectHost = location.host !== LOCAL_HOST
    ? findHostByName(loadHosts(), location.host)
    : null;
  if (location.host !== LOCAL_HOST && !projectHost) {
    return { status: 404, body: { error: `unknown host "${location.host}"`, host: location.host } };
  }

  const projectReachability = projectHost
    ? hostReachability.getReachability(projectHost.name)
    : null;
  if (projectHost && projectReachability?.reachability === 'unreachable') {
    return { status: 503, body: {
      error: 'host unreachable',
      ...(projectReachability.lastError ? { detail: `${projectHost.name}: ${projectReachability.lastError}` } : {}),
      host: projectHost.name,
    } };
  }

  // The local tmux gate only applies to local sessions — a remote host's
  // tmux requirement is checked per host at attach time (Spec §8.3).
  if (!projectHost) {
    const runtimeStatus = getTerminalRuntimeStatus(terminalRuntime);
    if (!runtimeStatus.terminalCreationAllowed) {
      return { status: 503, body: {
        error: runtimeStatus.terminalRuntimeBlockedMessage,
        ...runtimeStatus,
      } };
    }
  }

  // Automatic `git pull --ff-only` before opening a Main terminal.
  let syncOutcome = null;
  if (project.autoSync !== false && !skipSync) {
    const runner = createReachabilityAwareRunner(projectHost);
    const outcome = await syncProjectLocation({
      project,
      host: location.host,
      runner,
      resolveRunner: h => resolveHostTools(h).runner,
    });
    if (!outcome.ok) {
      return { status: outcome.status, body: outcome };
    }
    syncOutcome = outcome;
  }

  try {
    // Enumerate recoverable sessions across all hosts bound to this project
    // (strictly on the target host) so `${projectName}-N` never collides across hosts.
    let targetRecoverable;
    try {
      targetRecoverable = projectHost
        ? await getHostRuntime(projectHost).listSessionIdsAsync({ strict: true })
        : terminalRuntime.listSessionIds?.() || [];
    } catch (err) {
      if (isTransportFailure(err)) {
        return { status: 503, body: {
          error: 'host unreachable',
          detail: `${projectHost.name}: ${err.message}`,
          host: projectHost.name,
        } };
      }
      throw err;
    }

    const otherHosts = listProjectHosts(project).filter(h => h.toLowerCase() !== location.host.toLowerCase());
    const otherLists = await Promise.all(otherHosts.map(async h => {
      if (h === LOCAL_HOST) return terminalRuntime.listSessionIds?.() || [];
      const hostObj = findHostByName(loadHosts(), h);
      if (!hostObj || hostReachability.getReachability(hostObj.name)?.reachability === 'unreachable') return [];
      try { return await getHostRuntime(hostObj).listSessionIdsAsync(); } catch { return []; }
    }));
    const recordedIds = terminalSessionHostStore.listByProject(projectName).map(r => r.sessionId);
    const recoverableSessionIds = [...new Set([...targetRecoverable, ...otherLists.flat(), ...recordedIds])];

    const allocation = allocateTerminalSessionId({
      projectName,
      activeSessionIds: Array.from(sessions.keys()),
      deletedSessionIds: Array.from(deletedSessionIds),
      recoverableSessionIds,
      reservedSessionIds: Array.from(reservedSessionIds),
    });

    if (allocation.error) {
      return { status: allocation.status, body: { error: allocation.error } };
    }

    reservedSessionIds.add(allocation.data.sessionId);
    terminalSessionWorktreeStore.clear(allocation.data.sessionId);
    terminalSessionHostStore.set({
      sessionId: allocation.data.sessionId,
      project: projectName,
      host: location.host,
    });
    return {
      status: 201,
      body: {
        ...allocation.data,
        host: location.host,
        path: location.path,
        ...(syncOutcome ? { sync: syncOutcome } : {}),
      },
    };
  } catch (error) {
    return { status: 500, body: { error: 'Failed to allocate terminal', detail: error.message } };
  }
}

// -------------------------------------------------------------------
// REST API: Session status (for sidebar cockpit)
// -------------------------------------------------------------------
app.get('/api/sessions', (req, res) => {
  res.json(listTerminalSessions({
    sessions,
    runtime: terminalRuntime,
    projects: loadProjects(),
    deletedSessionIds,
    computeHealth: computeSessionHealth,
    computeStallReason,
    sanitizePreviewLine,
    statusCache: terminalStatusCache,
    resolveHostRuntime,
    getReachability: hostReachability.getReachability,
    worktreeStore: terminalSessionWorktreeStore,
    projectStatus: terminalDrivers.projectStatus,
  // Each row feeds the shared attention tracker and carries finished /
  // statusMuted / waiting, so no client keeps its own copy of those rules.
  }).map(row => sessionStateService.annotate(row)));
});

// -------------------------------------------------------------------
// REST API: Debug terminal health (rich diagnostics)
// -------------------------------------------------------------------
app.get('/api/debug/terminal-health', (req, res) => {
  const runtimeStatus = getTerminalRuntimeStatus(terminalRuntime);
  const sessionList = [];
  for (const [sessionId, entry] of sessions) {
    // Remote entries must not be resolved against the local tmux server —
    // their diagnostics report last-known values here (cache handles live).
    const isRemoteEntry = typeof entry.host === 'string' && entry.host !== 'local';
    if (!isRemoteEntry) {
      entry.cwd = terminalRuntime.getSessionCwd?.(entry, sessionId) || entry.cwd;
    }
    const executionState = entry.alive
      ? (isRemoteEntry ? undefined : terminalRuntime.getSessionExecutionState?.(sessionId)) ?? {
        executionStatus: TERMINAL_EXECUTION_UNKNOWN,
        foregroundCommand: null,
        executionReason: 'runtime_unavailable',
        executionConfidence: 'low',
      }
      : {
        executionStatus: TERMINAL_EXECUTION_DEAD,
        foregroundCommand: null,
        executionReason: 'pane_dead',
        executionConfidence: 'high',
      };

    sessionList.push({
      sessionId,
      health: computeSessionHealth(entry),
      ptyAlive: entry.alive,
      runtimeType: entry.runtimeType ?? 'pty',
      snapshotWindowLines: entry.snapshotWindowLines ?? (entry.runtimeType === 'tmux' ? TERMINAL_SNAPSHOT_WINDOW_LINES : null),
      historyGuaranteed: entry.historyGuaranteed ?? (entry.runtimeType === 'tmux'),
      historyWarningReason: entry.historyWarningReason ?? null,
      historyWarningMessage: entry.historyWarningMessage ?? null,
      ...runtimeStatus,
      wsAttached: entry.wsAttached ?? false,
      cwd: entry.cwd,
      startedAt: entry.startedAt,
      lastOutputAt: entry.lastOutputAt,
      lastOutputLine: sanitizePreviewLine(entry.lastOutputLine || ''),
      ...executionState,
      lastAttachAt: entry.lastAttachAt ?? null,
      lastDetachAt: entry.lastDetachAt ?? null,
      lastClientAckAt: entry.lastClientAckAt ?? null,
      lastReplayAt: entry.lastReplayAt ?? null,
      lastSeq: entry.lastSeq ?? 0,
      stallReason: computeStallReason(entry),
      replayBufferSize: (entry.replayBuffer || []).length,
      // Client-reported diagnostics (Phase 2 + 3)
      ...hostReachability.getReachability(entry.host ?? 'local'),
      documentVisibility: entry.documentVisibility,
      clientLastMessageAt: entry.clientLastMessageAt ?? null,
      clientLastPaintAt: entry.clientLastPaintAt ?? null,
      clientLastResizeAt: entry.clientLastResizeAt ?? null,
      clientLastSeenSeq: entry.clientLastSeenSeq ?? 0,
      clientReconnectCount: entry.clientReconnectCount ?? 0,
      events: (entry.events || []).slice(-20),
    });
  }
  res.json({
    generatedAt: new Date().toISOString(),
    status: runtimeStatus.terminalCreationAllowed ? 'ok' : 'degraded',
    runtime: runtimeStatus,
    sessions: sessionList,
  });
});

// -------------------------------------------------------------------
// REST API: Health check
// -------------------------------------------------------------------
const startedAt = Date.now();

app.get('/api/health', (req, res) => {
  const runtimeStatus = getTerminalRuntimeStatus(terminalRuntime);

  res.json({
    status: runtimeStatus.terminalCreationAllowed ? 'ok' : 'degraded',
    uptime: Math.floor((Date.now() - startedAt) / 1000),
    ...runtimeStatus,
  });
});

// -------------------------------------------------------------------
// WebSocket: Terminal (PTY) sessions
// -------------------------------------------------------------------
const server = createServer(app);
const wss = new WebSocketServer({ noServer: true, maxPayload: 1024 * 1024 });
const assistantWss = new WebSocketServer({ noServer: true, maxPayload: 64 * 1024 });
server.on('upgrade', (req, socket, head) => {
  routeUpgrade(req, socket, head, { authorizeUpgrade: request => privateAccess.authorizeUpgrade(request), terminal: wss, assistant: assistantWss });
});

// Active PTY sessions: Map<string, { pty, ws, cwd, startedAt, lastOutputAt, alive }>
const sessions = new Map();
const deletedSessionIds = new Set();
const reservedSessionIds = new Set();

// Resolve the requested runtime hint: env var > SQLite config > default 'tmux'.
// createTerminalRuntime() still enforces the tmux-required terminal contract.
const runtimeMode = process.env.CODEDECK_TERMINAL_RUNTIME
  || getConfig('terminalRuntime')
  || 'tmux';
// Agent CLIs that speak the Program Status Protocol (OSC 7501) report their own state; tmux drops the
// sequence for its clients, so each pane's raw output is piped through `nc -U` to this socket instead.
execFileSync('sh', ['-c', 'command -v nc'], { stdio: 'pipe' });
const programStatusWatcher = createPaneStatusWatcher({
  socketPath: path.join(os.homedir(), '.codedeck', 'program-status.sock'),
  runTmux: args => new Promise((resolve, reject) => {
    execFile('tmux', args, { encoding: 'utf8' }, (error, stdout) => (error ? reject(error) : resolve({ stdout })));
  }),
});
await fs.mkdir(path.join(os.homedir(), '.codedeck'), { recursive: true });
await programStatusWatcher.start();
const terminalRuntime = createTerminalRuntime(runtimeMode, { programStatus: programStatusWatcher });
await prepareMobileDatabase(db);
const mobileStore = createMobileStore(db);
const pipelineAgentStore = createAgentStore(db);
const suggestionSettingsStore = createSuggestionSettingsStore(db, { agentStore: pipelineAgentStore });
app.use(createPromptSuggestionsRouter({ store: suggestionSettingsStore, logger: console }));
const namingStore = createNamingStore(db, { agentStore: pipelineAgentStore });
const namingCli = createCliNamingClient({ agentStore: pipelineAgentStore });
process.once('exit', () => namingCli.close());
const namingService = createNamingService({
  store: namingStore,
  generate: (settings, context) => namingCli.generate(settings, context),
  capture: async (id) => {
    if (deletedSessionIds.has(id)) throw new Error('Session deleted');
    const entry = sessions.get(id);
    const runtime = entry?.hostRuntime ?? resolveHostRuntime(id)?.hostRuntime ?? terminalRuntime;
    let context;
    const options = { onSnapshot: text => { context = text; } };
    if (runtime.getSessionStatusAsync) await runtime.getSessionStatusAsync(entry, id, options);
    else await runtime.getSessionExecutionStateAsync(id, options);
    if (typeof context !== 'string') throw new Error('Terminal snapshot unavailable');
    return context;
  },
});
app.use(createNamingRouter({
  store: namingStore, service: namingService,
  sessionExists: id => !deletedSessionIds.has(id) && (sessions.has(id) || reservedSessionIds.has(id) || namingStore.get(id) !== null),
}));
const terminalWaitingStore = createTerminalWaitingStore(db);
const terminalSessionWorktreeStore = createTerminalSessionWorktreeStore(db);
// Finished, muted and last-activity state shared by the desktop and the phone.
// Parked work that lands clears its own waiting mark here, with no browser open.
let pipelineRunStoreForMobile = null;
const sessionAttention = createSessionAttention({ db, now: Date.now, onLanded: sessionId => terminalWaitingStore.clear(sessionId) });
const sessionStateService = createSessionStateService({
  attention: sessionAttention, waitingStore: terminalWaitingStore, now: Date.now,
  sessionExists: id => !deletedSessionIds.has(id) && (sessions.has(id) || reservedSessionIds.has(id) || sessionAttention.knows(id)),
  // The run store is created further down, before the server listens; a read before then is a wiring bug.
  isLiveRunStep: id => {
    if (!pipelineRunStoreForMobile) throw new Error('session state: pipeline run store is not ready');
    return isLiveRunStepSession(pipelineRunStoreForMobile.listActive(), id);
  },
});
app.use(createSessionAttentionRouter({ service: sessionStateService }));
app.use(createTerminalWaitingRouter({
  store: terminalWaitingStore,
  sessionExists: id => !deletedSessionIds.has(id) && (sessions.has(id) || reservedSessionIds.has(id)),
}));
const terminalStatusCache = createTerminalStatusCache({
  runtime: terminalRuntime,
  listAllSessionIds: () => listAllHostSessionIds(terminalRuntime),
  getReachability: hostReachability.getReachability,
  // The suggestions keep their own faults, so naming always hears of it too.
  onActivity: (sessionId, activity) => { promptSuggestions.activity(sessionId, activity); namingService.observe(sessionId, activity); },
});
const pipelineRunEngineRef = { current: null };
// Drives terminals the owner switched it on for. It starts further down, once the runs are reconciled.
const hostOfTerminal = id => terminalSessionHostStore.get(id)?.host ?? resolveHostRuntime(id)?.host ?? LOCAL_HOST;
const taskDriversRef = { current: null };
const terminalDrivers = createTerminalDriverService({
  db, http: driverHttp, logger: console, runtime: terminalRuntime, client: namingCli, agentStore: pipelineAgentStore,
  // Read when asked: the run store is created below.
  runStore: { list: () => pipelineRunStore.list() },
  hostOf: hostOfTerminal,
  // A status read before the driver's last Enter must not count as the end of the work it started.
  onReleased: id => terminalStatusCache.renewSession(sessions.get(id) ?? { alive: true }, id),
  ownedByTaskDriver: id => taskDriversRef.current?.holds(id) === true,
});
app.use(terminalDrivers.router);
// Asks the owner's advisor for one next prompt for the terminal they are looking at.
const promptSuggestions = createPromptSuggestionService({
  db, settingsStore: suggestionSettingsStore, agentStore: pipelineAgentStore, runtime: terminalRuntime, hostOf: hostOfTerminal,
  isAutomated: id => terminalDrivers.holds(id) || taskDriversRef.current?.holds(id) === true || workflowOwns(pipelineRunStore.list(), id),
  home: os.homedir(), logger: console,
  // An advisor's own command may not reach CodeDeck. Port 0 lets the system choose, which only tests do.
  blockedPorts: [process.env.PORT || 43001, process.env.FRONTEND_PORT || 43000].map(Number).filter(port => port !== 0),
});
// An end without a signal, such as an uncaught error, waits for nothing: closing kills a running
// advisor's process group before it first waits.
process.once('exit', () => { void promptSuggestions.close(); });
/** A terminal's attachment ended for good. When tmux still has the session, the terminal did not. */
function terminalEnded(sessionId) {
  mobileStore.retireSession(sessionId);
  terminalSessionWorktreeStore.clear(sessionId);
  if (!terminalRuntime.isSessionRecoverable(sessionId)) promptSuggestions.ended(sessionId);
}
const terminalDeleteDeps = {
  sessions, deletedSessionIds, reservedSessionIds, terminalRuntime,
  resolveHostRuntime, namingService, waitingStore: terminalWaitingStore,
  worktreeStore: terminalSessionWorktreeStore,
  sessionHostStore: terminalSessionHostStore,
  sessionAttention, mobileStore, statusCache: terminalStatusCache,
  driver: terminalDrivers.deletion,
  onSessionDeleted: (sessionId) => {
    promptSuggestions.ended(sessionId);
    pipelineRunEngineRef.current?.notifySessionClosed?.(sessionId);
  },
};
const deleteTerminalSession = createTerminalSessionDeleter(terminalDeleteDeps);
deleteProject = createProjectDeletionService({
  loadProjects, saveProjects, sessions, deleteTerminalSession,
  listSessionIds: async project => {
    const hosts = listProjectHosts(project);
    const lists = await Promise.all(hosts.map(hostName => {
      if (hostName === LOCAL_HOST) return terminalRuntime.listSessionIdsAsync({ strict: true });
      const host = findHostByName(loadHosts(), hostName);
      if (!host) throw new Error(`Host ${hostName} for project ${project.name} is unavailable`);
      return getHostRuntime(host).listSessionIdsAsync({ strict: true });
    }));
    return [...new Set(lists.flat())];
  },
});
terminalStatusCache.refreshSessionList();
const mobileDiscovery = createMobileDiscovery({
  store: mobileStore, sessions, deletedSessionIds, statusCache: terminalStatusCache,
  loadProjects, resolveHostRuntime, getReachability: hostReachability.getReachability, namingStore,
  getSessionIncarnation: id => (sessions.get(id)?.hostRuntime ?? resolveHostRuntime(id)?.hostRuntime ?? terminalRuntime).getSessionIncarnationAsync(id),
  attention: sessionAttention, describeState: sessionStateService.describe,
  projectStatus: terminalDrivers.projectStatus,
  getSessionActivity: id => (sessions.get(id)?.hostRuntime ?? resolveHostRuntime(id)?.hostRuntime ?? terminalRuntime).getSessionActivityAsync(id),
  listPipelineRuns: () => {
    if (!pipelineRunStoreForMobile) throw new Error('mobile discovery: pipeline run store is not ready');
    return pipelineRunStoreForMobile.list();
  },
});
// A missing provider is an explicit unconfigured state. A broken configured
// provider is reported; terminal operation remains independent of push delivery.
let notificationProvider = null;
if (launchSettings.CODEDECK_FIREBASE_CREDENTIALS) {
  try { notificationProvider = await initializeFcmProvider({ credentialPath: launchSettings.CODEDECK_FIREBASE_CREDENTIALS }); }
  catch { console.warn('[companion] notification_provider_initialization_failed'); }
}
let lastDesktopActivityAt = null;
const mobileNotifications = createMobileNotifications({
  db, instanceId: mobileStore.instanceId, ...mobileDiscovery,
  listDevices: mobileStore.listDevices, invalidateToken: mobileStore.invalidateToken,
  provider: notificationProvider,
  isDesktopActive: () => lastDesktopActivityAt !== null && Date.now() - lastDesktopActivityAt <= DESKTOP_PRESENCE_MS,
});
const mobileSessionStarter = createMobileSessionStarter({
  loadProjects, saveProjects, resolveHostRuntime, localRuntime: terminalRuntime, store: mobileStore, now: Date.now,
  reserveSessionId: async (projectName, opts) => {
    // Task/workflow/mobile session starters pass skipSync: true when the caller
    // already synced (or is opening inside a task worktree).
    const outcome = await reserveTerminalSession(projectName, { host: opts?.host, skipSync: opts?.skipSync ?? true });
    if (outcome.status === 201) return outcome.body;
    if (outcome.status === 404) throw new MobileError('Project not found', 404);
    if (outcome.status === 503 && outcome.body.host) throw new MobileError(`Host ${outcome.body.host} is unreachable`, 503);
    if (outcome.status === 503) throw new MobileError(outcome.body.error, 503);
    throw new Error(`Session reservation failed with status ${outcome.status}`);
  },
  releaseReservation: sessionId => {
    reservedSessionIds.delete(sessionId);
  },
});
const startSessionWithWorktree = createWorktreeSessionStarter({
  start: (project, options) => mobileSessionStarter.start(project, options),
  loadProjects,
  store: terminalSessionWorktreeStore,
  now: () => new Date().toISOString(),
});
const worktreePathExists = async target => {
  try { await fs.access(target); return true; }
  catch (error) {
    if (error?.code === 'ENOENT') return false;
    throw error;
  }
};
app.use(createTerminalWorktreesRouter({ service: createTerminalWorktreeService({
  findProject: name => loadProjects().find(project => project.name === name) ?? null,
  execFile,
  startSession: startSessionWithWorktree,
  pathExists: worktreePathExists,
}) }));
const taskStore = createTaskStore(db, { findProject: name => loadProjects().find(project => project.name === name) ?? null });
const taskService = createTaskService({
  // Read when asked: the run store is created below. A run that is starting or running may be writing in the task.
  isRunWorking: taskId => pipelineRunStore.listActive().some(run => run.taskId === taskId && (run.status === 'pending' || run.status === 'running')),
  listRuns: () => pipelineRunStore.list(),
  reservedWorktreePaths: () => new Set(pipelineRequestStore.listUnpublished()
    .filter(record => record.placement !== null)
    .map(record => record.placement.worktreePath)),
  taskStore,
  findProject: name => loadProjects().find(project => project.name === name) ?? null,
  execFile,
  resolveHostTools,
  startSession: startSessionWithWorktree,
  pathExists: worktreePathExists,
});
const RUN_STILL_WORKING = new Set(['pending', 'running', 'needs_input', 'limit_paused', 'awaiting_approval']);
const taskLanding = createTaskLanding({
  taskStore,
  findProject: name => loadProjects().find(project => project.name === name) ?? null,
  execFile,
  resolveHostTools,
  pathExists: worktreePathExists,
  // Read when asked: the run store is created below, after the routes are mounted.
  hasActiveRun: taskId => pipelineRunStore.listActive().some(run => run.taskId === taskId && RUN_STILL_WORKING.has(run.status)),
  listRunAttachmentsForWorktree: worktreePath => pipelineRunStore.list()
    .filter(run => run.worktreePath === worktreePath)
    .map(run => ({ notesDir: run.definition?.notesDir ?? null, attachments: run.attachments ?? [] })),
  // A finished task's runs let go of its worktree, which closes them (see run-engine cleanupWorktree).
  onTaskFinished: task => {
    for (const run of pipelineRunStore.list()) {
      if (run.taskId === task.id && run.worktreeState === 'external') pipelineRunStore.update(run.id, { worktreeState: 'released', worktreeDetail: null });
    }
    taskDriversRef.current?.stopTask(task.id);
  },
  // One repository of a task was merged or closed while the task stays open: the runs that worked in that worktree let go of it.
  onWorktreeFinished: (task, worktree) => {
    for (const run of pipelineRunStore.list()) {
      if (run.taskId === task.id && run.worktreePath === worktree.worktreePath && run.worktreeState === 'external') pipelineRunStore.update(run.id, { worktreeState: 'released', worktreeDetail: null });
    }
  },
  // Its folder is gone, so a terminal left in it has nothing to work in.
  closeTerminals: createTaskTerminalCloser({
    listWorktreeRecords: () => terminalSessionWorktreeStore.all(),
    listRuns: () => pipelineRunStore.list(),
    isOpen: sessionId => sessions.has(sessionId) || terminalRuntime.isSessionRecoverable(sessionId),
    deleteSession: deleteTerminalSession,
  }),
});
// What has been merged, read from the tasks, their runs and the notes of those runs. Read when asked: both stores are created below.
const taskChanges = createTaskChanges({
  taskStore,
  listRuns: () => pipelineRunStore.list(),
  noteStore: { lastWritten: (runId, stepIndex) => pipelineNoteStore.lastWritten(runId, stepIndex) },
});
const worktreeRemoval = createWorktreeRemoval({
  service: taskService,
  landing: taskLanding,
  isRunWorking: worktreePath => pipelineRunStore.listActive().some(run => run.worktreePath === worktreePath && RUN_STILL_WORKING.has(run.status)),
});
app.use(createTasksRouter({ service: taskService, taskStore, landing: taskLanding, changes: taskChanges, worktreeRemoval }));

const PIPELINE_QUESTION_SCREEN_LINES = 400;
const pipelineRoleStore = createRoleStore(db);
const evalCaseStore = createEvalCaseStore(db);
const evalRunStore = createEvalRunStore(db);
let evalQueue, workflowExperiments;
const pipelineWorkflowStore = createWorkflowStore(db);
const pipelineTeamStore = createTeamStore(db);
const pipelineTemplateStore = createTemplateStore(db);
const pipelineStepPresetStore = createStepPresetStore(db);
const pipelineSettingsStore = createSettingsStore(db);
migrateAgentEfforts({ db });
const roleMigration = migrateRolesAndWorkflows({ db, roleStore: pipelineRoleStore });
if (roleMigration.seededRoles.length) console.log(`[pipelines] seeded built-in roles: ${roleMigration.seededRoles.join(', ')}`);
if (roleMigration.harvestedRoles.length) console.log(`[pipelines] registered existing roles: ${roleMigration.harvestedRoles.join(', ')}`);
if (roleMigration.migratedWorkflows) console.log(`[pipelines] migrated ${roleMigration.migratedWorkflows} workflow(s) to role-only definitions`);
// A new install starts with the built-in workflows saved, their steps left to team roles.
const seededWorkflows = seedBuiltInWorkflows({ db, workflows: pipelineWorkflowStore });
if (seededWorkflows.seeded.length) console.log(`[pipelines] saved the built-in workflows for this new install: ${seededWorkflows.seeded.join(', ')}`);
// Workflows saved before sources were remembered link to the built-in they were copied from (§5.4),
// then the owner can review a newer shipped version in the workflow builder.
const linkedSources = pipelineWorkflowStore.linkBuiltinSources();
if (linkedSources.linked.length) console.log(`[pipelines] linked existing workflows to built-ins: ${linkedSources.linked.join(', ')}`);
const pipelineRunStore = createRunStore(db, { interruptOnStart: false });
const taskDrivers = createTaskDriverService({
  isClosing: terminalDrivers.holds,
  db, logger: console, runtime: terminalRuntime, client: namingCli, agentStore: pipelineAgentStore,
  taskStore, runStore: { list: () => pipelineRunStore.list() }, hostOf: hostOfTerminal,
  startSession: ({ project, cwd, host }) => startSessionWithWorktree(project, { cwd, host, skipSync: true }),
  deleteSession: deleteTerminalSession,
  pathExists: worktreePathExists,
  attention: sessionAttention,
});
taskDriversRef.current = taskDrivers;
app.use(createTaskDriversRouter({ store: taskDrivers.store, rules: taskDrivers.rules, engine: taskDrivers.engine, chat: taskDrivers.chat, chats: taskDrivers.chats }));
const pipelineRequestStore = createRequestStore(db);
pipelineRunStoreForMobile = pipelineRunStore;
const pipelineDecisionStore = createDecisionStore(db);
const pipelineNoteStore = createNoteStore(db);
const pipelinePhaseRoundStore = createPhaseRoundStore(db);
const pipelineReviewStore = createReviewStore(db);
const pipelineAnswerStore = createAnswerStore(db);
const reviewModel = new CircuitBreaker((settings, packet) => namingCli.review(settings, packet), {
  timeout: 185000, resetTimeout: 180000, volumeThreshold: 3, errorThresholdPercentage: 60, capacity: 1,
});
for (const event of ['open', 'halfOpen', 'close']) reviewModel.on(event, () => console.info('[workflow-review] model circuit ' + event));
const qualityLinks = createQualityLinks({
  db, runs: pipelineRunStore,
  onChange(change) {
    teamObservations.linkChanged(change);
    improvements.linkChanged(change);
  },
});
const improvements = createImprovements({
  performance: () => performanceMonitor.read(),
  experimentHistory: () => workflowExperiments.list(),
  requireWorkflowExperiment: (proposalId, id) => workflowExperiments.requirePassed(proposalId, id),
  links: qualityLinks,
  db, tasks: taskStore, runs: pipelineRunStore, workflows: pipelineWorkflowStore, notes: pipelineNoteStore, answers: pipelineAnswerStore,
  decisions: pipelineDecisionStore, reviews: pipelineReviewStore, settings: () => namingStore.settings(), agentStore: pipelineAgentStore,
  generate: (settings, packet) => reviewModel.fire(settings, packet).catch((err) => {
    const detail = err?.cause?.message || err?.message || String(err);
    console.warn(`[workflow-review] CLI review failed (agent ${settings?.agentId ?? 'unset'}): ${detail}`);
    throw Object.assign(new Error('Review model unavailable. Check the configured Claude or Codex model and CLI login.'), {status:503});
  }),
});
const performanceMonitor = createPerformanceMonitor({
  health: id => pipelineRunEngine.health(id),
  db, runs: pipelineRunStore, workflows: pipelineWorkflowStore, links: qualityLinks,
});
const teamObservations = createTeamObservations({
  links: qualityLinks,
  db, runs: pipelineRunStore, teams: pipelineTeamStore, notes: pipelineNoteStore, answers: pipelineAnswerStore,
  reviews: pipelineReviewStore, improvements,
});
const teamTrials = createTeamTrials({
  db, teams: pipelineTeamStore, agents: pipelineAgentStore, workflows: pipelineWorkflowStore,
  observations: teamObservations.observations,
  evalWorking: () => evalQueue.isWorking() || workflowExperiments.isWorking(),
});
const teamScoring = { ...teamObservations, trials: teamTrials };
const reviewTick = createReviewCycle({
  workflow: improvements.tick, assess: teamObservations.assessNext, nominate: teamTrials.refresh,
  warn: error => console.warn('[improvements]', error.message),
});
const pipelineProgressReader = createRunProgressReader();
// A task started with a run and no title is named from the run's work, by the CLI chosen for session naming.
const taskNaming = createTaskNaming({
  taskStore,
  readSettings: () => namingStore.settings(),
  generate: (settings, context) => namingCli.generate(settings, context),
  warn: message => console.warn(message),
});
const runtimeForSession = sessionId => sessions.get(sessionId)?.hostRuntime ?? resolveHostRuntime(sessionId)?.hostRuntime ?? terminalRuntime;
const pipelinePlaces = createRunPlaces({
    taskStore,
    findProject: name => loadProjects().find(project => project.name === name) ?? null,
    execFile,
    resolveHostTools,
  });
const pipelineTerminalInFolder = createTerminalInFolder(
    sessionId => runtimeForSession(sessionId).inspectPaneAsync(sessionId),
    { sessionHost: sessionId => terminalSessionHostStore.get(sessionId)?.host ?? resolveHostRuntime(sessionId)?.host ?? LOCAL_HOST,
      resolveRealpath: (sessionId, target) => resolveHostTools(resolveHostRuntime(sessionId)?.host ?? LOCAL_HOST).realpath(target) },
  );
async function readPipelineProgress(run) {
  const tools = resolveHostTools(run.host);
  const reader = run.host && run.host !== LOCAL_HOST ? createRunProgressReader({ fs: tools.fs }) : pipelineProgressReader;
  return readRunProgress({ run, workflowProgressFile: pipelineWorkflowStore.get(run.workflowId)?.progressFile ?? null, progressReader: reader });
}

const crewSettings = createCrewSettings({
  resolveHostTools, workflowRun: id => pipelineRunStore.get(id),
});
const developmentPolicy = {
  select: ({ agents = pipelineAgentStore.list(), ...selection }) => crewSettings.developAgent({ ...selection, agents }),
  selectAdaptive: ({ agents = pipelineAgentStore.list(), ...selection }) => crewSettings.adaptiveAgent({ ...selection, agents }),
  checkRoot: crewSettings.checkDevelopRoot,
  terminalLaunch: crewSettings.terminalLaunch,
  owns: crewSettings.isCrewLaunch,
};
// A rule is read as the run found it, so that no step can write the rule it cites.
const readCommittedRule = createCommittedRuleReader({ execFileOn: host => resolveHostTools(host).execFile });
const pipelineRunEngine = createRunEngine({
  developmentPolicy,
  verificationLockDir: sharedVerifyLockDir(),
  verificationDeliveries: run => verificationDeliveries(run, pipelineNoteStore, crewSettings),
  // What waits for the owner's own word, so that the engine does not answer it for them.
  recoveryHolds: runId => recoveryRelay.openHolds(runId),
  ownerDecisions: createOwnerDecisions({
    journal: pipelineRunStore.quality.objectives,
    boardQuestions: runId => recoveryRelay.openQuestions(runId),
    readDeclarations: (run, stepIndex) => readQuestions({ worktreePath: run.worktreePath, definition: run.definition, stepIndex, fs: resolveHostTools(run.host).fs }),
    readRule: readCommittedRule,
  }),
  resolveHostTools,
  runStore: pipelineRunStore,
  onNoteWritten: note => {
    taskNaming.noteWritten(note).catch(error => console.warn(`[task-naming] run=${note.runId} error=${error?.message || error}`));
  },
  setTerminalMuted: (sessionId, muted) => setObservedTerminalMuted(sessionAttention, sessionId, muted),
  // A task's terminals are shown together, so a run in one of its worktrees takes over those of all of them.
  listWorktreeTerminals: run => {
    const task = run.taskId === null ? null : taskStore.get(run.taskId);
    const paths = new Set([run.worktreePath, ...(task?.worktrees ?? []).map(worktree => worktree.worktreePath)]);
    return terminalSessionWorktreeStore.all().filter(record => record.project === run.project && paths.has(record.worktreePath));
  },
  restartAgentTerminal: (sessionId, cwd) => runtimeForSession(sessionId).respawnMainPaneAsync(sessionId, cwd),
  typeIntoTerminal: (sessionId, text) => runtimeForSession(sessionId).typeLineAsync(sessionId, text),
  terminalInFolder: pipelineTerminalInFolder,
  // The pane, and how CodeDeck's own attachment to it stands: input written through a browser's
  // or a run's tmux client goes wherever that client is.
  inspectTerminal: async (sessionId) => {
    const entry = sessions.get(sessionId);
    return {
      pane: await runtimeForSession(sessionId).inspectPaneAsync(sessionId),
      attachment: entry ? {
        alive: entry.alive, wsAttached: entry.wsAttached, clientDetached: entry.clientDetached ?? false,
        backgroundHolds: entry.backgroundHolds ?? 0, controllerId: entry.controllerId ?? null,
        sshAuthCheck: pendingSshAuthCheck(entry.replayBuffer.map(chunk => chunk.data)),
      } : null,
    };
  },
  readProgress: readPipelineProgress,
  readProgressCount: async run => loopProgressCount(await readPipelineProgress(run)),
  decisionStore: pipelineDecisionStore,
  answerStore: pipelineAnswerStore,
  noteStore: pipelineNoteStore,
  phaseRoundStore: pipelinePhaseRoundStore,
  reviewStore: pipelineReviewStore,
  createWorktree: async (run) => {
    const project = normalizeProjects(loadProjects()).find(candidate => candidate.name === run.project);
    const location = project ? getProjectLocation(project, run.host) : null;
    if (!location?.path) throw new Error(`Project ${run.project} not found on host ${run.host || 'local'} for worktree create`);
    const tools = resolveHostTools(run.host);
    return createPipelineWorktree({
      homePath: run.homePath,
      worktreePath: run.worktreePath,
      branch: run.worktreeBranch,
      projectPath: location.path,
      execFile: tools.execFile,
      mkdir: tools.mkdir,
    });
  },
  removeWorktree: async (run) => {
    const tools = resolveHostTools(run.host);
    return removePipelineWorktree({
      homePath: run.homePath,
      worktreePath: run.worktreePath,
      execFile: tools.execFile,
    });
  },
  listDirtyPaths: async ({ worktreePath, host }) => {
    const tools = resolveHostTools(host);
    return listPipelineDirtyPaths({ worktreePath, execFile: tools.execFile });
  },
  // Where a run may work and read: the worktrees of its task and the project's other repositories, as they are when a step starts.
  listRunPlaces: pipelinePlaces,
  fingerprintSources: async (run, { excludeProgress = false } = {}) => sourceFingerprint(
    (await pipelinePlaces(run)).worktrees, resolveHostTools(run.host).execFile,
    excludeProgress ? { path: run.worktreePath, file: run.definition.progressFile } : null,
  ),
  prepareNotes: ({ host, ...opts }) => {
    const tools = resolveHostTools(host);
    return preparePipelineNotes({ ...opts, fs: tools.fs, execFile: tools.execFile });
  },
  readGradleReceipts: ({host,...opts}) => readGradleReceipts({...opts,fs:resolveHostTools(host).fs}),
  readNote: ({ host, ...opts }) => readPipelineNote({ ...opts, fs: resolveHostTools(host).fs }),
  writeFeedback: ({ host, ...opts }) => writePipelineFeedback({ ...opts, fs: resolveHostTools(host).fs }),
  writeBrief: ({ host, ...opts }) => writePipelineBrief({ ...opts, fs: resolveHostTools(host).fs }),
  writeCommitNote: (run, content) => writePipelineCommitNote(run, content, { fs: resolveHostTools(run.host).fs }),
  verifyAttachments: ({ host, ...opts }) => verifyPipelineAttachments({ ...opts, fs: resolveHostTools(host).fs }),
  inspectCommitWorktree: (tree, host) => inspectPipelineCommitWorktree(tree, resolveHostTools(host).execFile),
  canReclaimReleasedTaskWorktree: run => canReclaimReleasedTaskRun({ run, taskStore, runStore: pipelineRunStore }),
  pathExists: async (target, host) => {
    try {
      return await resolveHostTools(host).pathExists(target);
    } catch {
      return false;
    }
  },
  startSession: async ({ project, cwd, host }) => {
    const started = await startSessionWithWorktree(project, { cwd, host, skipSync: true });
    if (started.host !== host || started.cwd !== cwd || !await pipelineTerminalInFolder(started.id, cwd, host)) throw new Error(`Pipeline terminal ${started.id} did not start at ${host}:${cwd}`);
    return started.id;
  },
  attachBackground: (sessionId, { cwd } = {}) => attachBackgroundSessionAsync(
    sessionId, sessions, runtimeForSession(sessionId), deletedSessionIds,
    { cwd, onSessionEnded: terminalEnded, suggestions: promptSuggestions.transport },
  ),
  // Resume returns a step to its own terminal while that terminal can still be attached to.
  terminalAvailable: (sessionId) => backgroundSessionAvailableAsync(
    sessionId, sessions, runtimeForSession(sessionId), deletedSessionIds,
  ),
  readRoundLimits: () => pipelineSettingsStore.get().roundLimits,
  readTimeouts: () => pipelineSettingsStore.get().timeouts,
  readAgentPluginsOff: () => pipelineSettingsStore.get().agentPluginsOff,
  createWorkflow: ({ write, notify }) => {
    const { resetSettleSeconds, finalSignalIdleSeconds } = pipelineSettingsStore.get().timeouts;
    return createTerminalWorkflow({ write, notify, resetTimeoutMs: resetSettleSeconds * 1000, handoffIdleMs: finalSignalIdleSeconds * 1000 });
  },
  classifyReadiness: classifyAgentReadiness,
  readScreen: async (sessionId) => {
    const rt = runtimeForSession(sessionId);
    const snapshot = typeof rt.captureAgentScreenAsync === 'function'
      ? await rt.captureAgentScreenAsync(sessionId, PIPELINE_QUESTION_SCREEN_LINES)
      : await rt.captureAgentScreen(sessionId, PIPELINE_QUESTION_SCREEN_LINES);
    if (snapshot.historyGuaranteed !== true || typeof snapshot.data !== 'string') {
      throw new Error(`The terminal screen of ${sessionId} could not be read.`);
    }
    return snapshot.data.replace(/\r/g, '').split('\n');
  },
  readExecutionState: async (sessionId) => {
    const entry = sessions.get(sessionId);
    const entryExists = !deletedSessionIds.has(sessionId)
      && (Boolean(entry) || Boolean(resolveHostRuntime(sessionId)?.hostRuntime ?? terminalRuntime));
    const runtime = entry?.hostRuntime ?? resolveHostRuntime(sessionId)?.hostRuntime ?? terminalRuntime;
    let execution = {};
    let lines = [];
    try {
      // Capture via the runtime so tmux session names are sanitized (spaces/dots/Unicode).
      let snapshotText;
      const options = { onSnapshot: (text) => { snapshotText = text; } };
      if (typeof runtime.getSessionStatusAsync === 'function') {
        const status = await runtime.getSessionStatusAsync(entry, sessionId, options);
        execution = status?.executionState ?? {};
      } else if (typeof runtime.getSessionExecutionStateAsync === 'function') {
        execution = await runtime.getSessionExecutionStateAsync(sessionId, options);
      } else {
        execution = runtime.getSessionExecutionState?.(sessionId) ?? {};
      }
      if (typeof snapshotText === 'string') {
        lines = snapshotText.replace(/\r/g, '').split('\n');
      }
    } catch (err) {
      console.warn(`[pipelines] execution state failed session=${sessionId} error=${err.message}`);
    }
    const profile = findAgentProfile({
      foregroundCommand: execution.foregroundCommand,
      lines,
    });
    const isAlive = entry?.alive !== false && entryExists;
    return {
      executionReason: execution.executionReason,
      foregroundCommand: execution.foregroundCommand,
      lines,
      profile,
      isAlive,
      entryExists,
    };
  },
});
pipelineRunEngineRef.current = pipelineRunEngine;
process.once('exit', startPerformanceMonitor(performanceMonitor.refresh, message => console.warn(message)));
// Worktrees in use from before tasks existed become tasks. A failure here is reported and
// leaves those worktrees as they were; it must not keep the terminals from starting.
try {
  const adopted = await adoptWorktrees({
    taskStore, runStore: pipelineRunStore, worktreeStore: terminalSessionWorktreeStore,
    findProject: name => loadProjects().find(project => project.name === name) ?? null,
    listWorktrees: ({ projectPath }) => listPipelineWorktrees({ projectPath, execFile }),
  });
  if (adopted.length) console.log(`[tasks] adopted ${adopted.length} existing worktree(s) as tasks`);
} catch (error) {
  console.error('[tasks] adopting existing worktrees failed:', error);
}
// Attached starts a stop interrupted are settled before any start is served.
// One staging root per database, so starting another instance never clears this one's uploads.
const pipelineAttachmentStagingRoot = attachmentStagingRootFor(db.name);
// Reads the holds of an adaptive run and hands the owner's answers over. Made before the reconciliation,
// where the engine may already ask for them, and started after it.
const recoveryRelay = createRecoveryRelay({
  runStore: pipelineRunStore,
  board: crewSettings,
  resume: (runId, answer) => pipelineRunEngine.answer(runId, answer, { decided: true }),
  typed: (runId, operationId) => pipelineAnswerStore.list(runId).some(({ answer }) => answer.includes(operationId)),
  now: () => new Date().toISOString(),
  warn: message => console.warn(message),
});
const reconciledStarts = await reconcileAttachmentStarts({
  requestStore: pipelineRequestStore, runStore: pipelineRunStore, stagingRoot: pipelineAttachmentStagingRoot,
});
if (reconciledStarts.published.length || reconciledStarts.failed.length) {
  console.log(`[pipelines] reconciled interrupted attached starts published=${reconciledStarts.published.length} failed=${reconciledStarts.failed.length}`);
}
const evalPipeline = createEvalPipeline({
  runStore: pipelineRunStore, engine: pipelineRunEngine, closeSession: deleteTerminalSession,
});
const kickEvalQueue = () => evalQueue.tick().catch((error) => console.error('[evals] queue tick failed:', error));
const evalBatches = createEvalBatchService({
  caseStore: evalCaseStore, runStore: evalRunStore, agentStore: pipelineAgentStore,
  casesRoot: EVAL_CASES_ROOT, workRoot: EVAL_WORK_ROOT, onQueued: kickEvalQueue,
  stopActive: (id) => evalQueue.stopActive(id),
});
const replayWorking = () => pipelineRunStore.list().some(run => run.purpose === 'work'
  && RUN_STILL_WORKING.has(run.status) && pipelineRunStore.attribution(run.id)?.trialId);
workflowExperiments = createWorkflowExperiments({
  db, workflows: pipelineWorkflowStore, agents: pipelineAgentStore,
  cases: { get: id => experimentCase(EVAL_CASES_ROOT, evalCaseStore.get(id)) },
  proposals: improvements.proposals,
  requiresCorroboration: improvements.requiresCorroboration,
  requireCorroboration: improvements.requireCorroboration,
  execute: createWorkflowExecutor({
    pipeline: evalPipeline, runStore: pipelineRunStore, casesRoot: EVAL_CASES_ROOT, workRoot: EVAL_WORK_ROOT,
  }),
  incompatibility, interrupt: id => evalPipeline.interruptRun(id),
  busy: () => evalQueue.isWorking() || replayWorking(),
  now: () => new Date().toISOString(),
});
evalQueue = createEvalQueue({
  runStore: evalRunStore, batches: evalBatches, pipeline: evalPipeline,
  resolveCheckout: (row) => resolveEvalCheckout(loadProjects, row),
  replayWorking: () => workflowExperiments.isWorking() || replayWorking(),
  getSetupAgent: () => {
    const settings = pipelineSettingsStore.get();
    if (settings.setupAgentId === null) return null;
    const agent = pipelineAgentStore.get(settings.setupAgentId);
    if (!agent) return null;
    const { command } = launchCommandAtEffort(agent.launchCommand, settings.setupEffort ?? '');
    return command === null ? null : { ...agent, launchCommand: command };
  },
  onError: (error) => console.error('[evals] run failed:', error),
});
// A measurement always gets a fresh attempt after restart, before normal run reattachment.
await workflowExperiments.recover();
await evalQueue.recover();
const reconciledRuns = await pipelineRunEngine.reconcileOnStartup();
if (reconciledRuns.reattached.length || reconciledRuns.interrupted.length) {
  console.log(`[pipelines] reconciled startup runs reattached=${reconciledRuns.reattached.length} interrupted=${reconciledRuns.interrupted.length}`);
}
const readRunClock = createRunClock(db);
// Measures the runs that asked for it, and only observes them. After the reconciliation, which ends the
// intervals the last stop left open.
const objectiveCollector = createObjectiveCollector({
  runStore: pipelineRunStore, readRunClock,
  memberActivity: query => crewSettings.activity(query),
  isContainerAgent: crewSettings.isCrewLaunch,
  now: () => new Date().toISOString(),
  warn: message => console.warn(message),
});
const boardRecords = createBoardRecords({
  db, runStore: pipelineRunStore,
  staffing: query => crewSettings.staffing(query),
  reuse: query => crewSettings.reuse(query),
});
boardRecords.start();
objectiveCollector.start();
recoveryRelay.start();
const improvementTick = () => {
  reviewTick();
  improvements.tickCorroboration().catch(() => console.error('[improvements] Could not process corroboration.'));
};
const reviewInterval = setInterval(improvementTick, 30000);
reviewInterval.unref();
setImmediate(improvementTick);
process.once('exit', () => { clearInterval(reviewInterval); reviewModel.shutdown(); });
const experimentInterval = setInterval(() => {
  workflowExperiments.tick().catch(() => console.error('[experiments] Could not evaluate workflow proposal.'));
}, 30000);
experimentInterval.unref();
process.once('exit', () => clearInterval(experimentInterval));
const evalInterval = setInterval(kickEvalQueue, 2000);
evalInterval.unref();
setImmediate(kickEvalQueue);
app.use(createEvalsRouter({
  caseStore: evalCaseStore, runStore: evalRunStore, batches: evalBatches, loadProjects,
  pipelineRunStore, noteStore: pipelineNoteStore, readRunClock,
  findRole: (name) => pipelineRoleStore.findByName(name),
}));
app.use(createCrewSettingsRouter({
  db, service: crewSettings, pipelineRunStore, noteStore: pipelineNoteStore, performanceMonitor,
  effortReviewDirectory: path.join(os.homedir(), '.codedeck', 'effort-reviews'),
}));
const pipelinesRouter = createPipelinesRouter({
  launchRefusal: crewSettings.refusalToStart,
  developmentPolicy,
  links: qualityLinks,
  db,
  attachmentStagingRoot: pipelineAttachmentStagingRoot,
  improvements: {
    ...improvements, performanceMonitor, experiments: workflowExperiments,
    experimentCases: () => evalCaseStore.list()
      .filter(c => c.state === 'ready' && c.validation?.passed && c.validation.revision === c.revision)
      .map(({ id, name, role, project, revision }) => ({ id, name, role, project, revision })),
  },
  teamScoring,
  agentStore: pipelineAgentStore,
  namingStore,
  roleStore: pipelineRoleStore,
  workflowStore: pipelineWorkflowStore,
  teamStore: pipelineTeamStore,
  templateStore: pipelineTemplateStore,
  stepPresetStore: pipelineStepPresetStore,
  settingsStore: pipelineSettingsStore,
  runStore: pipelineRunStore,
  requestStore: pipelineRequestStore,
  decisionStore: pipelineDecisionStore,
  noteStore: pipelineNoteStore,
  phaseRoundStore: pipelinePhaseRoundStore,
  reviewStore: pipelineReviewStore,
  answerStore: pipelineAnswerStore,
  taskStore,
  taskService,
  findProject: name => loadProjects().find(project => project.name === name) ?? null,
  engine: pipelineRunEngine,
  taskDriverOwns: taskId => taskDrivers.ownsTask(taskId),
  // Close run closes the terminals the run's steps used, where they still are that run's.
  closeRunTerminals: createRunTerminalCloser({
    isOpen: sessionId => sessions.has(sessionId) || terminalRuntime.isSessionRecoverable(sessionId),
    placeOf: createTerminalPlaces({
      readRecord: sessionId => terminalSessionWorktreeStore.get(sessionId),
      findProject: name => loadProjects().find(project => project.name === name) ?? null,
    }),
    deleteSession: deleteTerminalSession,
  }),
  execFile,
  resolveHostTools,
});
// Created after the pipelines router has created the audit and attempt tables it reads, and
// mounted in front of it: the pipelines router answers 404 for any path of its own it does not know.
app.use(createAgentReliabilityRouter({ service: createAgentReliability(db) }));
app.use(createResumeCausesRouter({ service: createResumeCauses(db) }));
app.use(createRunTurnsRouter({ runStore: pipelineRunStore }));
app.use(createObjectivesRouter({
  runStore: pipelineRunStore,
  projection: createObjectiveProjection({ runStore: pipelineRunStore, requestStore: pipelineRequestStore, links: qualityLinks, readRunClock, boardRecords }),
  onAnswer: runId => recoveryRelay.deliver(runId),
}));
// The Claude Code plugins installed on this machine, for the list of plugins switched off for run agents.
app.use(createAgentPluginsRouter({ service: createClaudePlugins({
  installedPath: path.join(os.homedir(), '.claude', 'plugins', 'installed_plugins.json'),
  settingsPath: path.join(os.homedir(), '.claude', 'settings.json'),
}) }));
app.use(pipelinesRouter);

const assistantRunView = createRunViewBuilder({ runStore: pipelineRunStore, taskStore, workflowStore: pipelineWorkflowStore, decisionStore: pipelineDecisionStore, noteStore: pipelineNoteStore, phaseRoundStore: pipelinePhaseRoundStore, progressReader: pipelineProgressReader, resolveHostTools, ownsDevelopment: developmentPolicy.owns });
const assistantConversationStore = createConversationStore(db);
const assistantSettingsStore = createAssistantSettingsStore(db, { agentStore: pipelineAgentStore });
const assistantProposalStore = createProposalStore(db);
const assistantProposalExecutor = createProposalExecutor({
  proposalStore: assistantProposalStore,
  landing: taskLanding,
  taskService,
  mainCommit: createMainCommit({ repositories: projectRepositories, execFile }),
  startRun: pipelinesRouter.startRun,
  runActions: pipelinesRouter.runActions,
});
const assistantSessionTokens = createSessionTokens();
const findAssistantProject = name => loadProjects().find(project => project.name === name) ?? null;
const composeAssistantSituation = name => composeSituation({
  projectName: name,
  findProject: findAssistantProject,
  repositoryService: projectRepositories,
  taskStore,
  landing: taskLanding,
  runStore: pipelineRunStore,
  runView: assistantRunView,
  execFile,
});
const assistantUrl = `http://127.0.0.1:${process.env.PORT || 43001}`;
const assistantSocketHandler = createAssistantSocketHandler({
  settings: () => assistantSettingsStore.settings(), agentStore: pipelineAgentStore,
  findProject: findAssistantProject,
  store: assistantConversationStore,
  proposalStore: assistantProposalStore,
  compose: composeAssistantSituation,
  sessionTokens: assistantSessionTokens,
  assistantUrl,
});
assistantWss.on('connection', assistantSocketHandler);
app.use(createAssistantRouter({
  activity: () => assistantSocketHandler.activity(),
  settingsStore: assistantSettingsStore,
  onFullPermissionsRevoked: () => assistantSocketHandler.revokeFullPermissions(),
  store: assistantConversationStore,
  proposalStore: assistantProposalStore,
  proposalExecutor: assistantProposalExecutor,
  findProject: findAssistantProject,
  compose: composeAssistantSituation,
  sessionTokens: assistantSessionTokens,
  repositoryService: projectRepositories,
  taskStore,
  landing: taskLanding,
  runStore: pipelineRunStore,
  noteStore: pipelineNoteStore,
  runView: assistantRunView,
  onProposal: assistantSocketHandler.pushProposal,
  onSituationFlags: assistantSocketHandler.pushSituation,
  teamStore: pipelineTeamStore,
  workflowStore: pipelineWorkflowStore,
  agentStore: pipelineAgentStore,
}));

const agentHistory = createAgentHistory({ home: os.homedir(), fs: fsSync, Database: db.constructor });
const resolveAgentHostRunner = hostName => resolveHostRunner(hostName, {
  loadHosts,
  createRunner: createReachabilityAwareRunner,
  getReachability: hostReachability.getReachability,
});
const remoteAgentHistory = createRemoteAgentHistory({ resolveHostRunner: resolveAgentHostRunner });
const materializeAgentSession = createSessionMaterializer({ resolveHostRunner: resolveAgentHostRunner });
app.use(createAgentSessionsRouter({
  loadProjects,
  loadTaskWorktrees: () => taskStore.list().flatMap(task => task.worktrees.map(worktree => ({
    project: task.project,
    worktreePath: worktree.worktreePath,
    open: worktree.state === 'active' || worktree.state === 'pr_open',
  }))),
  history: agentHistory,
  remoteHistory: remoteAgentHistory,
  materializeSession: materializeAgentSession,
  startSession: (projectName, options) => startSessionWithWorktree(projectName, options),
  submitCommand: (sessionId, command, options) => {
    const tools = resolveHostTools(options?.host);
    const execFileAsync = (cmd, args, opts) => new Promise((resolve, reject) => {
      tools.execFile(cmd, args, opts, (err, stdout, stderr) => (err ? reject(err) : resolve({ stdout, stderr })));
    });
    return submitDetachedCommand(sessionId, command, {
      execFile: execFileAsync,
      sleep: ms => new Promise(resolve => setTimeout(resolve, ms)),
    });
  },
}));
app.use(createMobileRouter({
  store: mobileStore, notifications: mobileNotifications,
  notificationsReady: () => notificationProvider !== null, ...mobileDiscovery,
  startSession: projectId => startSessionWithWorktree(projectId),
  setSessionState: (sessionId, patch) => sessionStateService.apply(sessionId, patch),
  terminalMetrics: () => ({
    attachments: [...sessions.values()].reduce((sum, entry) => sum + (entry.attachments?.size ?? 0), 0),
    controlConflicts: [...sessions.values()].reduce((sum, entry) => sum + (entry.controlConflicts ?? 0), 0),
  }),
}));
// Before the first notification round and before any request: what the last process left is settled first.
terminalDrivers.start();
taskDrivers.start();
mobileNotifications.start();
process.once('exit', () => mobileNotifications.stop());
const sessionPruneTimer = setInterval(() => {
  const onPruned = (sessionId, entry) => {
    mobileStore.retireSession(sessionId);
    terminalSessionWorktreeStore.clear(sessionId);
    promptSuggestions.ended(sessionId);
    pipelineRunEngineRef.current?.notifySessionClosed?.(sessionId);
    console.log(`[terminal] pruned session=${sessionId} host=${entry.host ?? 'local'} alive=${entry.alive} wsAttached=${entry.wsAttached}`);
  };
  pruneTerminalSessions({ sessions, runtime: terminalRuntime, onPruned });
  pruneRemoteTerminalSessions({ sessions, onPruned, getReachability: hostReachability.getReachability }).catch((error) => {
    console.warn(`[terminal] remote prune failed error=${error.message}`);
  });
}, 60 * 1000);
sessionPruneTimer.unref?.();

const terminalWsOptions = {
  resolveHostRuntime,
  getReachability: hostReachability.getReachability,
  onInput: (sessionId, data) => {
    terminalDrivers.ownerInput(sessionId, data);
    taskDrivers.ownerInput(sessionId, data);
    sessionAttention.touch(sessionId);
    namingService.input(sessionId, data);
  },
  onDesktopActivity: () => { lastDesktopActivityAt = Date.now(); },
  getSessionIncarnation: (id, { create } = {}) => create ? mobileStore.ensureIncarnation(id) : mobileStore.currentIncarnation(id),
  onSessionEnded: terminalEnded,
  // Also what a terminal of this name left when it ended while the backend was down.
  onNewSession: sessionId => { terminalSessionWorktreeStore.clear(sessionId); promptSuggestions.ended(sessionId); },
  suggestions: promptSuggestions.transport,
  adoptSessionIncarnation: mobileStore.adoptIncarnation,
};
wss.on('connection', (ws, req) => {
  handleWsConnection(ws, req, sessions, terminalRuntime, deletedSessionIds, reservedSessionIds, terminalWsOptions);
});

// -------------------------------------------------------------------
// Kill a terminal session explicitly
// -------------------------------------------------------------------
app.delete('/api/terminal/:sessionId', createTerminalDeleteHandler(terminalDeleteDeps));

// -------------------------------------------------------------------
// Start
// -------------------------------------------------------------------
const PORT = process.env.PORT || 43001;
const clientDist = fileURLToPath(new URL('../client/dist/', import.meta.url));
app.use(express.static(clientDist));
app.get('/', (_req, res) => res.sendFile(path.join(clientDist, 'index.html')));
// A landing changes Git, the task's folder and the task's record in turn. Merging a task of CodeDeck
// itself changes this backend's files, and the watcher then stops it in the middle: let it finish first.
const shutdown = createShutdown({
  pending: () => taskLanding.idle(),
  // Drivers type and ask nothing from the signal on. The ones that wait go on after the next start.
  // A running request for a suggestion is ended with its process.
  stopWork: async () => {
    recoveryRelay.stop();
    objectiveCollector.stop();
    boardRecords.stop();
    const stops = await Promise.allSettled([terminalDrivers, taskDrivers, promptSuggestions].map(async service => service.close()));
    const failure = stops.find(({ status }) => status === 'rejected');
    if (failure) throw failure.reason;
  },
  timeoutMs: 60_000,
  exit: code => process.exit(code),
  log: message => console.log(message),
});
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));

server.listen(PORT, '127.0.0.1', () => {
  console.log(`CodeDeck server running on http://localhost:${PORT}`);
});
