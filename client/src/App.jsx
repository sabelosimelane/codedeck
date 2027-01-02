import { openEditor } from './utils/openEditor';
import { EvalBatchesContext, useEvalBatches } from './hooks/useEvalBatches';
import { usePipelineRunCounts } from './hooks/usePipelineRunCounts';
import { useAssistantActivity } from './hooks/useAssistantActivity';
import { useTasks } from './hooks/useTasks';
import { useTerminalDrivers } from './hooks/useTerminalDrivers';
import { useTaskTabs } from './hooks/useTaskTabs';
import React, { useState, useEffect, useCallback, useMemo, useRef } from 'react';
import Sidebar from './components/Sidebar';
import TerminalArea from './components/TerminalArea';
import FileTree from './components/FileTree';
import FileBrowserPanel from './components/FileBrowserPanel';
import ProjectSwitcher from './components/ProjectSwitcher';
import ShortcutsOverlay from './components/ShortcutsOverlay';
import AssistantPanel from './components/assistant/AssistantPanel';
import SessionSearch from './components/SessionSearch';
import RunWorkflowDialog from './components/pipelines/RunWorkflowDialog';
import Improvements from './components/pipelines/builder/Improvements';
import { listWorkflows } from './utils/pipelinesApi';
import WorkflowsScreen from './components/pipelines/builder/WorkflowsScreen';
import { onOpenWorkflowBuilder } from './utils/workflowBuilder';
import PaneDivider from './components/PaneDivider';
import PreviewPage from './components/PreviewPage';
import { ToastProvider, useToast } from './components/ToastContext';
import { useSessionAttention } from './hooks/useSessionAttention';
import { usePipelineRuns } from './hooks/usePipelineRuns';
import { openFilePreviewTab } from './utils/fileActions';
import { useSessionTitles } from './hooks/useSessionTitles';
import { useWaitingSessions } from './hooks/useWaitingSessions';
import { buildRunAdoptionSessions, planTerminalAdoption } from './utils/terminalAdoption';
import { buildWorktreeGroups, parseSessionWorktree, resolveSessionWorktrees, selectStoredWorktrees } from './utils/worktreeGroups';
import { doesSessionBelongToProject, isProjectSessionId } from './utils/terminalProjectMatch';
import {
  DEFAULT_APP_TITLE,
  SYSTEM_RESOURCES_URL,
  createResourceAlertFavicon,
  formatSystemResourceTitle,
  hasSystemResourceAlert,
} from './utils/systemResourceTitle';

const DEFAULT_FAVICON_HREF = '/favicon.svg';
const SYSTEM_RESOURCES_POLL_INTERVAL_MS = 30000;
const ASSISTANT_OPEN_PROJECTS_KEY = 'codedeck-assistant-open-projects';

function updateResourceFavicon(isAlerting) {
  const icon = document.querySelector("link[rel~='icon']") || document.createElement('link');
  icon.rel = 'icon';
  icon.href = isAlerting ? createResourceAlertFavicon() : DEFAULT_FAVICON_HREF;

  if (!icon.parentNode) {
    document.head.appendChild(icon);
  }
}

export default function App() {
  return (
    <ToastProvider>
      <DesktopEvalMonitor><AppContent /></DesktopEvalMonitor>
    </ToastProvider>
  );
}

function DesktopEvalMonitor({ children }) {
  const batches = useEvalBatches();
  return <EvalBatchesContext.Provider value={batches}>{children}</EvalBatchesContext.Provider>;
}

function AppContent() {
  const previewPath = new URLSearchParams(window.location.search).get('preview');
  const [projects, setProjects] = useState([]);
  const [resourceTitle, setResourceTitle] = useState(null);
  const [activeProject, setActiveProject] = useState(null);
  const [isSidebarCompact, setIsSidebarCompact] = useState(() => {
    return localStorage.getItem('codedeck-sidebar-compact') === 'true';
  });
  const [showFileTree, setShowFileTree] = useState(false);
  const [sessionStatus, setSessionStatus] = useState([]);
  const [worktreeSelection, setWorktreeSelection] = useState({});
  const { titles: sessionTitles, refresh: refreshSessionTitles, error: namingError } = useSessionTitles();
  const [fileBrowserProject, setFileBrowserProject] = useState(null);
  const [showProjectSwitcher, setShowProjectSwitcher] = useState(false);
  const [showShortcutsOverlay, setShowShortcutsOverlay] = useState(false);
  // The assistant panel is open per project: opening it for one project never opens it for another.
  const [assistantOpenProjects, setAssistantOpenProjects] = useState(() => {
    try {
      localStorage.removeItem('codedeck-assistant-open');
      const stored = localStorage.getItem(ASSISTANT_OPEN_PROJECTS_KEY);
      if (stored === null) return new Set();
      const names = JSON.parse(stored);
      if (!Array.isArray(names) || !names.every(name => typeof name === 'string' && name.length > 0)) {
        console.warn(`Ignoring ${ASSISTANT_OPEN_PROJECTS_KEY}: expected an array of project names`);
        return new Set();
      }
      return new Set(names);
    } catch (error) {
      console.warn(`Could not read ${ASSISTANT_OPEN_PROJECTS_KEY}`, error);
      return new Set();
    }
  });
  useEffect(() => {
    try { localStorage.setItem(ASSISTANT_OPEN_PROJECTS_KEY, JSON.stringify([...assistantOpenProjects])); }
    catch (error) { console.warn(`Could not save ${ASSISTANT_OPEN_PROJECTS_KEY}`, error); }
  }, [assistantOpenProjects]);
  const setAssistantOpenFor = (projectName, open) => setAssistantOpenProjects(current => {
    if (current.has(projectName) === open) return current;
    const next = new Set(current);
    if (open) next.add(projectName); else next.delete(projectName);
    return next;
  });
  const toggleAssistantFor = (projectName) => setAssistantOpenProjects(current => {
    const next = new Set(current);
    if (next.has(projectName)) next.delete(projectName); else next.add(projectName);
    return next;
  });
  const activeProjectName = activeProject?.name ?? null;
  const assistantOpen = activeProjectName !== null && assistantOpenProjects.has(activeProjectName);
  const [showSessionSearch, setShowSessionSearch] = useState(false);
  const [sessionSearchHost, setSessionSearchHost] = useState(null);
  const [showRunWorkflow, setShowRunWorkflow] = useState(false);
  const [runWorkflowHost, setRunWorkflowHost] = useState(null);
  const [runWorkflowCwd, setRunWorkflowCwd] = useState(null);
  const [showWorkflowBuilder, setShowWorkflowBuilder] = useState(false);
  useEffect(() => onOpenWorkflowBuilder(() => setShowWorkflowBuilder(true)), []);
  const [resumedSession, setResumedSession] = useState(null);
  const [adoptedSessionIds, setAdoptedSessionIds] = useState(() => new Set());
  const [fileTreeWidth, setFileTreeWidth] = useState(() => {
    const saved = localStorage.getItem('codedeck-filetree-width');
    return saved ? parseInt(saved, 10) : 260;
  });
  const { showToast, dismissToast } = useToast();
  const [dashboardOpen, setDashboardOpen] = useState(() => window.location.hash === '#improvements');
  const [dashboardWorkflows, setDashboardWorkflows] = useState([]);
  useEffect(() => {
    const sync = () => setDashboardOpen(window.location.hash === '#improvements');
    window.addEventListener('hashchange', sync);
    return () => window.removeEventListener('hashchange', sync);
  }, []);
  useEffect(() => {
    if (!dashboardOpen) return;
    const controller = new AbortController();
    listWorkflows({ signal: controller.signal }).then(setDashboardWorkflows).catch(error => {
      if (!controller.signal.aborted) showToast({ type: 'error', message: error.message });
    });
    return () => controller.abort();
  }, [dashboardOpen, showToast]);
  // Finished and muted state is owned by the backend so the phone and every
  // browser tab honour the same rules.
  const { finishedSessionIds, mutedStatusSessionIds, resetFinishedSession, toggleMutedStatusSession } = useSessionAttention(sessionStatus, showToast);
  const { waitingSessionIds, toggleWaiting } = useWaitingSessions(showToast, { sessionStatus, finishedSessionIds });
  const {
    runs: pipelineRuns,
    locallyStartedRunIds,
    startRun,
    stopRun,
    finishRun,
    resumeRun,
    continueRun,
    answerRun,
    loadRunDecisions,
    loadRunReviews,
    loadRunAnswers,
    approveRun,
    sendBackRun,
    changeRunAgent,
    loadRunNotes,
    cleanupRun,
  } = usePipelineRuns({ projectName: activeProject?.name || null, showToast });
  const openRunCounts = usePipelineRunCounts(showToast);
  const assistantActivity = useAssistantActivity(showToast);
  // Above the project switch, so a driver that ends in another project is noticed too.
  // Shows one terminal: its project, its task and its tab, opening the tab when it has none.
  const openSession = sessionId => {
    const session = sessionStatus.find(item => item.sessionId === sessionId && item.alive);
    // A named terminal still belongs to its project when its shell changes directory.
    const matches = projects.filter(item => doesSessionBelongToProject(session, item));
    const project = matches.find(item => isProjectSessionId(sessionId, item.name)) ?? matches[0];
    if (!session || !project) {
      showToast({ type: 'error', message: 'This terminal is no longer available in the workspace.' });
      return false;
    }
    if (dashboardOpen) window.location.hash = '';
    setActiveProject(project);
    setAdoptedSessionIds(previous => {
      const next = new Set(previous);
      next.delete(sessionId);
      return next;
    });
    setResumedSession({ project: project.name, sessionId });
    return true;
  };
  const drivers = useTerminalDrivers(showToast, sessionTitles, { dismiss: dismissToast, open: openSession });
  const { tasks: authoritativeTasks, refresh: refreshTasks } = useTasks(showToast);
  const { tasks: openTasks, isTaskDismissed, dismiss, reopen, taskCreated, taskFinished } = useTaskTabs(authoritativeTasks, showToast);
  const worktreeGroupsByProject = useMemo(() => new Map(projects.map(project => [project.name, buildWorktreeGroups({
    project,
    sessions: sessionStatus.filter(session => doesSessionBelongToProject(session, project)).map(session => ({
      sessionId: session.sessionId,
      worktreePath: session.worktreePath ?? null,
      startedAt: session.startedAt ?? null,
    })),
    runs: openRunCounts.runsByProject?.get(project.name) ?? [],
    tasks: openTasks,
  })])), [projects, sessionStatus, openRunCounts, openTasks]);
  const selectedWorktreeByProject = useMemo(() => selectStoredWorktrees(
    projects, worktreeGroupsByProject, worktreeSelection, key => localStorage.getItem(key)
  ), [projects, worktreeGroupsByProject, worktreeSelection]);
  const worktreeBySession = useMemo(() => activeProject ? resolveSessionWorktrees({
    project: activeProject,
    sessions: sessionStatus.filter(session => doesSessionBelongToProject(session, activeProject)).map(session => ({
      sessionId: session.sessionId,
      worktreePath: session.worktreePath ?? null,
      startedAt: session.startedAt ?? null,
    })),
    runs: openRunCounts.runsByProject?.get(activeProject.name) ?? [],
    tasks: openTasks,
  }) : new Map(), [activeProject, sessionStatus, openRunCounts, openTasks]);
  const selectWorktree = (projectName, key) => {
    setWorktreeSelection(current => ({ ...current, [projectName]: key }));
    try { localStorage.setItem(`codedeck-worktree-${projectName}`, key); }
    catch (error) { console.warn(`Could not save worktree selection for ${projectName}: ${error.message}`); }
  };
  const selectProjectWorktree = (projectName, key) => {
    selectWorktree(projectName, key);
    const project = projects.find(candidate => candidate.name === projectName);
    if (project && activeProject?.name !== projectName) setActiveProject(project);
  };
  const dismissTask = task => {
    dismiss(task);
    if (selectedWorktreeByProject[task.project] === task.worktreePath) selectWorktree(task.project, 'main');
  };
  const reopenTask = task => {
    reopen(task);
    selectProjectWorktree(task.project, task.worktreePath);
  };
  const sessionStatusRequestInFlightRef = useRef(false);
  const systemResourcesRequestInFlightRef = useRef(false);

  const fetchProjects = useCallback(async () => {
    try {
      const res = await fetch('/api/projects');
      if (!res.ok) {
        showToast({ type: 'error', message: 'Failed to load projects' });
        return;
      }
      const data = await res.json();
      setProjects(data);
    } catch {
      showToast({ type: 'error', message: 'Server unreachable' });
    }
  }, [showToast]);

  useEffect(() => { fetchProjects(); }, [fetchProjects]);

  useEffect(() => {
    if (previewPath) return undefined;

    const fetchSystemResources = async () => {
      if (systemResourcesRequestInFlightRef.current) return;
      systemResourcesRequestInFlightRef.current = true;
      try {
        const res = await fetch(SYSTEM_RESOURCES_URL);
        if (res.ok) {
          const resources = await res.json();
          const title = formatSystemResourceTitle(resources);
          document.title = title;
          setResourceTitle(title);
          updateResourceFavicon(hasSystemResourceAlert(resources));
        }
      } catch {
        // Silent — the external resource service is optional while CodeDeck runs.
      } finally {
        systemResourcesRequestInFlightRef.current = false;
      }
    };

    document.title = DEFAULT_APP_TITLE;
    fetchSystemResources();
    const id = setInterval(fetchSystemResources, SYSTEM_RESOURCES_POLL_INTERVAL_MS);

    return () => {
      clearInterval(id);
      document.title = DEFAULT_APP_TITLE;
      updateResourceFavicon(false);
    };
  }, [previewPath]);

  useEffect(() => {
    localStorage.setItem('codedeck-sidebar-compact', String(isSidebarCompact));
  }, [isSidebarCompact]);

  useEffect(() => {
    localStorage.setItem('codedeck-filetree-width', String(fileTreeWidth));
  }, [fileTreeWidth]);

  useEffect(() => {
    if (dashboardOpen) return;
    const handleKeyDown = (event) => {
      const key = event.key.toLowerCase();
      const isCmdOrCtrl = event.metaKey || event.ctrlKey;
      
      // Cmd/Ctrl + B: Toggle project sidebar
      if (key === 'b' && isCmdOrCtrl && !event.shiftKey && !event.altKey) {
        event.preventDefault();
        setIsSidebarCompact(prev => !prev);
        return;
      }
      
      // Cmd/Ctrl + Shift + F: Toggle files browser
      if (key === 'f' && isCmdOrCtrl && event.shiftKey && !event.altKey) {
        event.preventDefault();
        setShowFileTree(prev => !prev);
        return;
      }

      // Cmd/Ctrl + Shift + P: Project quick switcher
      if (key === 'p' && isCmdOrCtrl && event.shiftKey && !event.altKey) {
        event.preventDefault();
        setShowProjectSwitcher(prev => !prev);
        return;
      }

      // Cmd/Ctrl + Shift + S: Search agent conversations
      if (key === 's' && isCmdOrCtrl && event.shiftKey && !event.altKey) {
        event.preventDefault();
        setShowSessionSearch(prev => !prev);
        return;
      }

      // Cmd/Ctrl + Shift + L: Toggle project assistant
      if (key === 'l' && isCmdOrCtrl && event.shiftKey && !event.altKey) {
        event.preventDefault();
        if (activeProjectName) toggleAssistantFor(activeProjectName);
        return;
      }

      // Cmd/Ctrl + /: Shortcuts reference overlay
      if (key === '/' && isCmdOrCtrl && !event.shiftKey && !event.altKey) {
        event.preventDefault();
        setShowShortcutsOverlay(prev => !prev);
        return;
      }
    };

    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [dashboardOpen, activeProjectName]);

  useEffect(() => {
    setAdoptedSessionIds(new Set());
  }, [activeProject?.name]);

  const fetchSessionStatus = useCallback(async () => {
    if (sessionStatusRequestInFlightRef.current) return;
    sessionStatusRequestInFlightRef.current = true;
    try {
      const res = await fetch('/api/sessions');
      if (res.ok) {
        const rows = await res.json();
        if (!Array.isArray(rows)) throw new Error('Invalid sessions response');
        rows.forEach(parseSessionWorktree);
        setSessionStatus(rows);
      }
    } catch (error) {
      console.warn(`Session status refresh failed: ${error.message}`);
    } finally {
      sessionStatusRequestInFlightRef.current = false;
    }
  }, []);

  // Poll session status every 2 seconds for sidebar terminal list
  useEffect(() => {
    fetchSessionStatus();
    const id = setInterval(fetchSessionStatus, 2000);
    return () => clearInterval(id);
  }, [fetchSessionStatus]);

  const addProject = async (name, path, host = 'local') => {
    try {
      const res = await fetch('/api/projects', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name, path, host }),
      });
      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        showToast({ type: 'error', message: err.error || 'Failed to add project' });
        return;
      }
      showToast({ type: 'success', message: `Project "${name}" added` });
      await fetchProjects();
    } catch {
      showToast({ type: 'error', message: 'Server unreachable' });
    }
  };

  const shelveProject = async (name) => {
    try {
      const res = await fetch(`/api/projects/${encodeURIComponent(name)}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ shelved: true, shelvedAt: new Date().toISOString(), waiting: false, waitingAt: null }),
      });
      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        showToast({ type: 'error', message: err.error || 'Failed to shelve project' });
        return;
      }
      if (activeProject?.name === name) setActiveProject(null);
      showToast({ type: 'success', message: 'Project shelved' });
      await fetchProjects();
    } catch {
      showToast({ type: 'error', message: 'Server unreachable' });
    }
  };

  const markWaitingProject = async (name) => {
    try {
      const res = await fetch(`/api/projects/${encodeURIComponent(name)}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ waiting: true, waitingAt: new Date().toISOString() }),
      });
      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        showToast({ type: 'error', message: err.error || 'Failed to mark project waiting' });
        return;
      }
      if (activeProject?.name === name) setActiveProject(null);
      showToast({ type: 'success', message: 'Project moved to Waiting' });
      await fetchProjects();
    } catch {
      showToast({ type: 'error', message: 'Server unreachable' });
    }
  };

  const activateWaitingProject = async (projectOrName) => {
    const name = typeof projectOrName === 'string' ? projectOrName : projectOrName?.name;
    if (!name) return;

    try {
      const res = await fetch(`/api/projects/${encodeURIComponent(name)}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ waiting: false, waitingAt: null }),
      });
      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        showToast({ type: 'error', message: err.error || 'Failed to activate project' });
        return;
      }
      const data = await res.json();
      showToast({ type: 'success', message: 'Project active' });
      await fetchProjects();
      setActiveProject(data);
      fetchSessionStatus();
    } catch {
      showToast({ type: 'error', message: 'Server unreachable' });
    }
  };

  const unshelveProject = async (name) => {
    try {
      const res = await fetch(`/api/projects/${encodeURIComponent(name)}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ shelved: false, shelvedAt: null, waiting: false, waitingAt: null }),
      });
      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        showToast({ type: 'error', message: err.error || 'Failed to restore project' });
        return;
      }
      const data = await res.json();
      showToast({ type: 'success', message: 'Project restored' });
      await fetchProjects();
      setActiveProject(data);
    } catch {
      showToast({ type: 'error', message: 'Server unreachable' });
    }
  };

  const renameProject = async (oldName, newName) => {
    const project = projects.find(p => p.name === oldName);
    if (!project) return;
    try {
      const res = await fetch(`/api/projects/${encodeURIComponent(oldName)}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: newName, path: project.path }),
      });
      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        showToast({ type: 'error', message: err.error || 'Failed to rename project' });
        return;
      }
      const updated = await res.json();
      if (activeProject?.name === oldName) setActiveProject(updated);
      showToast({ type: 'success', message: `Project renamed to "${newName}"` });
      await fetchProjects();
    } catch {
      showToast({ type: 'error', message: 'Server unreachable' });
    }
  };

  const removeProject = async (name) => {
    try {
      const res = await fetch(`/api/projects/${encodeURIComponent(name)}`, { method: 'DELETE' });
      if (!res.ok) {
        const problem = await res.json().catch(() => ({}));
        showToast({ type: 'error', message: typeof problem.detail === 'string' ? problem.detail : 'Failed to remove project' });
        return;
      }
      if (activeProject?.name === name) setActiveProject(null);
      setAssistantOpenFor(name, false);
      showToast({ type: 'success', message: `Project "${name}" removed` });
      await fetchProjects();
    } catch {
      showToast({ type: 'error', message: 'Server unreachable' });
    }
  };

  const openFile = (filePath, explicitHost = activeProject?.host) => openEditor(filePath, explicitHost, showToast);

  const activeProjects = projects.filter(p => !p.shelved && !p.waiting);
  const waitingProjects = projects
    .filter(p => !p.shelved && p.waiting)
    .sort((a, b) => new Date(b.waitingAt) - new Date(a.waitingAt));
  const shelvedProjects = projects
    .filter(p => p.shelved)
    .sort((a, b) => new Date(b.shelvedAt) - new Date(a.shelvedAt));

  const searchParams = new URLSearchParams(window.location.search);
  const currentPreviewPath = searchParams.get('preview');
  const previewHost = searchParams.get('host') || 'local';

  const adoptSessions = useMemo(() => {
    if (!activeProject) return [];
    const aliveSessionIds = new Set(
      sessionStatus.filter((session) => session.alive).map((session) => session.sessionId),
    );
    return planTerminalAdoption({
      existingSessionIds: adoptedSessionIds,
      resumeSessionId: resumedSession?.project === activeProject.name ? resumedSession.sessionId : null,
      runSessions: buildRunAdoptionSessions(pipelineRuns, locallyStartedRunIds, aliveSessionIds),
    });
  }, [
    activeProject,
    adoptedSessionIds,
    resumedSession,
    pipelineRuns,
    locallyStartedRunIds,
    sessionStatus,
  ]);

  if (currentPreviewPath) {
    return <PreviewPage filePath={currentPreviewPath} host={previewHost} onOpenFile={(p) => openFile(p, previewHost)} />;
  }

  return (
    <div className="codedeck-shell">
      <nav className="codedeck-navigation" aria-label="Main navigation">
        <a href="#workspace" aria-current={!dashboardOpen ? 'page' : undefined}>Workspace</a>
        <a href="#improvements" aria-current={dashboardOpen ? 'page' : undefined}>Improvements</a>
        {activeProject && <button type="button" aria-label="Toggle project assistant" aria-pressed={assistantOpen} onClick={() => toggleAssistantFor(activeProject.name)}>Assistant</button>}
      </nav>
      {dashboardOpen && <Improvements workflows={dashboardWorkflows} projects={projects} />}
      <div style={{ display: dashboardOpen ? 'none' : 'flex', flex: 1, minHeight: 0 }}>
      <Sidebar
        activeProjects={activeProjects}
        onRepositoriesChanged={fetchProjects}
        openRunCounts={openRunCounts}
        assistantActivity={assistantActivity}
        drivenSessions={drivers.activeBySession}
        worktreeGroupsByProject={worktreeGroupsByProject}
        selectedWorktreeByProject={selectedWorktreeByProject}
        onSelectWorktree={selectProjectWorktree}
        isTaskDismissed={isTaskDismissed}
        onReopenTask={reopenTask}
        onOpenSession={openSession}
        waitingProjects={waitingProjects}
        shelvedProjects={shelvedProjects}
        activeProject={activeProject}
        isCompact={isSidebarCompact}
        onSelect={(project) => {
          setActiveProject(project);
          fetchSessionStatus();
        }}
        onAdd={addProject}
        onRemove={removeProject}
        onRename={renameProject}
        onMarkWaiting={markWaitingProject}
        onActivateWaiting={activateWaitingProject}
        onShelve={shelveProject}
        onUnshelve={unshelveProject}
        onToggleCompact={() => setIsSidebarCompact(prev => !prev)}
        onToggleFiles={() => setShowFileTree(prev => !prev)}
        showFileTree={showFileTree}
        sessionStatus={sessionStatus.map(session => ({ ...session, title: sessionTitles[session.sessionId]?.title ?? null }))}
        finishedSessionIds={finishedSessionIds}
        mutedStatusSessionIds={mutedStatusSessionIds}
        onResetFinishedSession={resetFinishedSession}
        waitingSessionIds={waitingSessionIds}
        onBrowseFiles={setFileBrowserProject}
        onShowShortcuts={() => setShowShortcutsOverlay(true)}
      />
      {showFileTree && activeProject && (
        <>
          <FileTree
            root={activeProject.path}
            host={activeProject.host}
            onOpenFile={openFile}
            onPreviewFile={(path) => openFilePreviewTab(path, activeProject.host)}
            width={fileTreeWidth}
          />
          <PaneDivider
            onDrag={(delta) => setFileTreeWidth(prev => Math.max(180, Math.min(600, prev + delta)))}
            onDoubleClick={() => setFileTreeWidth(260)}
          />
        </>
      )}
      <div style={{ flex: 1, display: 'flex', flexDirection: 'column', minWidth: 0 }}>
        {resourceTitle && (
          <section
            className="system-resource-bar"
            aria-label="Local machine resources"
            title="Local machine usage: memory · CPU · disk"
          >
            {resourceTitle}
          </section>
        )}
        {activeProject ? (
          <TerminalArea
            project={activeProject}
            worktreeGroups={worktreeGroupsByProject.get(activeProject.name)}
            selectedWorktree={selectedWorktreeByProject[activeProject.name]}
            onSelectWorktree={key => selectWorktree(activeProject.name, key)}
            onTasksChanged={refreshTasks}
            isTaskDismissed={isTaskDismissed}
            onDismissTask={dismissTask}
            onTaskCreated={taskCreated}
            onTaskFinished={taskFinished}
            worktreeBySession={worktreeBySession}
            sessionStatus={sessionStatus}
            sessionTitles={sessionTitles}
            drivers={drivers}
            onTitlesChanged={refreshSessionTitles}
            namingError={namingError}
            onSessionStatusRefresh={setSessionStatus}
            finishedSessionIds={finishedSessionIds}
            mutedStatusSessionIds={mutedStatusSessionIds}
            onResetFinishedSession={resetFinishedSession}
            onToggleMutedStatusSession={toggleMutedStatusSession}
            waitingSessionIds={waitingSessionIds}
            onToggleWaiting={toggleWaiting}
            onOpenSessionSearch={(targetHost) => {
              setSessionSearchHost(typeof targetHost === 'string' && targetHost ? targetHost : null);
              setShowSessionSearch(true);
            }}
            onOpenRunWorkflow={(targetHost, cwd) => {
              setRunWorkflowHost(typeof targetHost === 'string' && targetHost ? targetHost : null);
              setRunWorkflowCwd(typeof cwd === 'string' && cwd ? cwd : null);
              setShowRunWorkflow(true);
            }}
            adoptSessions={adoptSessions}
            onSessionsAdopted={(sessionIds) => {
              setAdoptedSessionIds((current) => {
                const next = new Set(current);
                for (const sessionId of sessionIds) next.add(sessionId);
                return next;
              });
              if (resumedSession && sessionIds.includes(resumedSession.sessionId)) {
                setResumedSession((current) => (
                  current?.sessionId === resumedSession.sessionId ? null : current
                ));
              }
            }}
            pipelineRuns={pipelineRuns}
            onStopPipelineRun={stopRun}
            onFinishPipelineRun={finishRun}
            onResumePipelineRun={resumeRun}
            onContinuePipelineRun={continueRun}
            onCleanupPipelineRun={cleanupRun}
            onAnswerPipelineRun={answerRun}
            onLoadPipelineRunDecisions={loadRunDecisions}
            onLoadPipelineRunNotes={loadRunNotes}
            onLoadPipelineRunReviews={loadRunReviews}
            onLoadPipelineRunAnswers={loadRunAnswers}
            onApprovePipelineRun={approveRun}
            onSendBackPipelineRun={sendBackRun}
            onChangePipelineRunAgent={changeRunAgent}
          />
        ) : (
          <div style={{
            flex: 1,
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            color: 'var(--text-muted)',
            fontFamily: 'var(--font-mono)',
            fontSize: '13px',
          }}>
            Select a project to get started.
          </div>
        )}
      </div>
      {activeProject && assistantOpen && <AssistantPanel projectName={activeProject.name} onClose={() => setAssistantOpenFor(activeProject.name, false)} />}
      {fileBrowserProject && (
        <FileBrowserPanel
          project={fileBrowserProject}
          onPreviewFile={(path) => openFilePreviewTab(path, fileBrowserProject.host)}
          onClose={() => setFileBrowserProject(null)}
        />
      )}
      {showShortcutsOverlay && (
        <ShortcutsOverlay onClose={() => setShowShortcutsOverlay(false)} />
      )}
      {showSessionSearch && activeProject && (
        <SessionSearch
          project={activeProject}
          activeHost={sessionSearchHost || activeProject.defaultHost || activeProject.host || 'local'}
          onClose={() => { setShowSessionSearch(false); setSessionSearchHost(null); }}
          onResumed={(session) => {
            setResumedSession({ sessionId: session.sessionId, project: session.project });
            const destination = projects.find(candidate => candidate.name === session.project);
            if (destination && destination.name !== activeProject.name) setActiveProject(destination);
            fetchSessionStatus();
          }}
        />
      )}
      {showRunWorkflow && activeProject && (
        <RunWorkflowDialog
          projectName={activeProject.name}
          host={runWorkflowHost || activeProject.defaultHost || activeProject.host || 'local'}
          locations={activeProject.locations || []}
          repositories={activeProject.repositories}
          tasks={openTasks}
          defaultTaskId={worktreeGroupsByProject.get(activeProject.name)?.find(group => group.key === selectedWorktreeByProject[activeProject.name])?.task?.id ?? null}
          initialCwd={runWorkflowCwd}
          onClose={() => { setShowRunWorkflow(false); setRunWorkflowHost(null); setRunWorkflowCwd(null); }}
          onStart={async (request, { follow = true } = {}) => {
            const projectName = activeProject.name;
            const started = await startRun(request, { throwOnFailure: true });
            // The run's task is where the owner wants to be next; a further run started with it stays in the background.
            if (started?.worktree?.path) {
              await refreshTasks();
              if (follow) selectWorktree(projectName, started.worktree.path === activeProject.path ? 'main' : started.worktree.path);
            }
            return started;
          }}
        />
      )}
      {showWorkflowBuilder && <WorkflowsScreen projects={projects} onClose={() => setShowWorkflowBuilder(false)} />}
      {showProjectSwitcher && (
        <ProjectSwitcher
          projects={[...activeProjects, ...waitingProjects]}
          onSelect={(project) => {
            if (project.waiting) {
              activateWaitingProject(project);
              setShowProjectSwitcher(false);
              return;
            }
            setActiveProject(project);
            fetchSessionStatus();
            setShowProjectSwitcher(false);
          }}
          onClose={() => setShowProjectSwitcher(false)}
        />
      )}
      </div>
    </div>
  );
}
