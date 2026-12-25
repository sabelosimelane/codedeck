import { sessionIdForTmuxName } from './mobile-integration.js';
import { workerParent } from './worker-terminal.js';
import {
  getTerminalRuntimeStatus,
  TERMINAL_EXECUTION_DEAD,
  TERMINAL_EXECUTION_UNKNOWN,
  TERMINAL_SNAPSHOT_WINDOW_LINES,
} from './terminal-runtime.js';

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function isProjectSessionId(sessionId, projectName) {
  if (!sessionId || !projectName) return false;
  return new RegExp(`^${escapeRegExp(projectName)}-\\d+$`).test(sessionId);
}

function doesSessionBelongToConfiguredProject(sessionId, projects = []) {
  return projects.some(project => isProjectSessionId(sessionId, project.name));
}

function liveWorkers(names, projects, deleted) {
  const present = new Set(names);
  const workers = new Set();
  for (const name of present) {
    const parent = workerParent(name);
    if (!parent || !present.has(parent)) continue;
    const coordinator = sessionIdForTmuxName(parent, projects);
    if (deleted.has(coordinator) || !doesSessionBelongToConfiguredProject(coordinator, projects)) continue;
    const id = coordinator + name.slice(parent.length);
    if (!deleted.has(id)) workers.add(id);
  }
  return workers;
}

function executionDetails(state) {
  return {
    agentCli: state.agentCli ?? null,
    backgroundAgents: state.backgroundAgents ?? 0,
    backgroundShells: state.backgroundShells ?? 0,
    needsInput: state.needsInput ?? false,
  };
}

export function listTerminalSessions({
  sessions,
  runtime,
  projects = [],
  deletedSessionIds = new Set(),
  computeHealth,
  computeStallReason,
  sanitizePreviewLine,
  statusCache = null,
  resolveHostRuntime = null,
  getReachability = null,
  worktreeStore = null,
  // The driver's `reading` (terminal-driver/projection.js): a pause of a driven terminal is listed as work.
  projectStatus = null,
} = {}) {
  // The cache is asked for the identity after the state: both are then of the same reading.
  const published = (sessionId, state, reachability) => (projectStatus === null || reachability?.reachability === 'unreachable'
    ? state
    : projectStatus(sessionId)(statusCache?.getSessionIncarnation?.(sessionId) ?? null, state));

  const result = [];
  const seenSessionIds = new Set();
  const runtimeStatus = getTerminalRuntimeStatus(runtime);
  const names = statusCache?.getDetachedSessionIds
    ? statusCache.getSessionNames?.() ?? []
    : runtime.listSessionIds?.() ?? [];
  const workers = liveWorkers(names, projects, deletedSessionIds);

  for (const [sessionId, entry] of sessions) {
    // Releasing a client leaves its resumable entry in memory. Worker turns end with tmux.
    if (workerParent(sessionId) && !workers.has(sessionId)) continue;
    // Remote sessions must never be resolved against the LOCAL tmux server.
    // The status cache routes through entry.hostRuntime; the sync fallback
    // has no async path, so it reports last-known values instead of lying.
    const isRemote = typeof entry.host === 'string' && entry.host !== 'local';
    const cwd = statusCache?.getSessionCwd
      ? statusCache.getSessionCwd(entry, sessionId)
      : isRemote
        ? entry.cwd
        : runtime.getSessionCwd?.(entry, sessionId) || entry.cwd;
    // A client-detached entry released only its tmux attachment — the durable
    // session is still inspectable by name (exactly like the detached-id sweep
    // below), so keep polling real execution state instead of freezing the
    // cockpit on a static 'unknown' while a background command runs.
    const durableSessionInspectable = entry.alive || entry.clientDetached === true;
    const reachability = getReachability?.(entry.host ?? 'local');
    const rawState = durableSessionInspectable
      ? statusCache?.getSessionExecutionState
        ? statusCache.getSessionExecutionState(entry, sessionId)
        : (isRemote ? undefined : runtime.getSessionExecutionState?.(sessionId)) ?? {
          executionStatus: TERMINAL_EXECUTION_UNKNOWN,
          foregroundCommand: null,
          executionReason: 'runtime_unavailable',
          executionConfidence: 'low',
        }
      : entry.remoteDetached
        ? {
          // SSH drop: the remote tmux session is presumed alive — truthfully
          // unknown, never confidently dead (Spec §8.2).
          executionStatus: TERMINAL_EXECUTION_UNKNOWN,
          foregroundCommand: null,
          executionReason: 'host_connection_lost',
          executionConfidence: 'low',
        }
        : {
          executionStatus: TERMINAL_EXECUTION_DEAD,
          foregroundCommand: null,
          executionReason: 'pane_dead',
          executionConfidence: 'high',
        };
    const executionState = published(sessionId, rawState, reachability);
    seenSessionIds.add(sessionId);

    result.push({
      sessionId,
      worktreePath: worktreeStore?.get(sessionId)?.worktreePath ?? null,
      host: entry.host ?? 'local',
      ...reachability,
      cwd,
      startedAt: entry.startedAt,
      lastOutputAt: entry.lastOutputAt,
      lastSubstantialOutputAt: entry.lastSubstantialOutputAt ?? entry.lastOutputAt,
      lastOutputLine: sanitizePreviewLine(entry.lastOutputLine || ''),
      // Client-detached durable sessions are alive — only the attachment PTY
      // was released. Reporting alive:false would render them dead in the
      // cockpit and drop them from cross-browser layout hydration.
      alive: durableSessionInspectable,
      ...executionState,
      ...executionDetails(executionState),
      runtimeType: entry.runtimeType ?? runtime.type ?? 'pty',
      snapshotWindowLines: entry.snapshotWindowLines ?? (entry.runtimeType === 'tmux' ? TERMINAL_SNAPSHOT_WINDOW_LINES : null),
      historyGuaranteed: entry.historyGuaranteed ?? (entry.runtimeType === 'tmux'),
      historyWarningReason: entry.historyWarningReason ?? null,
      historyWarningMessage: entry.historyWarningMessage ?? null,
      ...runtimeStatus,
      wsAttached: entry.wsAttached ?? false,
      lastAttachAt: entry.lastAttachAt ?? null,
      lastClientAckAt: entry.lastClientAckAt ?? null,
      lastSeq: entry.lastSeq ?? 0,
      health: computeHealth(entry),
      stallReason: computeStallReason(entry),
    });
  }

  const detachedSessionIds = statusCache?.getDetachedSessionIds
    ? statusCache.getDetachedSessionIds({ projects, deletedSessionIds, seenSessionIds })
    : names.map(name => sessionIdForTmuxName(name, projects));

  for (const sessionId of new Set([...detachedSessionIds, ...workers])) {
    if (seenSessionIds.has(sessionId)) continue;
    if (deletedSessionIds.has(sessionId)) continue;
    if (!workers.has(sessionId) && !doesSessionBelongToConfiguredProject(sessionId, projects)) continue;

    // Detached ids can live on any configured host — attribute them so the
    // status cache polls the owning host, never the local tmux server.
    const hostResolution = resolveHostRuntime ? resolveHostRuntime(sessionId) : null;
    const detachedEntry = {
      alive: true,
      wsAttached: false,
      runtimeType: runtime.type ?? 'pty',
      lastOutputAt: null,
      lastSubstantialOutputAt: null,
      lastOutputLine: '',
      lastAttachAt: null,
      lastClientAckAt: null,
      lastSeq: 0,
      ...(hostResolution ? { host: hostResolution.host, hostRuntime: hostResolution.hostRuntime } : {}),
    };
    const isRemoteDetached = !!hostResolution;
    const cwd = statusCache?.getSessionCwd
      ? statusCache.getSessionCwd(detachedEntry, sessionId)
      : isRemoteDetached
        ? null
        : runtime.getSessionCwd?.({ cwd: null }, sessionId) || null;
    const reachability = getReachability?.(hostResolution?.host ?? 'local');
    const rawState = statusCache?.getSessionExecutionState
      ? statusCache.getSessionExecutionState(detachedEntry, sessionId)
      : (isRemoteDetached ? undefined : runtime.getSessionExecutionState?.(sessionId)) ?? {
        executionStatus: TERMINAL_EXECUTION_UNKNOWN,
        foregroundCommand: null,
        executionReason: 'runtime_unavailable',
        executionConfidence: 'low',
      };
    const executionState = published(sessionId, rawState, reachability);

    result.push({
      sessionId,
      worktreePath: worktreeStore?.get(sessionId)?.worktreePath ?? null,
      host: hostResolution?.host ?? 'local',
      ...reachability,
      cwd,
      startedAt: null,
      lastOutputAt: null,
      lastSubstantialOutputAt: null,
      lastOutputLine: '',
      alive: true,
      ...executionState,
      ...executionDetails(executionState),
      runtimeType: runtime.type ?? 'pty',
      snapshotWindowLines: runtime.type === 'tmux' ? TERMINAL_SNAPSHOT_WINDOW_LINES : null,
      historyGuaranteed: runtime.type === 'tmux',
      historyWarningReason: null,
      historyWarningMessage: null,
      ...runtimeStatus,
      wsAttached: false,
      lastAttachAt: null,
      lastClientAckAt: null,
      lastSeq: 0,
      health: computeHealth(detachedEntry),
      stallReason: computeStallReason(detachedEntry),
    });
  }

  return result;
}
