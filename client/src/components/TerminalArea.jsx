import React, { useState, useEffect, useCallback, useRef } from 'react';
import Terminal from './Terminal';
import { useWorkerTerminals } from './useWorkerTerminals';
import { workerTerminalId } from '../utils/terminalProjectMatch';
import TerminalTabBar from './TerminalTabBar';
import PaneDivider from './PaneDivider';
import { removeSessionsFromLayout } from '../utils/closedSessions.js';
import { Check, Plus, X, Columns, Eraser, Bug, Paintbrush, TerminalSquare, RotateCcw, Eye, EyeOff, Hourglass, Search, Play, Server, Maximize2, Minimize2 } from 'lucide-react';
import NewTaskDialog from './tasks/NewTaskDialog.jsx';
import SyncConflictDialog from './SyncConflictDialog.jsx';
import { ConfirmDialog } from './ui/index.jsx';
import { createTask, openTaskTerminal } from '../utils/tasksApi.js';
import TerminalInspector from './TerminalInspector';
import DriverButton, { DriverTabIcon } from './drivers/DriverButton.jsx';
import { NO_DRIVERS, useDriverControls } from './drivers/useDriverControls.jsx';
import TaskView from './tasks/TaskView.jsx';
import TaskLandingBar from './tasks/TaskLandingBar.jsx';
import { useToast } from './ToastContext';
import {
  shouldPersistLayout,
  shouldRenderProjectTerminals,
} from '../utils/terminalLayout';
import { resolveInitialTerminalState } from '../utils/terminalLayoutState';
import {
  getDisplayTabTerminalStatus,
  getDisplayTerminalStatus,
  getVisualTabTerminalStatus,
  getVisualTerminalStatus,
  getTerminalPaneLabel,
} from '../utils/terminalActivity';
import { getTerminalTabLabel } from '../utils/terminalTabLabel';
import SessionTitleActions from './SessionTitleActions';
import { getTerminalPaneCwd } from '../utils/terminalPaneCwd';
import { describeWorktreeGroup, groupPlaces, parseSessionWorktree, placeForPath, repositoryLabelForPath, selectTabAfterClose } from '../utils/worktreeGroups';
import { openProjectTerminal } from '../utils/projectRepositoriesApi.js';
import { describeRunStatus } from '../utils/pipelineRunStatus';
import {
  getTabWaitingKey,
  isTabWaiting,
  orderTabsForDisplay,
  getQuietStatusSessionIds,
  getParkedPaneSessionIds,
} from '../utils/terminalWaiting';

const IS_MAC = /Mac|iPod|iPhone|iPad/.test(navigator.platform);
const DEFAULT_RUNTIME_BLOCKED_MESSAGE = 'Install tmux to enable durable CodeDeck terminals.';
function readWorktreeSelection(projectName) {
  try { return localStorage.getItem(`codedeck-worktree-${projectName}`) ?? 'main'; }
  catch (error) { console.warn(`Could not read worktree selection for ${projectName}: ${error.message}`); return 'main'; }
}

function readHostSelection(projectName, locations, fallbackHost) {
  try {
    const saved = localStorage.getItem(`codedeck-host-${projectName}`);
    if (saved && locations.some(loc => loc.host === saved)) return saved;
  } catch (error) {
    console.warn(`Could not read host selection for ${projectName}: ${error.message}`);
  }
  return fallbackHost;
}

function ShortcutHint({ label, keys, children }) {
  const [visible, setVisible] = useState(false);
  const timerRef = useRef(null);

  useEffect(() => {
    return () => clearTimeout(timerRef.current);
  }, []);

  return (
    <div
      className="shortcut-hint-wrapper"
      onMouseEnter={() => {
        timerRef.current = setTimeout(() => setVisible(true), 400);
      }}
      onMouseLeave={() => {
        clearTimeout(timerRef.current);
        setVisible(false);
      }}
    >
      {children}
      {visible && (
        <div className="shortcut-tooltip">
          <span className="shortcut-tooltip-label">{label}</span>
          {keys.length > 0 && (
            <span className="shortcut-tooltip-keys">
              {keys.map((key, i) => (
                <kbd key={i} className="shortcut-kbd">{key}</kbd>
              ))}
            </span>
          )}
        </div>
      )}
    </div>
  );
}

function formatShortcutTitle(label, keys) {
  return keys.length > 0 ? `${label} (${keys.join('+')})` : label;
}

let tabCounter = 0;
let sessionCounter = 0;

function getSessionNumber(projectName, sessionId) {
  if (!projectName || !sessionId) return null;
  const escapedName = projectName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const match = sessionId.match(new RegExp(`^${escapedName}-(\\d+)$`));
  return match ? Number(match[1]) : null;
}

function createPane(sessionId) {
  return {
    id: `pane-${sessionId}`,
    sessionId,
    widthFraction: 1,
    isConnected: true,
  };
}

function createTab(sessionId) {
  const pane = createPane(sessionId);
  return {
    id: `tab-${++tabCounter}`,
    label: getTerminalTabLabel([pane]),
    panes: [pane],
  };
}

// --- localStorage layout persistence helpers ---
const LAYOUT_KEY_PREFIX = 'codedeck-layout-';
const DELETED_SESSIONS_KEY_PREFIX = 'codedeck-deleted-sessions-';

function readDeletedSessionIds(projectName) {
  if (!projectName) return new Set();

  try {
    const raw = localStorage.getItem(DELETED_SESSIONS_KEY_PREFIX + projectName);
    if (!raw) return new Set();
    const parsed = JSON.parse(raw);
    return new Set(Array.isArray(parsed) ? parsed : []);
  } catch {
    return new Set();
  }
}

function writeDeletedSessionIds(projectName, sessionIds) {
  if (!projectName) return;

  try {
    const values = Array.from(new Set(sessionIds.filter(Boolean)));
    if (values.length === 0) {
      localStorage.removeItem(DELETED_SESSIONS_KEY_PREFIX + projectName);
      return;
    }
    localStorage.setItem(DELETED_SESSIONS_KEY_PREFIX + projectName, JSON.stringify(values));
  } catch {
    // non-critical
  }
}

function markDeletedSessionIds(projectName, sessionIds) {
  const next = readDeletedSessionIds(projectName);
  sessionIds.forEach(sessionId => next.add(sessionId));
  writeDeletedSessionIds(projectName, Array.from(next));

  try {
    const rawLayout = localStorage.getItem(LAYOUT_KEY_PREFIX + projectName);
    if (!rawLayout) return;
    const layout = JSON.parse(rawLayout);
    const prunedLayout = pruneLayoutByDeletedSessionIds(layout, next);
    localStorage.setItem(LAYOUT_KEY_PREFIX + projectName, JSON.stringify(prunedLayout));
  } catch {
    // non-critical
  }
}

function unmarkDeletedSessionIds(projectName, sessionIds) {
  const next = readDeletedSessionIds(projectName);
  sessionIds.forEach(sessionId => next.delete(sessionId));
  writeDeletedSessionIds(projectName, Array.from(next));
}

function pruneLayoutByDeletedSessionIds(layout, deletedSessionIds) {
  if (!layout) return null;
  if (!deletedSessionIds || deletedSessionIds.size === 0) return layout;

  const tabs = layout.tabs
    .map(tab => {
      const panes = tab.panes.filter(pane => !deletedSessionIds.has(pane.sessionId));
      if (panes.length === 0) return null;
      return {
        ...tab,
        label: getTerminalTabLabel(panes, tab.label),
        panes,
      };
    })
    .filter(Boolean);

  const activeTabId = tabs.find(tab => tab.id === layout.activeTabId)
    ? layout.activeTabId
    : tabs[tabs.length - 1]?.id ?? null;

  return {
    ...layout,
    tabs,
    activeTabId,
  };
}

function saveLayout(projectName, state) {
  if (!projectName) return;
  try {
    const data = {
      tabs: state.tabs,
      activeTabId: state.activeTabId,
      tabCounter,
      sessionCounter,
    };
    localStorage.setItem(LAYOUT_KEY_PREFIX + projectName, JSON.stringify(data));

    const persistedSessionIds = new Set(
      state.tabs.flatMap(tab => tab.panes.map(pane => pane.sessionId))
    );
    const deletedSessionIds = readDeletedSessionIds(projectName);
    const remainingDeletedSessionIds = Array.from(deletedSessionIds).filter(
      sessionId => persistedSessionIds.has(sessionId)
    );
    writeDeletedSessionIds(projectName, remainingDeletedSessionIds);
  } catch {
    // localStorage full or unavailable — non-critical, skip silently
  }
}

function loadLayout(projectName) {
  try {
    const raw = localStorage.getItem(LAYOUT_KEY_PREFIX + projectName);
    if (!raw) return null;
    const layout = JSON.parse(raw);
    return pruneLayoutByDeletedSessionIds(layout, readDeletedSessionIds(projectName));
  } catch {
    return null;
  }
}

function clearLayout(projectName) {
  try {
    localStorage.removeItem(LAYOUT_KEY_PREFIX + projectName);
    localStorage.removeItem(DELETED_SESSIONS_KEY_PREFIX + projectName);
  } catch {
    // non-critical
  }
}

const TAB_STATUS_STYLES = {
  none: {
    dotColor: 'rgba(138, 146, 166, 0.35)',
    dotShadow: 'none',
    borderColor: 'transparent',
    textColor: 'var(--text-muted)',
  },
  busy: {
    dotColor: 'var(--accent)',
    dotShadow: '0 0 12px rgba(95, 224, 186, 0.5)',
    borderColor: 'rgba(95, 224, 186, 0.38)',
    textColor: 'var(--text-primary)',
  },
  finished: {
    dotColor: 'var(--warning)',
    dotShadow: '0 0 10px rgba(251, 191, 36, 0.3)',
    borderColor: 'rgba(251, 191, 36, 0.35)',
    textColor: 'var(--text-primary)',
  },
  idle: {
    dotColor: 'var(--text-muted)',
    dotShadow: 'none',
    borderColor: 'rgba(154, 165, 184, 0.22)',
    textColor: 'var(--text-secondary)',
  },
  unknown: {
    dotColor: 'var(--text-muted)',
    dotShadow: 'none',
    borderColor: 'rgba(154, 165, 184, 0.18)',
    textColor: 'var(--text-muted)',
  },
  dead: {
    dotColor: 'var(--danger)',
    dotShadow: '0 0 10px rgba(248, 113, 113, 0.22)',
    borderColor: 'rgba(248, 113, 113, 0.28)',
    textColor: 'var(--text-primary)',
  },
};

// A waiting tab is parked, not gone: it keeps its place in the bar but gives up
// most of its width so the tabs still being worked in keep theirs.
const TAB_LABEL_MAX_WIDTH = 240;
const WAITING_TAB_LABEL_MAX_WIDTH = 96;

const PANE_STATUS_LABELS = {
  none: 'Live terminal attached',
  busy: 'Running',
  finished: 'Finished',
  idle: 'Idle',
  unknown: 'Unknown',
  dead: 'Disconnected',
};

const PANE_STATUS_TITLES = {
  none: 'status unavailable',
  busy: 'running',
  finished: 'finished',
  idle: 'idle',
  unknown: 'unknown',
  dead: 'disconnected',
};

function getPaneTerminalStatus(session, finishedSessionIds) {
  return session ? getDisplayTerminalStatus(session, finishedSessionIds) : 'unknown';
}

function getPaneVisualStatus(session, finishedSessionIds, mutedStatusSessionIds) {
  return session ? getVisualTerminalStatus(session, finishedSessionIds, mutedStatusSessionIds) : 'unknown';
}

function getPaneStatusTitle(sessionId, status, session) {
  const baseTitle = `${sessionId}: ${PANE_STATUS_TITLES[status] || status}`;
  return session?.executionReason
    ? `${baseTitle} (${session.executionReason})`
    : baseTitle;
}

/** With a run, the terminals sit inside its task view; without one they fill the area as before. */
function TaskFrame({ run, group, children, ...handlers }) {
  if (!run) return <>{children}</>;
  const described = group ? describeWorktreeGroup(group) : { title: run.workflowName, tooltip: undefined };
  // Named only where there is more than one repository to tell apart.
  const repository = group ? repositoryLabelForPath(group, run.worktree.path) : null;
  return <TaskView title={described.title} tooltip={described.tooltip} run={run} inTask={Boolean(group?.task)} repository={repository} {...handlers}>{children}</TaskView>;
}

function resizedWidths(widths, leftIndex, deltaPixels, containerWidth) {
  const availableWidth = containerWidth - (widths.length - 1) * 4;
  if (availableWidth <= 0 || leftIndex < 0 || leftIndex + 1 >= widths.length) return widths;
  const total = widths[leftIndex] + widths[leftIndex + 1];
  const min = 200 / availableWidth;
  if (total < 2 * min) return widths;
  const result = [...widths];
  result[leftIndex] = Math.max(min, Math.min(total - min, widths[leftIndex] + deltaPixels / availableWidth));
  result[leftIndex + 1] = total - result[leftIndex];
  return result;
}

export default function TerminalArea({
  project,
  worktreeBySession = new Map(),
  worktreeGroups = null,
  selectedWorktree,
  onSelectWorktree,
  sessionStatus = [],
  sessionTitles = {},
  onTitlesChanged = () => {},
  namingError = null,
  onSessionStatusRefresh = () => {},
  finishedSessionIds = new Set(),
  mutedStatusSessionIds = new Set(),
  waitingSessionIds = new Set(),
  onResetFinishedSession = () => {},
  onToggleMutedStatusSession = () => {},
  onToggleWaiting = () => {},
  onOpenSessionSearch = () => {},
  onOpenRunWorkflow = () => {},
  adoptSessions = [],
  onSessionsAdopted = () => {},
  pipelineRuns = [],
  onStopPipelineRun = () => {},
  onFinishPipelineRun,
  onResumePipelineRun = () => {},
  onContinuePipelineRun = () => {},
  onCleanupPipelineRun = () => {},
  onAnswerPipelineRun = async () => null,
  onLoadPipelineRunDecisions = async () => null,
  onLoadPipelineRunNotes = async () => null,
  onLoadPipelineRunReviews = async () => null,
  onLoadPipelineRunAnswers = async () => null,
  onApprovePipelineRun,
  onSendBackPipelineRun,
  onChangePipelineRunAgent,
  onTasksChanged = () => {},
  isTaskDismissed = () => false,
  onDismissTask,
  onTaskCreated,
  onTaskFinished,
  drivers = NO_DRIVERS,
}) {
  const [state, setState] = useState({ tabs: [], activeTabId: null });
  const [localWorktreeSelection, setLocalWorktreeSelection] = useState(() => readWorktreeSelection(project.name));
  const chooseWorktree = key => {
    setLocalWorktreeSelection(key);
    try { localStorage.setItem(`codedeck-worktree-${project.name}`, key); }
    catch (error) { console.warn(`Could not save worktree selection for ${project.name}: ${error.message}`); }
    onSelectWorktree?.(key);
  };
  const [activePaneId, setActivePaneId] = useState(null);
  // Focus mode: the active pane of the active tab fills the window. View state only; nothing to persist.
  const [isPaneMaximized, setIsPaneMaximized] = useState(false);
  // Focus mode belongs to the pane it was asked for; another project's terminals open normally.
  useEffect(() => { setIsPaneMaximized(false); }, [project.name]);
  const activePaneIdRef = useRef(activePaneId);
  activePaneIdRef.current = activePaneId;
  const [pendingSessionIds, setPendingSessionIds] = useState([]);
  const [inspectingSessionId, setInspectingSessionId] = useState(null);
  const [showWorktreeDialog, setShowWorktreeDialog] = useState(false);
  // The repository the owner picked for new terminals in the group on screen; forgotten when they move to another tab or group.
  const [placeChoice, setPlaceChoice] = useState(null);
  const [terminalRuntimeStatus, setTerminalRuntimeStatus] = useState(null);
  const stateRef = useRef(state);
  const containerRef = useRef(null);
  const terminalRefs = useRef(new Map());
  const intentionalOpenIds = useRef(new Set());
  const createdWorktreePathsRef = useRef(new Map());
  // A task made here is known before the next poll of the task list reports it.
  const createdTasksRef = useRef(new Map());
  const attachedAdoptRef = useRef(null);
  const prevProjectRef = useRef(null);
  // The project whose restored tabs the state holds; null while a project's restore is in flight.
  const stateProjectRef = useRef(null);
  const saveTimerRef = useRef(null);
  const restoringRef = useRef(false);
  const awaitingSessionHydrationRef = useRef(false);
  const layoutPersistenceSuspendedRef = useRef(false);
  const pendingSessionIdsRef = useRef(new Set());
  const { tabs, activeTabId } = state;
  const activeTab = tabs.find(t => t.id === activeTabId);
  // A path is shown in the group it belongs to: any repository of the project in Main, any worktree of a task in that task.
  const projectLocations = Array.isArray(project.locations) && project.locations.length > 0
    ? project.locations
    : [{ host: project.defaultHost || project.host || 'local', path: project.path, repositories: project.repositories || [] }];
  const isMainLocationPath = (value) => projectLocations.some(
    loc => loc.path === value || (loc.repositories ?? []).some(repo => repo.path === value),
  );
  const groupKeyOfPath = (value) => {
    if (value === undefined || value === null) return undefined;
    if (isMainLocationPath(value)) return 'main';
    const known = (worktreeGroups ?? []).find(group => (group.paths ?? [group.path]).includes(value));
    if (known) return known.key;
    for (const task of createdTasksRef.current.values()) {
      if (task.worktrees.some(worktree => worktree.worktreePath === value)) return task.worktreePath;
    }
    return value;
  };
  const tabGroupKey = tab => worktreeBySession.get(tab?.panes?.[0]?.sessionId)
    ?? groupKeyOfPath(createdWorktreePathsRef.current.get(`${project.name}:${tab?.panes?.[0]?.sessionId}`))
    ?? 'main';
  const groups = worktreeGroups ? [...worktreeGroups] : [{
    key: 'main', label: 'Main', path: project.path, isMain: true, run: null, task: null, worktrees: null, paths: [project.path],
    repositories: [{ name: project.path.replace(/\/+$/, '').split('/').pop(), path: project.path, own: true }],
  }];
  for (const tab of (worktreeGroups ? tabs : [])) {
    const key = tabGroupKey(tab);
    if (groups.some(group => group.key === key)) continue;
    // A task made here is known before the next poll of the task list reports it.
    const task = createdTasksRef.current.get(key) ?? null;
    groups.push({ key, label: key.split('/').pop(), path: key, isMain: false, run: null, task,
      worktrees: task ? task.worktrees : null, paths: task ? task.worktrees.map(worktree => worktree.worktreePath) : [key] });
  }
  const requestedGroup = selectedWorktree ?? localWorktreeSelection;
  const visibleGroups = groups.filter(group => !group.task || !isTaskDismissed(group.task));
  const visibleGroup = visibleGroups.some(group => group.key === requestedGroup) ? requestedGroup : 'main';
  const displayTabs = orderTabsForDisplay(groups.length > 1 ? tabs.filter(tab => tabGroupKey(tab) === visibleGroup) : tabs, waitingSessionIds);
  // The run shown is the newest open run of the place the owner is looking at.
  const visibleRun = pipelineRuns
    .filter(run => !worktreeGroups || (groupKeyOfPath(run.worktree.path) ?? 'main') === visibleGroup)
    .reduce((newest, run) => (!newest || String(run.createdAt ?? '') > String(newest.createdAt ?? '') ? run : newest), null);
  // Cross-host projects can start tasks and workflows on any bound host.
  const canStartTask = true;
  const defaultProjectHost = project.defaultHost || project.host || projectLocations[0]?.host || 'local';
  const [mainHost, setMainHost] = useState(() => readHostSelection(project.name, projectLocations, defaultProjectHost));
  const [hostOverride, setHostOverride] = useState(null);
  useEffect(() => {
    setMainHost(readHostSelection(project.name, projectLocations, defaultProjectHost));
    setHostOverride(null);
  }, [project.name, defaultProjectHost]);
  const visibleTask = groups.find(group => group.key === visibleGroup)?.task ?? null;
  const viewedHost = visibleGroup !== 'main' ? (visibleTask?.host || visibleRun?.host || null) : null;
  const validViewedHost = viewedHost && projectLocations.some(loc => loc.host === viewedHost) ? viewedHost : null;
  const activeHost = hostOverride?.group === visibleGroup && projectLocations.some(loc => loc.host === hostOverride.host)
    ? hostOverride.host
    : (validViewedHost ?? mainHost);
  const chooseHost = useCallback((nextHost) => {
    setMainHost(nextHost);
    setHostOverride({ group: visibleGroup, host: nextHost });
    try { localStorage.setItem(`codedeck-host-${project.name}`, nextHost); }
    catch (error) { console.warn(`Could not save host selection for ${project.name}: ${error.message}`); }
  }, [project.name, visibleGroup]);
  const activeLocation = projectLocations.find(loc => loc.host === activeHost) ?? projectLocations[0];
  const createdSessionHostsRef = useRef(new Map());
  const [syncConflict, setSyncConflict] = useState(null);
  const [syncProceeding, setSyncProceeding] = useState(false);
  const [pendingDismissGroupKey, setPendingDismissGroupKey] = useState(null);
  const dismissGroup = pendingDismissGroupKey
    ? visibleGroups.find(group => group.key === pendingDismissGroupKey && group.task && group.run) ?? null
    : null;
  const lastActiveByGroupRef = useRef(new Map());
  // Opening a terminal reads where the owner is now, without re-creating the callbacks on every poll.
  const groupsRef = useRef(groups);
  groupsRef.current = groups;
  const visibleGroupRef = useRef(visibleGroup);
  visibleGroupRef.current = visibleGroup;
  const tabGroupKeyRef = useRef(tabGroupKey);
  tabGroupKeyRef.current = tabGroupKey;
  // Parked panes drop their pulse and blink everywhere in this view, through the
  // same visual path the eye-icon mute drives — without joining the mute set.
  const quietStatusSessionIds = getQuietStatusSessionIds(
    mutedStatusSessionIds,
    getParkedPaneSessionIds(tabs, waitingSessionIds),
  );
  const sessionLookup = new Map(sessionStatus.map(session => [session.sessionId, session]));
  // Where a terminal is on disk when it is not in the project's own checkout: recorded by the backend, or known here since it was opened.
  const sessionPathOf = sessionId => sessionLookup.get(sessionId)?.worktreePath
    ?? createdWorktreePathsRef.current.get(`${project.name}:${sessionId}`)
    ?? null;
  const sessionPathOfRef = useRef(sessionPathOf);
  sessionPathOfRef.current = sessionPathOf;
  // Where new terminals open in the group on screen: the repository of the active terminal, unless the owner picked another.
  const rawVisibleGroupEntry = groups.find(group => group.key === visibleGroup) ?? null;
  const visibleGroupEntry = rawVisibleGroupEntry?.isMain && activeLocation && Array.isArray(activeLocation.repositories) && projectLocations.length > 1
    ? {
        ...rawVisibleGroupEntry,
        path: activeLocation.path,
        repositories: [
          { name: activeLocation.path.replace(/\/+$/, '').split('/').pop(), path: activeLocation.path, own: true },
          ...activeLocation.repositories.map(entry => ({ name: entry.name, path: entry.path, own: false })),
        ],
      }
    : rawVisibleGroupEntry;
  const places = visibleGroupEntry ? groupPlaces(visibleGroupEntry) : [];
  const activePaneOfGroup = activeTab && tabGroupKey(activeTab) === visibleGroup
    ? (activeTab.panes.find(pane => pane.id === activePaneId) ?? activeTab.panes[0]) : null;
  const activePanePath = activePaneOfGroup ? sessionPathOf(activePaneOfGroup.sessionId) : null;
  // The backend's live cwd can differ from where the terminal started: an agent may have changed
  // into a linked worktree. Hand that directory to Run workflow so it can continue that work.
  const activePaneCwd = activePaneOfGroup ? (sessionLookup.get(activePaneOfGroup.sessionId)?.cwd ?? activePanePath) : null;
  const activePaneRepoName = visibleGroupEntry?.isMain && activePanePath
    ? projectLocations.flatMap(loc => loc.repositories ?? []).find(r => r.path === activePanePath)?.name ?? null
    : null;
  const chosenPlace = (placeChoice?.group === visibleGroup ? places.find(place => place.id === placeChoice.id) : undefined)
    ?? (activePaneRepoName ? places.find(place => place.id === activePaneRepoName) : undefined)
    ?? (visibleGroupEntry ? placeForPath(visibleGroupEntry, activePanePath) : null);
  // Only a group with more than one place needs to say which: with one, a terminal opens as it always did.
  const placeForNewTerminalRef = useRef(null);
  placeForNewTerminalRef.current = places.length > 1 ? chosenPlace : null;
  // A pick holds while the owner stays on the tab it was made on.
  useEffect(() => { setPlaceChoice(null); }, [activeTabId, visibleGroup]);
  useEffect(() => {
    for (const session of sessionStatus) {
      if (session.cwd) {
        createdWorktreePathsRef.current.delete(`${project.name}:${session.sessionId}`);
      }
    }
  }, [project.name, sessionStatus]);
  const shouldRenderTerminals = shouldRenderProjectTerminals({
    projectName: project.name,
    prevProjectName: prevProjectRef.current,
  });
  const { showToast } = useToast();
  const driverControls = useDriverControls({
    drivers,
    projectName: project.name,
    titleOf: sessionId => sessionTitles[sessionId]?.title || sessionId,
    focusTerminal: sessionId => {
      const pane = activeTab?.panes.find(candidate => candidate.sessionId === sessionId);
      if (pane) terminalRefs.current.get(pane.id)?.focus?.();
    },
    showToast,
  });
  const isTerminalRuntimeBlocked = terminalRuntimeStatus?.terminalCreationAllowed === false;
  const terminalRuntimeBlockedMessage = terminalRuntimeStatus?.terminalRuntimeBlockedMessage || DEFAULT_RUNTIME_BLOCKED_MESSAGE;
  const splitRightKeys = IS_MAC ? ['⌘', '⇧', 'E'] : ['Ctrl', '⇧', 'E'];
  const newTerminalKeys = IS_MAC ? ['⌘', '⇧', 'T'] : ['Ctrl', '⇧', 'T'];
  const clearTerminalKeys = IS_MAC ? ['⌘', '⇧', 'K'] : ['Ctrl', '⇧', 'K'];
  const muteStatusKeys = IS_MAC ? ['⌘', '⇧', 'M'] : ['Ctrl', '⇧', 'M'];
  const closePaneKeys = IS_MAC ? ['⌘', '⇧', 'X'] : ['Ctrl', '⇧', 'X'];
  const maximizeKeys = IS_MAC ? ['⌘', '⇧', '↵'] : ['Ctrl', '⇧', '↵'];

  useEffect(() => {
    stateRef.current = state;
  }, [state]);

  const updateTerminalState = useCallback((updater, { persistImmediately = false } = {}) => {
    const nextState = typeof updater === 'function'
      ? updater(stateRef.current)
      : updater;

    stateRef.current = nextState;
    setState(nextState);

    if (persistImmediately) {
      clearTimeout(saveTimerRef.current);
      saveLayout(project.name, nextState);
    }

    return nextState;
  }, [project.name]);

  // Persist layout to localStorage on state changes (debounced).
  // Skips saves while a project-switch restore is in progress to avoid
  // writing the outgoing project's state under the incoming project's key.
  useEffect(() => {
    if (!shouldPersistLayout({
      projectName: project.name,
      prevProjectName: prevProjectRef.current,
      tabsLength: tabs.length,
      isRestoring: restoringRef.current,
      isPersistenceSuspended: layoutPersistenceSuspendedRef.current,
    })) return;
    clearTimeout(saveTimerRef.current);
    saveTimerRef.current = setTimeout(() => {
      saveLayout(project.name, state);
    }, 300);
    return () => clearTimeout(saveTimerRef.current);
  }, [state, project.name]);

  // Save/restore layout when project changes
  useEffect(() => {
    // Save the outgoing project's layout before switching
    // Only when the tabs on screen are that project's: until a project's restore finishes they are still the one before it.
    if (prevProjectRef.current && prevProjectRef.current !== project.name && stateProjectRef.current === prevProjectRef.current) {
      // Flush immediately — the debounced save may not have fired yet
      saveLayout(prevProjectRef.current, state);
    }
    stateProjectRef.current = null;
    prevProjectRef.current = project.name;
    restoringRef.current = true;
    setTerminalRuntimeStatus(null);

    const saved = loadLayout(project.name);
    let cancelled = false;
    (async () => {
      try {
        let nextTerminalRuntimeStatus = null;
        try {
          const healthRes = await fetch('/api/health');
          if (healthRes.ok) {
            nextTerminalRuntimeStatus = await healthRes.json();
          }
        } catch {
          nextTerminalRuntimeStatus = null;
        }

        const res = await fetch('/api/sessions');
        if (!res.ok) throw new Error('Failed to fetch sessions');
        const liveSessions = await res.json();
        if (worktreeGroups) {
          if (!Array.isArray(liveSessions)) throw new Error('Invalid sessions response');
          liveSessions.forEach(parseSessionWorktree);
        }

        if (cancelled) return;

        layoutPersistenceSuspendedRef.current = false;
        setTerminalRuntimeStatus(nextTerminalRuntimeStatus);
        onSessionStatusRefresh(liveSessions);

        const resolved = resolveInitialTerminalState({
          projectName: project.name,
          projectPath: project.path,
          savedLayout: saved,
          liveSessions,
        });

        if (resolved.shouldClearSavedLayout) {
          clearLayout(project.name);
        }

        tabCounter = resolved.tabCounter;
        sessionCounter = resolved.sessionCounter;
        awaitingSessionHydrationRef.current = resolved.state.tabs.length === 0;
        stateProjectRef.current = project.name;
        setState(resolved.state);
      } catch {
        if (cancelled) return;
        layoutPersistenceSuspendedRef.current = true;
        tabCounter = saved?.tabCounter ?? 0;
        sessionCounter = saved?.sessionCounter ?? 0;
        awaitingSessionHydrationRef.current = true;
        showToast({ type: 'error', message: 'Server unreachable' });
        setState({ tabs: [], activeTabId: null });
      } finally {
        if (!cancelled) restoringRef.current = false;
      }
    })();

    return () => { cancelled = true; restoringRef.current = false; };
  }, [project.name]);

  useEffect(() => {
    if (restoringRef.current) return;
    if (!awaitingSessionHydrationRef.current) return;
    if (tabs.length > 0) return;

    const resolved = resolveInitialTerminalState({
      projectName: project.name,
      projectPath: project.path,
      savedLayout: {
        tabs: [],
        activeTabId: null,
        tabCounter,
        sessionCounter,
      },
      liveSessions: sessionStatus,
    });

    if (resolved.state.tabs.length === 0) return;

    tabCounter = resolved.tabCounter;
    sessionCounter = resolved.sessionCounter;
    layoutPersistenceSuspendedRef.current = false;
    awaitingSessionHydrationRef.current = false;
    stateProjectRef.current = project.name;
    setState(resolved.state);
  }, [project.name, project.path, sessionStatus, tabs.length]);

  const setActiveTabId = useCallback((id) => {
    const selected = stateRef.current.tabs.find(tab => tab.id === id);
    if (selected) chooseWorktree(tabGroupKey(selected));
    setTimeout(() => terminalRefs.current.get(selected?.panes[0]?.id)?.claimControl?.(), 0);
    updateTerminalState(prev => {
      const tab = prev.tabs.find(t => t.id === id);
      setActivePaneId(tab?.panes[0]?.id ?? null);
      return { ...prev, activeTabId: id };
    });
  }, [onSelectWorktree, worktreeBySession, project.name]);

  useEffect(() => {
    if (activeTab) lastActiveByGroupRef.current.set(tabGroupKey(activeTab), activeTab.id);
  }, [activeTabId, project.name, worktreeBySession]);

  useEffect(() => {
    if (groups.length < 2 || (activeTab && tabGroupKey(activeTab) === visibleGroup)) return;
    const candidates = tabs.filter(tab => tabGroupKey(tab) === visibleGroup);
    const preferred = candidates.find(tab => tab.id === lastActiveByGroupRef.current.get(visibleGroup)) ?? candidates.at(-1);
    if (activeTabId !== (preferred?.id ?? null)) updateTerminalState(previous => ({ ...previous, activeTabId: preferred?.id ?? null }));
  }, [visibleGroup, tabs, activeTabId, project.name, worktreeBySession]);

  const worker = useWorkerTerminals({ sessionStatus, displayTabs, activeTab, selectTab: setActiveTabId });
  const showingWorker = worker.tab !== null;

  // The backend closed these terminals (their task was merged or closed, or their run was closed); their tabs go with them.
  const removeClosedSessions = sessionIds => {
    if (sessionIds.length === 0) return;
    markDeletedSessionIds(project.name, sessionIds);
    for (const sessionId of sessionIds) createdWorktreePathsRef.current.delete(`${project.name}:${sessionId}`);
    if (prevProjectRef.current !== project.name) {
      const saved = loadLayout(project.name);
      if (saved) saveLayout(project.name, removeSessionsFromLayout(saved, sessionIds));
      return;
    }
    updateTerminalState(previous => removeSessionsFromLayout(previous, sessionIds), { persistImmediately: true });
  };

  const selectGroup = key => {
    chooseWorktree(key);
    const candidates = tabs.filter(tab => tabGroupKey(tab) === key);
    const preferred = candidates.find(tab => tab.id === lastActiveByGroupRef.current.get(key)) ?? candidates.at(-1);
    updateTerminalState(previous => ({ ...previous, activeTabId: preferred?.id ?? null }));
  };

  // Auto-select first pane when active tab changes (project switch, initial load)
  useEffect(() => {
    if (activeTab && (!activePaneId || !activeTab.panes.some(p => p.id === activePaneId))) {
      setActivePaneId(activeTab.panes[0]?.id ?? null);
    }
  }, [activeTab?.id]);

  const setSessionsPending = useCallback((sessionIds, isPending) => {
    if (sessionIds.length === 0) return;

    const nextPending = new Set(pendingSessionIdsRef.current);
    sessionIds.forEach(sessionId => {
      if (isPending) nextPending.add(sessionId);
      else nextPending.delete(sessionId);
    });

    pendingSessionIdsRef.current = nextPending;
    setPendingSessionIds(Array.from(nextPending));
  }, []);

  const deleteTerminalSessions = useCallback(async (sessionIds, actionLabel) => {
    const targetSessionIds = [...new Set(sessionIds.filter(Boolean))].filter(
      sessionId => !pendingSessionIdsRef.current.has(sessionId)
    );

    if (targetSessionIds.length === 0) return new Set();

    setSessionsPending(targetSessionIds, true);

    try {
      const results = await Promise.all(targetSessionIds.map(async (sessionId) => {
        try {
          const res = await fetch(`/api/terminal/${encodeURIComponent(sessionId)}`, { method: 'DELETE' });
          if (!res.ok) {
            const err = await res.json().catch(() => ({}));
            throw new Error((typeof err.detail === 'string' && err.detail) || (typeof err.error === 'string' && err.error) || 'Request failed');
          }
          return { sessionId, ok: true };
        } catch (error) {
          return {
            sessionId,
            ok: false,
            error: error.message || 'Server unreachable',
          };
        }
      }));

      const failed = results.filter(result => !result.ok);
      if (failed.length > 0) {
        const message = failed.length === 1
          ? `Failed to ${actionLabel} ${failed[0].sessionId}: ${failed[0].error}`
          : `Failed to ${actionLabel} ${failed.length} terminals`;
        showToast({ type: 'error', message });
      }

      return new Set(
        results
          .filter(result => result.ok)
          .map(result => result.sessionId)
      );
    } finally {
      setSessionsPending(targetSessionIds, false);
    }
  }, [setSessionsPending, showToast]);

  // A terminal opens where the owner is: in Main, or inside the selected task.
  const requestTerminalSessionId = useCallback(async (successMessage, groupKey = 'main', place = null) => {
    if (isTerminalRuntimeBlocked) {
      showToast({ type: 'error', message: terminalRuntimeBlockedMessage });
      return null;
    }

    if (groupKey !== 'main') {
      const task = groupsRef.current.find(group => group.key === groupKey)?.task ?? null;
      if (!task) {
        showToast({ type: 'error', message: 'This folder is not a task yet. Restart CodeDeck to turn it into one, then open the terminal again.' });
        return null;
      }
      try {
        // In a task with several repositories the terminal opens in the one named; otherwise where the task started.
        const opened = place ? await openTaskTerminal(task.id, place.id) : await openTaskTerminal(task.id);
        createdWorktreePathsRef.current.set(`${project.name}:${opened.sessionId}`, place ? place.path : groupKey);
        if (task.host) createdSessionHostsRef.current.set(`${project.name}:${opened.sessionId}`, task.host);
        const number = getSessionNumber(project.name, opened.sessionId);
        if (number !== null) sessionCounter = Math.max(sessionCounter, number);
        unmarkDeletedSessionIds(project.name, [opened.sessionId]);
        showToast({ type: 'success', message: successMessage || `Opened ${opened.sessionId}` });
        return opened.sessionId;
      } catch (error) {
        showToast({ type: 'error', message: error instanceof Error ? error.message : 'Something went wrong. Please try again.' });
        return null;
      }
    }

    // Main reaches every repository of the project: one that is not the project's own is opened by the backend, in that repository's checkout.
    const targetHost = activeHost || defaultProjectHost;
    const explicitHost = (projectLocations.length > 1 || (targetHost && targetHost !== 'local')) ? targetHost : undefined;
    if (place && !place.own) {
      try {
        const opened = explicitHost
          ? await openProjectTerminal(project.name, place.id, { host: explicitHost })
          : await openProjectTerminal(project.name, place.id);
        createdWorktreePathsRef.current.set(`${project.name}:${opened.sessionId}`, opened.path);
        createdSessionHostsRef.current.set(`${project.name}:${opened.sessionId}`, opened.host || targetHost);
        const number = getSessionNumber(project.name, opened.sessionId);
        if (number !== null) sessionCounter = Math.max(sessionCounter, number);
        unmarkDeletedSessionIds(project.name, [opened.sessionId]);
        showToast({ type: 'success', message: successMessage || `Opened ${opened.sessionId}` });
        return opened.sessionId;
      } catch (error) {
        showToast({ type: 'error', message: error instanceof Error ? error.message : 'Something went wrong. Please try again.' });
        return null;
      }
    }

    try {
      const runAllocate = async (skipSync = false) => {
        const res = await fetch('/api/terminal', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            projectName: project.name,
            ...(explicitHost ? { host: explicitHost } : {}),
            ...(skipSync ? { skipSync: true } : {}),
          }),
        });
        const body = await res.json().catch(() => ({}));
        return { ok: res.ok, status: res.status, body };
      };

      const first = await runAllocate(false);
      if (!first.ok) {
        if (first.status === 409 && first.body?.code === 'sync_blocked') {
          return await new Promise((resolve) => {
            setSyncConflict({
              conflict: first.body,
              actionLabel: 'open a terminal',
              onCancel: () => {
                setSyncConflict(null);
                resolve(null);
              },
              onProceed: async () => {
                setSyncProceeding(true);
                try {
                  const retry = await runAllocate(true);
                  setSyncConflict(null);
                  if (!retry.ok) {
                    showToast({ type: 'error', message: retry.body?.error || 'Failed to create terminal' });
                    resolve(null);
                    return;
                  }
                  const retryData = retry.body;
                  createdSessionHostsRef.current.set(`${project.name}:${retryData.sessionId}`, retryData.host || targetHost);
                  const num = getSessionNumber(project.name, retryData.sessionId);
                  if (num !== null) sessionCounter = Math.max(sessionCounter, num);
                  showToast({ type: 'success', message: successMessage || `Opened ${retryData.sessionId}` });
                  resolve(retryData.sessionId);
                } catch {
                  setSyncConflict(null);
                  showToast({ type: 'error', message: 'Server unreachable' });
                  resolve(null);
                } finally {
                  setSyncProceeding(false);
                }
              },
            });
          });
        }
        showToast({ type: 'error', message: first.body?.error || 'Failed to create terminal' });
        return null;
      }

      const data = first.body;
      createdSessionHostsRef.current.set(`${project.name}:${data.sessionId}`, data.host || targetHost);
      const sessionNumber = getSessionNumber(project.name, data.sessionId);
      if (sessionNumber !== null) {
        sessionCounter = Math.max(sessionCounter, sessionNumber);
      }
      const syncNote = data.sync?.updated
        ? ` (synced ${data.sync.commitsPulled} commit${data.sync.commitsPulled === 1 ? '' : 's'} on ${data.host || targetHost})`
        : '';
      showToast({ type: 'success', message: `${successMessage || `Opened ${data.sessionId}`}${syncNote}` });
      return data.sessionId;
    } catch {
      showToast({ type: 'error', message: 'Server unreachable' });
      return null;
    }
  }, [project.name, activeHost, defaultProjectHost, showToast, isTerminalRuntimeBlocked, terminalRuntimeBlockedMessage]);

  // Split right — add pane to active tab, redistribute widths equally
  const splitRight = useCallback(async () => {
    if (!activeTabId) return;
    const activeTabNow = stateRef.current.tabs.find(tab => tab.id === activeTabId);
    // A split stays in the repository of the terminal it splits.
    const splitGroupKey = tabGroupKeyRef.current(activeTabNow);
    const splitGroup = groupsRef.current.find(group => group.key === splitGroupKey);
    const splitPlace = splitGroup && groupPlaces(splitGroup).length > 1
      ? placeForPath(splitGroup, sessionPathOfRef.current((activeTabNow.panes.find(pane => pane.id === activePaneIdRef.current) ?? activeTabNow.panes[0])?.sessionId))
      : null;
    const sessionId = await requestTerminalSessionId('Opened terminal split', splitGroupKey, splitPlace);
    if (!sessionId) return;
    const pane = createPane(sessionId);
    intentionalOpenIds.current.add(sessionId);
    setActivePaneId(pane.id);
    updateTerminalState(prev => ({
      ...prev,
      tabs: prev.tabs.map(tab => {
        if (tab.id !== prev.activeTabId) return tab;
        const newPanes = [...tab.panes, pane];
        const fraction = 1 / newPanes.length;
        return { ...tab, label: getTerminalTabLabel(newPanes, tab.label), panes: newPanes.map(p => ({ ...p, widthFraction: fraction })) };
      }),
    }), { persistImmediately: true });
  }, [activeTabId, requestTerminalSessionId, updateTerminalState]);

  // New tab with one pane
  const addTab = useCallback(async () => {
    const sessionId = await requestTerminalSessionId('Opened terminal', visibleGroupRef.current, placeForNewTerminalRef.current);
    if (!sessionId) return;
    const tab = createTab(sessionId);
    intentionalOpenIds.current.add(sessionId);
    setActivePaneId(tab.panes[0].id);
    updateTerminalState(prev => ({
      tabs: [...prev.tabs, tab],
      activeTabId: tab.id,
    }), { persistImmediately: true });
  }, [requestTerminalSessionId, updateTerminalState, onSelectWorktree]);

  // New task: its own place to work is created, and a first terminal opens inside it.
  const createTaskTab = useCallback(async ({ project: projectName, host, title, repositories, adoptedTask, skipSync }) => {
    try {
      // In a project with several repositories the owner says which ones the task includes.
      const targetHost = host || activeHost || defaultProjectHost;
      const task = adoptedTask ?? await createTask({
        project: projectName,
        host: targetHost,
        title,
        ...(repositories === undefined ? {} : { repositories }),
        ...(skipSync ? { skipSync: true } : {}),
      });
      createdTasksRef.current.set(task.worktreePath, task);
      onTaskCreated?.(task);
      onTasksChanged();
      const opened = await openTaskTerminal(task.id);
      const sessionId = opened.sessionId;
      createdWorktreePathsRef.current.set(`${project.name}:${sessionId}`, task.worktreePath);
      createdSessionHostsRef.current.set(`${project.name}:${sessionId}`, task.host || targetHost);
      chooseWorktree(task.worktreePath);
      const number = getSessionNumber(project.name, sessionId);
      if (number !== null) sessionCounter = Math.max(sessionCounter, number);
      unmarkDeletedSessionIds(project.name, [sessionId]);
      const tab = createTab(sessionId);
      intentionalOpenIds.current.add(sessionId);
      setActivePaneId(tab.panes[0].id);
      updateTerminalState(previous => ({ tabs: [...previous.tabs, tab], activeTabId: tab.id }), { persistImmediately: true });
      showToast({ type: 'success', message: `Started task ${task.title}` });
      return task;
    } catch (error) {
      if (error?.status === 409 && error?.code === 'sync_blocked' && !skipSync) {
        return await new Promise((resolve, reject) => {
          setSyncConflict({
            conflict: { host: error.host || host || activeHost, message: error.message, results: error.results },
            actionLabel: 'create this task',
            onCancel: () => {
              setSyncConflict(null);
              reject(error);
            },
            onProceed: async () => {
              setSyncProceeding(true);
              try {
                setSyncConflict(null);
                resolve(await createTaskTab({ project: projectName, host, title, repositories, adoptedTask, skipSync: true }));
              } catch (retryErr) {
                reject(retryErr);
              } finally {
                setSyncProceeding(false);
              }
            },
          });
        });
      }
      const message = error instanceof Error ? error.message : 'Something went wrong. Please try again.';
      showToast({ type: 'error', message });
      throw error;
    }
  }, [project.name, activeHost, defaultProjectHost, showToast, updateTerminalState, onSelectWorktree, onTasksChanged, onTaskCreated]);

  // Backend-confirmed sessions (session search resume + pipeline step tabs)
  // reuse the attach path without calling /api/terminal for a second session ID.
  useEffect(() => {
    if (!adoptSessions?.length) {
      attachedAdoptRef.current = null;
      return;
    }
    if (restoringRef.current || prevProjectRef.current !== project.name) return;
    const key = `${project.name}:${adoptSessions.map((item) => `${item.sessionId}:${item.activate ? 1 : 0}`).join('|')}`;
    if (attachedAdoptRef.current === key) return;
    attachedAdoptRef.current = key;

    const sessionIds = adoptSessions.map((item) => item.sessionId).filter(Boolean);
    unmarkDeletedSessionIds(project.name, sessionIds);

    let nextActivePaneId = null;
    updateTerminalState((previous) => {
      let tabs = previous.tabs;
      let activeTabId = previous.activeTabId;
      for (const item of adoptSessions) {
        const sessionId = item.sessionId;
        if (!sessionId || workerTerminalId(sessionId)) continue;
        const existing = tabs.find((tab) => tab.panes.some((pane) => pane.sessionId === sessionId));
        if (existing) {
          if (item.activate) {
            activeTabId = existing.id;
            const pane = existing.panes.find((entry) => entry.sessionId === sessionId) || existing.panes[0];
            nextActivePaneId = pane?.id ?? nextActivePaneId;
          }
          continue;
        }
        const number = getSessionNumber(project.name, sessionId);
        if (number !== null) sessionCounter = Math.max(sessionCounter, number);
        const tab = createTab(sessionId);
        intentionalOpenIds.current.add(sessionId);
        tabs = [...tabs, tab];
        if (item.activate) {
          activeTabId = tab.id;
          nextActivePaneId = tab.panes[0].id;
        }
      }
      return { tabs, activeTabId };
    }, { persistImmediately: true });

    if (nextActivePaneId) setActivePaneId(nextActivePaneId);
    const activated = [...adoptSessions].reverse().find(item => item.activate && item.sessionId);
    if (activated) chooseWorktree(worktreeBySession.get(activated.sessionId) ?? 'main');
    onSessionsAdopted(sessionIds);
  }, [project.name, adoptSessions, state, updateTerminalState, onSessionsAdopted, onSelectWorktree, worktreeBySession]);

  const activatePipelineSession = useCallback((sessionId) => {
    if (!sessionId) return;
    const existing = stateRef.current.tabs.find((tab) => tab.panes.some((pane) => pane.sessionId === sessionId));
    if (!existing) return;
    const pane = existing.panes.find((entry) => entry.sessionId === sessionId) || existing.panes[0];
    setActiveTabId(existing.id);
    if (pane) setActivePaneId(pane.id);
  }, [setActiveTabId]);

  // Close a single pane — redistribute, or close tab if last pane
  const closePane = useCallback(async (tabId, paneId, sessionId) => {
    markDeletedSessionIds(project.name, [sessionId]);
    const deletedSessionIds = await deleteTerminalSessions([sessionId], 'close');
    if (!deletedSessionIds.has(sessionId)) {
      unmarkDeletedSessionIds(project.name, [sessionId]);
      return;
    }
    // Closing the pane in focus ends focus mode rather than maximizing whichever pane comes next.
    if (paneId === activePaneId) setIsPaneMaximized(false);
    createdWorktreePathsRef.current.delete(`${project.name}:${sessionId}`);
    const closingTab = stateRef.current.tabs.find(candidate => candidate.id === tabId);
    if (closingTab?.panes.length === 1 && stateRef.current.activeTabId === tabId) {
      const nextId = selectTabAfterClose(stateRef.current.tabs, tabId, tabGroupKey);
      const nextTab = stateRef.current.tabs.find(candidate => candidate.id === nextId);
      if (nextTab) chooseWorktree(tabGroupKey(nextTab));
    }

    updateTerminalState(prev => {
      const tab = prev.tabs.find(t => t.id === tabId);
      if (!tab) return prev;

      const closedIndex = tab.panes.findIndex(p => p.id === paneId);
      const remainingPanes = tab.panes.filter(p => p.id !== paneId);

      if (remainingPanes.length > 0) {
        // Auto-select adjacent pane if the closed pane was active
        if (activePaneId === paneId) {
          const nextIndex = Math.min(closedIndex, remainingPanes.length - 1);
          setActivePaneId(remainingPanes[nextIndex].id);
        }
        const fraction = 1 / remainingPanes.length;
        return {
          ...prev,
          tabs: prev.tabs.map(t => t.id === tabId
            ? {
                ...t,
                label: getTerminalTabLabel(remainingPanes, t.label),
                panes: remainingPanes.map(p => ({ ...p, widthFraction: fraction })),
              }
            : t
          ),
        };
      }

      // Last pane in tab → close the tab
      const remainingTabs = prev.tabs.filter(t => t.id !== tabId);
      const newActiveTabId = prev.activeTabId === tabId
        ? selectTabAfterClose(prev.tabs, tabId, tabGroupKey)
        : prev.activeTabId;
      // Auto-select first pane of new active tab
      if (prev.activeTabId === tabId) {
        const newTab = remainingTabs.find(t => t.id === newActiveTabId);
        setActivePaneId(newTab?.panes[0]?.id ?? null);
      }
      return {
        tabs: remainingTabs,
        activeTabId: newActiveTabId,
      };
    }, { persistImmediately: true });
  }, [deleteTerminalSessions, activePaneId, project.name]);

  // Close entire tab — kill all PTY sessions
  const closeTab = useCallback(async (tabId) => {
    const tab = tabs.find(candidate => candidate.id === tabId);
    if (!tab) return;

    const requestedSessionIds = tab.panes.map(pane => pane.sessionId);
    markDeletedSessionIds(project.name, requestedSessionIds);

    const deletedSessionIds = await deleteTerminalSessions(
      requestedSessionIds,
      'close'
    );

    if (deletedSessionIds.size === 0) {
      unmarkDeletedSessionIds(project.name, requestedSessionIds);
      return;
    }
    for (const sessionId of deletedSessionIds) {
      createdWorktreePathsRef.current.delete(`${project.name}:${sessionId}`);
    }

    const failedSessionIds = requestedSessionIds.filter(sessionId => !deletedSessionIds.has(sessionId));
    if (failedSessionIds.length > 0) {
      unmarkDeletedSessionIds(project.name, failedSessionIds);
    }
    if (failedSessionIds.length === 0 && stateRef.current.activeTabId === tabId) {
      const nextId = selectTabAfterClose(stateRef.current.tabs, tabId, tabGroupKey);
      const nextTab = stateRef.current.tabs.find(candidate => candidate.id === nextId);
      if (nextTab) chooseWorktree(tabGroupKey(nextTab));
    }

    updateTerminalState(prev => {
      const currentTab = prev.tabs.find(candidate => candidate.id === tabId);
      if (!currentTab) return prev;

      const remainingPanes = currentTab.panes.filter(
        pane => !deletedSessionIds.has(pane.sessionId)
      );

      if (remainingPanes.length > 0) {
        const fraction = 1 / remainingPanes.length;
        return {
          ...prev,
          tabs: prev.tabs.map(candidate => candidate.id === tabId
            ? {
                ...candidate,
                label: getTerminalTabLabel(remainingPanes, candidate.label),
                panes: remainingPanes.map(pane => ({ ...pane, widthFraction: fraction })),
              }
            : candidate
          ),
        };
      }

      const remainingTabs = prev.tabs.filter(candidate => candidate.id !== tabId);
      return {
        tabs: remainingTabs,
        activeTabId: prev.activeTabId === tabId
          ? selectTabAfterClose(prev.tabs, tabId, tabGroupKey)
          : prev.activeTabId,
      };
    }, { persistImmediately: true });
  }, [deleteTerminalSessions, tabs, project.name]);

  const clearPane = useCallback((paneId) => {
    const terminal = terminalRefs.current.get(paneId);
    terminal?.clear?.();
  }, []);

  const redrawPane = useCallback((paneId) => {
    const terminal = terminalRefs.current.get(paneId);
    if (!terminal?.redraw) {
      showToast({ type: 'error', message: 'Terminal not ready to redraw yet' });
      return;
    }

    terminal.redraw();
    showToast({ type: 'success', message: 'Re-measuring terminal layout...' });
  }, [showToast]);

  const registerTerminalRef = useCallback((paneId, instance) => {
    if (instance) {
      terminalRefs.current.set(paneId, instance);
      intentionalOpenIds.current.delete(paneId.replace(/^pane-/, ''));
    } else {
      terminalRefs.current.delete(paneId);
    }
  }, []);

  // Divider drag — resize adjacent panes, enforce 200px minimum
  const handleDividerDrag = useCallback((tabId, leftIndex, deltaPixels) => {
    setState(prev => {
      const tab = prev.tabs.find(t => t.id === tabId);
      if (!tab) return prev;

      const widths = resizedWidths(tab.panes.map(pane => pane.widthFraction), leftIndex, deltaPixels, containerRef.current?.offsetWidth);
      const panes = tab.panes.map((pane, i) => ({ ...pane, widthFraction: widths[i] }));

      return {
        ...prev,
        tabs: prev.tabs.map(t => t.id === tabId ? { ...t, panes } : t),
      };
    });
  }, []);

  // Divider double-click — reset all panes in tab to equal width
  const handleDividerReset = useCallback((tabId) => {
    setState(prev => ({
      ...prev,
      tabs: prev.tabs.map(tab => {
        if (tab.id !== tabId) return tab;
        const fraction = 1 / tab.panes.length;
        return { ...tab, panes: tab.panes.map(p => ({ ...p, widthFraction: fraction })) };
      }),
    }));
  }, []);

  // Keyboard shortcuts — capture phase fires before xterm's key handler
  useEffect(() => {
    const handleKeyDown = (e) => {
      const isCmdOrCtrl = e.metaKey || e.ctrlKey;
      // The driver dialog covers the terminals: a shortcut must not act on one behind it.
      if (!isCmdOrCtrl || driverControls.isOpen || showingWorker || e.target?.closest?.('[data-driver-reply]')) return;

      const key = e.key.toLowerCase();

      // Cmd+Option+1-9 — select pane by number
      if (e.altKey && !e.shiftKey) {
        const digit = parseInt(key, 10) || parseInt(e.code?.replace('Digit', ''), 10);
        if (digit >= 1 && digit <= 9 && activeTab) {
          e.preventDefault();
          e.stopPropagation();
          const targetPane = activeTab.panes[digit - 1];
          if (targetPane) {
            setActivePaneId(targetPane.id);
            const terminal = terminalRefs.current.get(targetPane.id);
            terminal?.claimControl?.();
            terminal?.focus?.();
          }
        }
        return;
      }

      if (!e.shiftKey || e.altKey) return;

      // Cmd+Shift+Enter — maximize the active pane over the whole window, or restore it
      if (key === 'enter' && activePaneId) {
        e.preventDefault();
        e.stopPropagation();
        setIsPaneMaximized(prev => !prev);
        return;
      }

      if (key === 'e' && activeTabId) {
        e.preventDefault();
        e.stopPropagation();
        splitRight();
        return;
      }

      if (key === 't') {
        e.preventDefault();
        e.stopPropagation();
        addTab();
        return;
      }

      if (key === 's') {
        e.preventDefault();
        e.stopPropagation();
        onOpenSessionSearch(activeHost);
        return;
      }

      // Cmd+Shift+K — clear active pane
      if (key === 'k' && activePaneId) {
        e.preventDefault();
        e.stopPropagation();
        clearPane(activePaneId);
        return;
      }

      // Cmd+Shift+M — mute/show status colors for active pane
      if (key === 'm' && activePaneId && activeTab) {
        e.preventDefault();
        e.stopPropagation();
        const pane = activeTab.panes.find(p => p.id === activePaneId);
        if (pane && !pendingSessionIds.includes(pane.sessionId)) {
          onToggleMutedStatusSession(pane.sessionId);
        }
        return;
      }

      // Cmd+Shift+U — park the active tab as waiting (or wake it again)
      if (key === 'u' && activeTab) {
        e.preventDefault();
        e.stopPropagation();
        const waitingKey = getTabWaitingKey(activeTab);
        if (waitingKey) onToggleWaiting(waitingKey);
        return;
      }

      // Cmd+Shift+X — close active pane
      if (key === 'x' && activePaneId && activeTab) {
        e.preventDefault();
        e.stopPropagation();
        const pane = activeTab.panes.find(p => p.id === activePaneId);
        if (pane) {
          closePane(activeTab.id, pane.id, pane.sessionId);
        }
      }
    };

    window.addEventListener('keydown', handleKeyDown, true);
    return () => window.removeEventListener('keydown', handleKeyDown, true);
  }, [showingWorker, splitRight, addTab, activeTabId, activeTab, activePaneId, clearPane, closePane, pendingSessionIds, onToggleMutedStatusSession, onToggleWaiting, onOpenSessionSearch, driverControls.isOpen]);

  return (
    <div style={{ flex: 1, display: 'flex', flexDirection: 'column', minHeight: 0 }}>
      {/* Project row */}
      <div
        data-testid="terminal-project-row"
        style={{
          display: 'flex',
          alignItems: 'center',
          minHeight: 32,
          background: 'var(--bg-sidebar)',
          borderBottom: '1px solid var(--border)',
          padding: '0 12px',
          flexShrink: 0,
        }}
      >
        <span style={{
          fontFamily: 'var(--font-mono)',
          fontSize: '11px',
          color: 'var(--accent)',
          fontWeight: 600,
          letterSpacing: '0.3px',
          overflow: 'hidden',
          textOverflow: 'ellipsis',
          whiteSpace: 'nowrap',
          minWidth: 0,
        }}
        title={`Project: ${project.name}`}
        >
          {project.name}
        </span>
      </div>

      {/* Main and the project's tasks, and the way to start another task. */}
      {(groups.length > 1 || canStartTask) && <div className="worktree-switcher" aria-label="Main and tasks">
        {visibleGroups.map(group => {
          const count = tabs.filter(tab => tabGroupKey(tab) === group.key).length;
          const { title, tooltip } = describeWorktreeGroup(group);
          const runState = group.run ? describeRunStatus(group.run) : null;
          const waiting = runState?.needsOwner === true;
          return <span key={group.key} className="worktree-switcher-tab"><button type="button" onClick={() => selectGroup(group.key)} aria-label={`${title} (${count})`} title={tooltip} aria-pressed={visibleGroup === group.key} className="worktree-switcher-button"><span className="worktree-switcher-title">{title}</span><span className="worktree-switcher-count">{count}</span>{runState && <span className="worktree-switcher-state" data-tone={runState.tone}>{runState.tone === 'done' && <Check size={10} strokeWidth={2.75} aria-hidden="true" />}{runState.label.toLowerCase()}</span>}{waiting && <span className="worktree-switcher-waiting" aria-label="Waiting for owner" data-tone="waiting" aria-hidden="true">●</span>}</button>
            {group.task && onDismissTask && <button type="button" className="worktree-switcher-button"
              title="Dismiss tab" aria-label={`Dismiss tab: ${group.task.title}`} onClick={() => {
                if (group.run) setPendingDismissGroupKey(group.key);
                else onDismissTask(group.task);
              }}>
              <X size={12} aria-hidden="true" />
            </button>}
          </span>;
        })}
        {canStartTask && <button type="button" className="worktree-switcher-button worktree-switcher-new" onClick={() => setShowWorktreeDialog(true)} disabled={isTerminalRuntimeBlocked && activeHost === 'local'} title={isTerminalRuntimeBlocked && activeHost === 'local' ? terminalRuntimeBlockedMessage : 'Start a task: work on something in its own copy of the project'}><Plus size={11} /><span className="worktree-switcher-title">New task</span></button>}
        {/* A run works in a task or in Main, so it is started here, beside them, and not among a tab's own actions. */}
        {canStartTask && <button type="button" className="worktree-switcher-button worktree-switcher-new" onClick={() => onOpenRunWorkflow?.(activeHost, activePaneCwd ?? (visibleGroup === 'main' ? null : visibleGroupEntry?.path ?? null))} title="Run a workflow in a new task, an open task or Main"><Play size={11} /><span className="worktree-switcher-title">Run workflow</span></button>}
        {projectLocations.length > 1 && (
          <label
            className="worktree-switcher-button"
            style={{ display: 'inline-flex', alignItems: 'center', gap: 5, marginLeft: 'auto' }}
            title={`Active host for new terminals, tasks, and workflows (${activeLocation?.path || ''})`}
          >
            <Server size={11} />
            <select
              aria-label="Target host"
              value={activeHost}
              onChange={(e) => chooseHost(e.target.value)}
              style={{
                background: 'transparent',
                border: 'none',
                color: 'inherit',
                fontFamily: 'var(--font-mono)',
                fontSize: 11,
                cursor: 'pointer',
                outline: 'none',
              }}
            >
              {projectLocations.map(loc => (
                <option key={loc.host} value={loc.host} style={{ background: 'var(--bg-surface)', color: 'var(--text-primary)' }}>
                  {loc.host === 'local' ? 'local (This Mac)' : loc.host}
                </option>
              ))}
            </select>
          </label>
        )}
      </div>}
      {visibleTask && <TaskLandingBar key={visibleTask.id} task={visibleTask} onChanged={onTasksChanged}
        canAddRepository onFinished={result => {
          onTaskFinished?.(visibleTask);
          removeClosedSessions(result.terminalsClosed);
          if (prevProjectRef.current === project.name && visibleGroupRef.current === visibleTask.worktreePath) selectGroup('main');
        }}
        // One repository of the task was merged or closed: its terminals are gone, the task stays on screen.
        onRepositoryFinished={result => removeClosedSessions(result.terminalsClosed)} />}
      <TaskFrame run={visibleRun} group={groups.find(group => group.key === visibleGroup)}
        openSessionIds={new Set(tabs.flatMap(tab => tab.panes.map(pane => pane.sessionId)))}
        onActivateStep={activatePipelineSession} onOpenTerminal={addTab}
        onStop={onStopPipelineRun} onFinish={onFinishPipelineRun} onResume={onResumePipelineRun} onContinue={onContinuePipelineRun}
        // Close run: the backend closes the terminals the run used. A run that could not be closed answers null, and its tabs stay.
        onCleanup={async runId => { const closed = await onCleanupPipelineRun(runId); if (closed) removeClosedSessions(closed.terminalsClosed); }}
        onAnswer={onAnswerPipelineRun} onLoadNotes={onLoadPipelineRunNotes} onLoadDecisions={onLoadPipelineRunDecisions}
        onLoadReviews={onLoadPipelineRunReviews} onLoadAnswers={onLoadPipelineRunAnswers} onApprove={onApprovePipelineRun} onSendBack={onSendBackPipelineRun} onChangeAgent={onChangePipelineRunAgent}>
      <TerminalTabBar tabs={displayTabs} renderTab={tab => {
            const tabLabel = getTerminalTabLabel(tab.panes, tab.label, sessionTitles);
            // Where there is more than one repository to tell apart, a tab says which it is in.
            const tabGroup = groups.find(group => group.key === tabGroupKey(tab));
            const firstPanePath = sessionPathOf(tab.panes[0]?.sessionId);
            const tabRepository = tabGroup
              ? (repositoryLabelForPath(tabGroup, firstPanePath)
                ?? (tabGroup.isMain && firstPanePath
                  ? projectLocations.flatMap(loc => loc.repositories ?? []).find(r => r.path === firstPanePath)?.name ?? null
                  : null))
              : null;
            const tabDrivers = tab.panes.map(pane => drivers.activeBySession.get(pane.sessionId)).filter(driver => driver !== undefined);
            const isActive = tab.id === activeTabId;
            const paneCount = isActive && showingWorker ? worker.tab.panes.length : tab.panes.length;
            const waitingKey = getTabWaitingKey(tab);
            const isWaiting = isTabWaiting(tab, waitingSessionIds);
            const tabStatus = getDisplayTabTerminalStatus(tab, sessionLookup, finishedSessionIds);
            const tabVisualStatus = getVisualTabTerminalStatus(tab, sessionLookup, finishedSessionIds, quietStatusSessionIds);
            const statusStyle = TAB_STATUS_STYLES[tabVisualStatus] || TAB_STATUS_STYLES.none;
            const tabHasPendingClose = tab.panes.some(pane => pendingSessionIds.includes(pane.sessionId));
            // A waiting tab opts out of the status animations entirely — the point
            // is to stop it competing for attention until the work lands.
            const className = isWaiting
              ? 'terminal-tab'
              : tabVisualStatus === 'busy' ? 'terminal-tab terminal-tab-busy'
              : tabVisualStatus === 'finished' ? 'terminal-tab terminal-tab-finished'
              : 'terminal-tab';
            return (
              <button
                key={tab.id}
                data-testid="terminal-tab"
                data-session-id={waitingKey ?? ''}
                data-waiting={String(isWaiting)}
                data-active={String(isActive)}
                onClick={() => setActiveTabId(tab.id)}
                className={className}
                style={{
                  padding: isWaiting ? '4px 8px' : '4px 10px',
                  fontSize: '12px',
                  fontFamily: 'var(--font-mono)',
                  borderRadius: 4,
                  background: isActive ? 'var(--bg-active)' : 'transparent',
                  color: isWaiting ? 'var(--text-muted)' : isActive ? 'var(--text-primary)' : statusStyle.textColor,
                  opacity: isWaiting && !isActive ? 0.62 : 1,
                  display: 'flex',
                  alignItems: 'center',
                  gap: isWaiting ? 4 : 6,
                  border: `1px solid ${isActive && !isWaiting ? statusStyle.borderColor : 'transparent'}`,
                  boxShadow: isActive && !isWaiting && tabVisualStatus === 'busy' ? 'inset 0 1px 0 var(--glass-highlight)' : 'none',
                  transition: 'border-color 0.15s ease, background 0.15s ease, color 0.15s ease, opacity 0.15s ease',
                }}
                title={`${tabRepository ? `${tabRepository} · ` : ''}${isWaiting
                  ? `${tabLabel} · ${waitingKey} · ${tabStatus} · waiting — clears when the work finishes`
                  : `${tabLabel} · ${waitingKey} · ${tabStatus}`}`}
              >
                <span
                  data-testid="terminal-tab-status-dot"
                  className={isWaiting ? undefined : tabVisualStatus === 'busy' ? 'terminal-dot-busy' : tabVisualStatus === 'finished' ? 'terminal-dot-finished' : undefined}
                  style={{
                    width: 7,
                    height: 7,
                    borderRadius: '50%',
                    background: isWaiting ? 'var(--text-muted)' : statusStyle.dotColor,
                    boxShadow: isWaiting ? 'none' : statusStyle.dotShadow,
                    flexShrink: 0,
                  }}
                />
                {tabRepository && (
                  <span
                    data-testid="terminal-tab-repository"
                    style={{ fontSize: '10px', padding: '0 4px', borderRadius: 3, background: 'var(--bg-hover)', color: 'var(--text-secondary)', flexShrink: 0 }}
                  >{tabRepository}</span>
                )}
                {tabDrivers.length > 0 && <DriverTabIcon drivers={tabDrivers} />}
                <span
                  data-testid="terminal-tab-label"
                  style={{
                    overflow: 'hidden',
                    textOverflow: 'ellipsis',
                    whiteSpace: 'nowrap',
                    maxWidth: isWaiting ? WAITING_TAB_LABEL_MAX_WIDTH : TAB_LABEL_MAX_WIDTH,
                  }}
                >{tabLabel}</span>
                {paneCount > 1 && (
                  <span style={{ fontSize: '10px', opacity: 0.5 }}>
                    ({paneCount})
                  </span>
                )}
                <span
                  role="button"
                  tabIndex={-1}
                  aria-label={isWaiting ? `Clear waiting for ${waitingKey}` : `Mark ${waitingKey} waiting`}
                  title={isWaiting
                    ? `Wake ${tabLabel} — stop waiting`
                    : `Mark ${tabLabel} waiting — dim this tab until its work finishes`}
                  onClick={(e) => {
                    e.stopPropagation();
                    if (waitingKey) onToggleWaiting(waitingKey);
                  }}
                  style={{
                    opacity: isWaiting ? 0.9 : 0.45,
                    display: 'flex',
                    alignItems: 'center',
                    flexShrink: 0,
                    cursor: 'pointer',
                    transition: 'opacity 0.15s ease',
                  }}
                  onMouseEnter={e => { e.currentTarget.style.opacity = '1'; }}
                  onMouseLeave={e => { e.currentTarget.style.opacity = isWaiting ? '0.9' : '0.45'; }}
                >
                  <Hourglass size={10} />
                </span>
                {tabs.length > 1 && !isWaiting && (
                  <span
                    onClick={(e) => {
                      e.stopPropagation();
                      if (!tabHasPendingClose) closeTab(tab.id);
                    }}
                    title={tabHasPendingClose ? `Closing ${tabLabel}` : `Close ${tabLabel}`}
                    style={{
                      opacity: tabHasPendingClose ? 0.2 : 0.5,
                      display: 'flex',
                      cursor: tabHasPendingClose ? 'wait' : 'pointer',
                    }}
                  >
                    <X size={10} />
                  </span>
                )}
              </button>
            );
          }} >
        {/* Actions */}
        {worker.available && (
          <button
            type="button" onClick={worker.toggle}
            className="worktree-switcher-button"
            aria-label={showingWorker ? 'Show coordinator' : 'Show developers'}
          >
            <Columns size={13} /> {showingWorker ? 'Coordinator' : 'Developers'}
          </button>
        )}
        <ShortcutHint label="Session search" keys={IS_MAC ? ['⌘', '⇧', 'S'] : ['Ctrl', '⇧', 'S']}>
          <button onClick={() => onOpenSessionSearch(activeHost)} aria-label="Session search" title={formatShortcutTitle('Session search', IS_MAC ? ['⌘', '⇧', 'S'] : ['Ctrl', '⇧', 'S'])} style={{ padding: 4, borderRadius: 4, color: 'var(--text-muted)', cursor: 'pointer' }}>
            <Search size={14} />
          </button>
        </ShortcutHint>
        <ShortcutHint
          label="Split right"
          keys={splitRightKeys}
        >
          <button
            onClick={splitRight}
            aria-label="Split right"
            title={showingWorker ? 'Show coordinator to split the original terminal' : isTerminalRuntimeBlocked ? terminalRuntimeBlockedMessage : formatShortcutTitle('Split right', splitRightKeys)}
            disabled={showingWorker || !activeTab || isTerminalRuntimeBlocked}
            style={{
              padding: 4,
              borderRadius: 4,
              color: activeTab && !showingWorker && !isTerminalRuntimeBlocked ? 'var(--text-muted)' : 'rgba(138, 146, 166, 0.45)',
              opacity: activeTab && !showingWorker && !isTerminalRuntimeBlocked ? 1 : 0.5,
              cursor: activeTab && !showingWorker && !isTerminalRuntimeBlocked ? 'pointer' : 'not-allowed',
            }}
          >
            <Columns size={14} />
          </button>
        </ShortcutHint>
        {visibleGroup === 'main' && projectLocations.length > 1 && (
          <select
            aria-label="Open new terminals on host"
            title={`The host new terminals open on (${activeLocation?.path || ''})`}
            value={activeHost}
            onChange={event => chooseHost(event.target.value)}
            disabled={isTerminalRuntimeBlocked && activeHost === 'local'}
            style={{ fontSize: '11px', fontFamily: 'var(--font-mono)', padding: '2px 4px', borderRadius: 4, background: 'var(--bg-surface)', color: 'var(--text-secondary)', border: '1px solid var(--border)', maxWidth: 150 }}
          >
            {projectLocations.map(loc => (
              <option key={loc.host} value={loc.host}>
                {loc.host === 'local' ? 'local (This Mac)' : loc.host}
              </option>
            ))}
          </select>
        )}
        {places.length > 1 && (
          <select
            aria-label="Open new terminals in"
            title="The repository new terminals open in"
            value={chosenPlace?.id ?? ''}
            onChange={event => setPlaceChoice({ group: visibleGroup, id: event.target.value })}
            disabled={isTerminalRuntimeBlocked}
            style={{ fontSize: '11px', fontFamily: 'var(--font-mono)', padding: '2px 4px', borderRadius: 4, background: 'var(--bg-surface)', color: 'var(--text-secondary)', border: '1px solid var(--border)', maxWidth: 140 }}
          >
            {places.map(place => <option key={place.id} value={place.id}>{place.label}</option>)}
          </select>
        )}
        <ShortcutHint
          label="New terminal"
          keys={newTerminalKeys}
        >
          <button
            onClick={addTab}
            aria-label="New terminal"
            title={isTerminalRuntimeBlocked ? terminalRuntimeBlockedMessage : formatShortcutTitle('New terminal', newTerminalKeys)}
            disabled={isTerminalRuntimeBlocked}
            style={{
              padding: 4,
              borderRadius: 4,
              color: isTerminalRuntimeBlocked ? 'rgba(138, 146, 166, 0.45)' : 'var(--text-muted)',
              opacity: isTerminalRuntimeBlocked ? 0.5 : 1,
              cursor: isTerminalRuntimeBlocked ? 'not-allowed' : 'pointer',
            }}
          >
            <Plus size={14} />
          </button>
        </ShortcutHint>
      </TerminalTabBar>

      {isTerminalRuntimeBlocked && (
        <div
          className="terminal-empty-state"
          style={{
            flex: 1,
            minHeight: 0,
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            padding: 24,
          }}
        >
          <div className="terminal-empty-card">
            <div className="terminal-empty-icon">
              <TerminalSquare size={18} />
            </div>
            <div className="terminal-empty-label">tmux required</div>
            <div className="terminal-empty-copy">
              {terminalRuntimeBlockedMessage} Restart CodeDeck after installing tmux, then open or reattach your terminals.
            </div>
          </div>
        </div>
      )}

      {!isTerminalRuntimeBlocked && displayTabs.length === 0 && (
        <div
          className="terminal-empty-state"
          style={{
            flex: 1,
            minHeight: 0,
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            padding: 24,
          }}
        >
          <div className="terminal-empty-card">
            <div className="terminal-empty-icon">
              <TerminalSquare size={18} />
            </div>
            <div className="terminal-empty-label">No terminals open</div>
            <div className="terminal-empty-copy">
              {visibleGroup === 'main'
                ? 'No terminals are open in Main. Open one here, or use New task above to work on something in its own copy of the project.'
                : `No terminals are open in ${describeWorktreeGroup(groups.find(group => group.key === visibleGroup)).title}. Open one here.`}
            </div>
            <div className="terminal-empty-actions" style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap', justifyContent: 'center' }}>
              {visibleGroup === 'main' && projectLocations.length > 1 && (
                <select
                  aria-label="Host for new terminal"
                  title={`The host new terminals open on (${activeLocation?.path || ''})`}
                  value={activeHost}
                  onChange={event => chooseHost(event.target.value)}
                  style={{ fontSize: '12px', fontFamily: 'var(--font-mono)', padding: '6px 8px', borderRadius: 6, background: 'var(--bg-surface)', color: 'var(--text-primary)', border: '1px solid var(--border)' }}
                >
                  {projectLocations.map(loc => (
                    <option key={loc.host} value={loc.host}>
                      {loc.host === 'local' ? 'local (This Mac)' : loc.host}
                    </option>
                  ))}
                </select>
              )}
              {places.length > 1 && (
                <select
                  aria-label="Repository for new terminal"
                  title="The repository new terminals open in"
                  value={chosenPlace?.id ?? ''}
                  onChange={event => setPlaceChoice({ group: visibleGroup, id: event.target.value })}
                  style={{ fontSize: '12px', fontFamily: 'var(--font-mono)', padding: '6px 8px', borderRadius: 6, background: 'var(--bg-surface)', color: 'var(--text-primary)', border: '1px solid var(--border)' }}
                >
                  {places.map(place => <option key={place.id} value={place.id}>{place.label}</option>)}
                </select>
              )}
              <button
                onClick={addTab}
                className="terminal-empty-cta"
                title="Open terminal"
              >
                <Plus size={14} />
                <span>Open terminal</span>
              </button>
            </div>
          </div>
        </div>
      )}

      {namingError && <div role="status" className="session-naming-error" style={{ padding: '4px 12px', fontSize: 11 }}>Session titles unavailable: {namingError}</div>}
      {drivers.stale !== null && <div role="status" className="driver-stale">Driver status may be out of date: {drivers.stale}</div>}
      {/* Pane groups — render ALL tabs, hide inactive ones to preserve terminal state */}
      {!isTerminalRuntimeBlocked && shouldRenderTerminals && (showingWorker ? [...tabs, worker.tab] : tabs).map(tab => {
        const isWorker = tab === worker.tab;
        const isActive = showingWorker ? isWorker : tab.id === activeTabId;
        return (
          <div
            key={tab.id}
            ref={isActive ? containerRef : undefined}
            style={{
              flex: 1,
              display: isActive ? 'flex' : 'none',
              minHeight: 0,
            }}
          >
            {tab.panes.map((pane, index) => {
              const paneHost = sessionLookup.get(pane.sessionId)?.host
                ?? createdSessionHostsRef.current.get(`${project.name}:${pane.sessionId}`)
                ?? activeHost;
              const paneLocation = projectLocations.find(loc => loc.host === paneHost) ?? activeLocation;
              const paneCwd = getTerminalPaneCwd({
                sessionId: pane.sessionId,
                projectPath: paneLocation?.path ?? project.path,
                worktreePath: createdWorktreePathsRef.current.get(`${project.name}:${pane.sessionId}`),
                sessionLookup,
              });
              const paneSession = sessionLookup.get(pane.sessionId);
              const paneStatus = getPaneTerminalStatus(paneSession, finishedSessionIds);
              const paneVisualStatus = getPaneVisualStatus(paneSession, finishedSessionIds, quietStatusSessionIds);
              const paneStatusStyle = TAB_STATUS_STYLES[paneVisualStatus] || TAB_STATUS_STYLES.unknown;
              const paneStatusLabel = getTerminalPaneLabel(paneSession, PANE_STATUS_LABELS[paneStatus] || PANE_STATUS_LABELS.unknown);
              const isStatusMuted = mutedStatusSessionIds.has(pane.sessionId);
              const paneStatusTitle = `${getPaneStatusTitle(pane.sessionId, paneStatus, paneSession)}${isStatusMuted ? ' (status colors muted)' : ''}`;
              const isPending = pendingSessionIds.includes(pane.sessionId);
              const paneIsActive = activePaneId === pane.id;
              const paneIsMaximized = isWorker ? worker.maximized === pane.id : isPaneMaximized && isActive && paneIsActive;
              const paneBorderColor = isStatusMuted
                ? paneIsActive ? 'rgba(154, 165, 184, 0.28)' : 'rgba(154, 165, 184, 0.12)'
                : paneIsActive ? 'rgba(110, 231, 183, 0.45)' : 'rgba(110, 231, 183, 0.12)';
              const paneBackground = isStatusMuted
                ? 'var(--shell-bg)'
                : 'var(--shell-bg)';

              return (
                <React.Fragment key={pane.id}>
                {index > 0 && (
                  <PaneDivider
                    onDrag={delta => isWorker
                      ? worker.resize(widths => resizedWidths(widths, index - 1, delta, containerRef.current?.offsetWidth))
                      : handleDividerDrag(tab.id, index - 1, delta)}
                    onDoubleClick={isWorker ? worker.reset : () => handleDividerReset(tab.id)}
                  />
                )}
                <div
                  className="pane-wrapper"
                  data-status-muted={isStatusMuted ? 'true' : undefined}
                  onMouseDown={() => {
                    if (!isWorker && activePaneId !== pane.id) {
                      setActivePaneId(pane.id);
                    }
                  }}
                  style={{
                    flex: pane.widthFraction,
                    minWidth: 0,
                    minHeight: 0,
                    position: 'relative',
                    padding: '12px 12px 10px',
                    background: 'var(--shell-bg)',
                  }}
                >
                  <div
                    data-testid="terminal-pane-card"
                    data-session-id={pane.sessionId}
                    data-maximized={paneIsMaximized ? 'true' : 'false'}
                    style={{
                      height: '100%',
                      display: 'flex',
                      flexDirection: 'column',
                      minHeight: 0,
                      border: `1px solid ${paneBorderColor}`,
                      borderRadius: 16,
                      overflow: 'hidden',
                      background: paneBackground,
                      boxShadow: 'var(--shadow-soft)',
                      transition: 'border-color 0.15s ease',
                      // Maximized, the card covers the whole window (below dialogs and toasts) while the
                      // wrapper keeps its place, so the other panes of the tab are not resized.
                      ...(paneIsMaximized ? { position: 'fixed', inset: 0, zIndex: 900, height: 'auto', borderRadius: 0 } : null),
                    }}
                  >
                    <div
                      style={{
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'space-between',
                        gap: 12,
                        padding: '10px 14px',
                        borderBottom: '1px solid var(--glass-border)',
                        background: 'var(--glass-bg)',
                      }}
                    >
                      <div style={{ minWidth: 0, display: 'flex', flexDirection: 'column', gap: 3 }}>
                        <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                          <span
                            data-testid="terminal-pane-status-dot"
                            data-session-id={pane.sessionId}
                            className={paneVisualStatus === 'busy' ? 'terminal-dot-busy' : paneVisualStatus === 'finished' ? 'terminal-dot-finished' : undefined}
                            title={paneStatusTitle}
                            style={{
                              width: 8,
                              height: 8,
                              borderRadius: '50%',
                              background: paneStatusStyle.dotColor,
                              boxShadow: paneStatusStyle.dotShadow,
                              flexShrink: 0,
                            }}
                          />
                          <span
                            title={pane.sessionId}
                            style={{
                              fontFamily: 'var(--font-mono)',
                              fontSize: 12,
                              fontWeight: 600,
                              color: 'var(--text-primary)',
                              whiteSpace: 'nowrap',
                              overflow: 'hidden',
                              textOverflow: 'ellipsis',
                            }}
                          >
                            {isWorker ? `Developer ${pane.member}` : sessionTitles[pane.sessionId]?.title || pane.sessionId}
                          </span>
                          {!isWorker && <SessionTitleActions sessionId={pane.sessionId} metadata={sessionTitles[pane.sessionId]} onChanged={onTitlesChanged} />}
                        </div>
                        <span
                          style={{
                            fontFamily: 'var(--font-sans)',
                            fontSize: 11,
                            letterSpacing: '0.03em',
                            color: 'var(--text-muted)',
                          }}
                        >
                          {paneStatusLabel}
                        </span>
                        <span
                          title={paneCwd}
                          style={{
                            fontFamily: 'var(--font-mono)',
                            fontSize: 11,
                            color: 'rgba(228, 228, 232, 0.58)',
                            whiteSpace: 'nowrap',
                            overflow: 'hidden',
                            textOverflow: 'ellipsis',
                          }}
                        >
                          {`cwd: ${paneCwd}`}
                        </span>
                      </div>

                      <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexShrink: 0 }}>
                        <ShortcutHint label="Re-measure terminal layout" keys={[]}>
                          <button
                            onClick={() => redrawPane(pane.id)}
                            className="terminal-action-btn"
                            title="Re-measure terminal layout"
                            aria-label={`Re-measure terminal layout for ${pane.sessionId}`}
                            disabled={isPending}
                          >
                            <Paintbrush size={13} />
                          </button>
                        </ShortcutHint>
                        {!isWorker && <>
                        <ShortcutHint label="Inspect terminal" keys={[]}>
                          <button
                            onClick={() => setInspectingSessionId(pane.sessionId)}
                            className="terminal-action-btn"
                            title={`Inspect terminal ${pane.sessionId}`}
                            aria-label={`Inspect terminal ${pane.sessionId}`}
                            style={{ opacity: 0.4 }}
                            disabled={isPending}
                          >
                            <Bug size={13} />
                          </button>
                        </ShortcutHint>
                        <ShortcutHint label={isStatusMuted ? 'Show status colors' : 'Mute status colors'} keys={muteStatusKeys}>
                          <button
                            onClick={() => onToggleMutedStatusSession(pane.sessionId)}
                            className="terminal-action-btn"
                            title={formatShortcutTitle(`${isStatusMuted ? 'Show' : 'Mute'} status colors for ${pane.sessionId}`, muteStatusKeys)}
                            aria-label={`${isStatusMuted ? 'Show' : 'Mute'} status colors for ${pane.sessionId}`}
                            style={{
                              color: isStatusMuted ? 'var(--text-muted)' : undefined,
                              background: isStatusMuted ? 'rgba(154, 165, 184, 0.12)' : undefined,
                            }}
                            disabled={isPending}
                          >
                            {isStatusMuted ? <EyeOff size={13} /> : <Eye size={13} />}
                          </button>
                        </ShortcutHint>
                        <ShortcutHint
                          label="Clear terminal"
                          keys={clearTerminalKeys}
                        >
                          <button
                            onClick={() => clearPane(pane.id)}
                            className="terminal-action-btn"
                            title={formatShortcutTitle(`Clear terminal ${pane.sessionId}`, clearTerminalKeys)}
                            aria-label={`Clear terminal ${pane.sessionId}`}
                            disabled={isPending}
                          >
                            <Eraser size={13} />
                          </button>
                        </ShortcutHint>
                        {paneStatus === 'finished' && (
                          <ShortcutHint label="Reset status" keys={[]}>
                            <button
                              onClick={() => onResetFinishedSession(pane.sessionId)}
                              className="terminal-action-btn"
                              title={`Reset status for ${pane.sessionId}`}
                              aria-label={`Reset status for ${pane.sessionId}`}
                              disabled={isPending}
                              style={{ color: 'var(--warning)' }}
                            >
                              <RotateCcw size={13} />
                            </button>
                          </ShortcutHint>
                        )}
                        <ShortcutHint label="Driver" keys={[]}>
                          <DriverButton
                            sessionId={pane.sessionId}
                            driver={drivers.activeBySession.get(pane.sessionId) ?? null}
                            disabled={isPending || driverControls.looking !== null}
                            onOpen={() => { setActivePaneId(pane.id); driverControls.open(pane.sessionId, { remote: paneHost !== 'local' }); }}
                          />
                        </ShortcutHint>
                        </>}
                        <ShortcutHint label={paneIsMaximized ? 'Restore terminal' : 'Maximize terminal'} keys={maximizeKeys}>
                          <button
                            onClick={() => {
                              if (isWorker) return worker.setMaximized(paneIsMaximized ? null : pane.id);
                              setActivePaneId(pane.id);
                              setIsPaneMaximized(!paneIsMaximized);
                            }}
                            className="terminal-action-btn"
                            title={formatShortcutTitle(`${paneIsMaximized ? 'Restore' : 'Maximize'} terminal ${pane.sessionId}`, maximizeKeys)}
                            aria-label={`${paneIsMaximized ? 'Restore' : 'Maximize'} terminal ${pane.sessionId}`}
                            aria-pressed={paneIsMaximized}
                          >
                            {paneIsMaximized ? <Minimize2 size={13} /> : <Maximize2 size={13} />}
                          </button>
                        </ShortcutHint>
                        {/* No close button while maximized: restore sits where it was, so a misclick must not end the session. */}
                        {!isWorker && !paneIsMaximized && <ShortcutHint
                          label="Close pane"
                          keys={closePaneKeys}
                        >
                          <button
                            onClick={() => closePane(tab.id, pane.id, pane.sessionId)}
                            className="terminal-action-btn pane-close-btn"
                            title={formatShortcutTitle(`Close pane ${pane.sessionId}`, closePaneKeys)}
                            aria-label={`Close pane ${pane.sessionId}`}
                            disabled={isPending}
                          >
                            <X size={13} />
                          </button>
                        </ShortcutHint>}
                      </div>
                    </div>

                    <div style={{ flex: 1, minHeight: 0, position: 'relative' }}>
                      {(() => {
                        const paneHost = sessionLookup.get(pane.sessionId)?.host
                          ?? createdSessionHostsRef.current.get(`${project.name}:${pane.sessionId}`)
                          ?? activeHost;
                        const paneLocation = projectLocations.find(loc => loc.host === paneHost) ?? activeLocation;
                        return (
                          <Terminal
                            key={pane.sessionId}
                            ref={(instance) => registerTerminalRef(pane.id, instance)}
                            sessionId={pane.sessionId}
                            readOnly={isWorker}
                            claimOnOpen={!isWorker && intentionalOpenIds.current.has(pane.sessionId)}
                            cwd={isWorker ? paneCwd : sessionPathOf(pane.sessionId) ?? paneLocation?.path ?? project.path}
                            host={paneHost}
                            isVisible={isActive}
                            isActivePane={isActive && paneIsActive}
                            runtimeType={sessionLookup.get(pane.sessionId)?.runtimeType ?? 'pty'}
                          />
                        );
                      })()}
                    </div>
                  </div>
                </div>
                </React.Fragment>
              );
            })}
          </div>
        );
      })}

      </TaskFrame>

      {showWorktreeDialog && <NewTaskDialog projectName={project.name} host={activeHost} locations={projectLocations} withRepositories={Array.isArray(activeLocation?.repositories) && activeLocation.repositories.length > 0} onCreate={createTaskTab} onClose={() => setShowWorktreeDialog(false)} />}

      {dismissGroup && (
        <ConfirmDialog
          title="Dismiss tab"
          confirmLabel="Dismiss tab"
          onConfirm={() => {
            setPendingDismissGroupKey(null);
            onDismissTask(dismissGroup.task);
          }}
          onCancel={() => setPendingDismissGroupKey(null)}
        >
          {`Hide the "${dismissGroup.task.title}" tab? Its ${dismissGroup.run.workflowName} run (${describeRunStatus(dismissGroup.run).label.toLowerCase()}) stays open, and you can reopen the tab from the sidebar.`}
        </ConfirmDialog>
      )}

      {syncConflict && (
        <SyncConflictDialog
          conflict={syncConflict.conflict}
          actionLabel={syncConflict.actionLabel}
          busy={syncProceeding}
          onProceed={syncConflict.onProceed}
          onCancel={syncConflict.onCancel}
        />
      )}

      {driverControls.dialog}

      {inspectingSessionId && (
        <TerminalInspector
          sessionId={inspectingSessionId}
          onClose={() => setInspectingSessionId(null)}
          onAction={(action) => {
            // Find the pane with this sessionId and call the recovery method on its Terminal ref
            for (const tab of tabs) {
              const pane = tab.panes.find(p => p.sessionId === inspectingSessionId);
              if (pane) {
                const terminalRef = terminalRefs.current.get(pane.id);
                if (terminalRef && typeof terminalRef[action] === 'function') {
                  terminalRef[action]();
                }
                break;
              }
            }
          }}
        />
      )}
    </div>
  );
}
