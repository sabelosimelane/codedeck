import { workflowCapabilities, canMapVerification, missingVerification, ownerStops } from '../../../../shared/workflow-capabilities.mjs';
import React, { useEffect, useRef, useState } from 'react';
import { cleanupRun, getPipelineSettings, listTeams, listAgents, listWorkflows, listWorktrees, planRun, preflightProject, worktreeSuggestions } from '../../utils/pipelinesApi';
import { listProjectRepositories } from '../../utils/projectRepositoriesApi.js';
import { createWorktreeBranch, listWorktreeCandidates, makeTaskFromWorktree } from '../../utils/tasksApi.js';
import { useToast } from '../ToastContext';
import { parseTeam, parseAgent, parseWorkflow, parsePreflight, parseRunPlan, parseSettings, parseWorktree, parseWorktreeSuggestions } from '../../utils/pipelineRecords';
import { openWorkflowBuilder } from '../../utils/workflowBuilder';
import { assignedAgentId, BRANCH_NAME_RULE, isBranchName, isDevelopmentStep, isTeamCompatible, loopTargetIndex, missingTeamRoles, requiredWorkflowRoles, teamMemberForRole, WORKFLOW_KIND_LABELS, CHECK_DEFAULTS, CHECKED_EACH_PHASE, isPhasesPerCheck, MAX_PHASES_PER_CHECK, plannedCheckSteps } from '../../../../shared/pipeline-definitions.mjs';
import { buildsWithOwnChecks, readDevelopmentAssignment, SELF_CHECKED_NOTE, StarterWarnings } from './AgentSettings';
import { Button, Dialog, Field, Note, SegmentedControl, Select, TextArea, TextInput } from '../ui/index.jsx';
import { TASK_TITLE_MAX, TaskRepositories, TaskTitleInput } from '../tasks/NewTaskFields.jsx';
import { useWorkflowFile, workflowFileNames } from './useWorkflowFile.js';
import WorktreeCandidatePicker from '../tasks/WorktreeCandidatePicker.jsx';
import { isAdaptiveWorkflow } from '../../../../shared/adaptive-workflow.mjs';
import DependencyPreview from './DependencyPreview';
import { useAttachmentIdentities } from './AdaptivePreview.jsx';
import WorkflowAttachments from './WorkflowAttachments';
import SyncConflictDialog from '../SyncConflictDialog.jsx';
import { EffortField } from './definitionForm';
import { launchCommandEfforts } from '../../../../shared/agent-presets.mjs';
import { formatPhasePosition } from '../../utils/phaseLabel';

function newRequestId() {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return `run-${Date.now()}-${Math.random().toString(16).slice(2)}`;
}

// Where a run works: a task created for it, an open task, or directly in Main.
const NEW_TASK = 'new';
const OPEN_TASK = 'task';
const EXISTING_WORKTREE = 'existing-worktree';
const MAIN = 'main';
// Setup prepares the copy of the project a new task gets, so only a new task needs a setup agent.
const SETUP_AGENT_MISSING = 'setup_agent_missing';

function placeLabel(name, worktree) {
  if (!worktree) return `${name} — its files are no longer on disk`;
  const parts = [name];
  if (worktree.dirty) parts.push('uncommitted changes');
  return worktree.reason ? `${parts.join(' · ')} — ${worktree.reason.message}` : parts.join(' · ');
}

const OPEN_STATES = ['active', 'pr_open'];
// How long the owner stops typing before the todo is looked up.
const PLAN_DELAY_MS = 400;

/** Another repository's own todo can be started as a run when it is committed in a repository of the project and fits the workflow. */
const startable = entry => entry.role === 'todo' && entry.listed && entry.input !== null && entry.present === true;

function failureText(error) {
  const details = Array.isArray(error?.errors) ? error.errors.map(field => field?.message).filter(Boolean) : [];
  return details.length ? details.join(' ') : error?.message || 'The server did not confirm the start.';
}

function requireStarted(run) {
  if (typeof run?.id !== 'string' || !run.id) throw new Error('The server did not confirm the start. Retry the same submission.');
}

function containsPath(parent, child) {
  const root = parent.replace(/\/+$/, '');
  return child === root || child.startsWith(`${root}/`);
}

/** The closest worktree candidate that holds a terminal's working directory. */
function candidateAtCwd(candidates, cwd) {
  return candidates
    .filter(entry => containsPath(entry.path, cwd))
    .sort((a, b) => b.path.length - a.path.length)[0] ?? null;
}

/** The closest open-task worktree that holds a terminal's working directory. */
function taskWorktreeAtCwd(tasks, projectName, cwd) {
  let found = null;
  for (const task of tasks) {
    if (task.project !== projectName) continue;
    for (const worktree of task.worktrees ?? []) {
      if (typeof worktree.worktreePath !== 'string' || !containsPath(worktree.worktreePath, cwd)) continue;
      if (!found || worktree.worktreePath.length > found.worktree.worktreePath.length) found = { task, worktree };
    }
  }
  return found;
}

/**
 * `repositories`: the other repositories the project lists, beside its own. With any, the
 * owner also says which repository the run starts in, and which ones a new task includes. The todo
 * a new task works from can say this itself in its Repositories line; what it says is filled in
 * for the owner to change, and nothing starts before Start.
 */
const inWords = names => names.length < 2 ? names.join('') : `${names.slice(0, -1).join(', ')} and ${names.at(-1)}`;

/** Says before Start where the run can stop for the owner, and that it does not anywhere else. */
function ownerStopsText({ asks, approves, mayAsk }) {
  const waits = [...asks.map(name => `${name} (asks you)`), ...approves.map(name => `${name} (your approval)`)];
  const others = mayAsk.length > 0
    ? `${inWords(mayAsk)} can${waits.length ? ' also' : ''} stop to ask you, because "Let agents decide" is off in this workflow.`
    : waits.length ? 'Every other step runs without you.' : 'Every step of this run works without you.';
  return [waits.length ? `This run waits for you at ${inWords(waits)}.` : '', others].filter(Boolean).join(' ');
}

export default function RunWorkflowDialog({ projectName, host = 'local', locations = [], repositories = [], tasks = [], defaultTaskId = null, initialInput = '', initialCwd = null, initialRequestId, planDelay = PLAN_DELAY_MS, onClose, onStart }) {
  const { showToast } = useToast();
  const [selectedHost, setSelectedHost] = useState(host || 'local');
  const explicitHost = selectedHost && (selectedHost !== 'local' || locations.length > 1) ? selectedHost : undefined;
  const hostOption = explicitHost ? { host: explicitHost } : undefined;
  const [syncConflict, setSyncConflict] = useState(null);
  const [syncProceeding, setSyncProceeding] = useState(false);
  // Asking whether Main's uncommitted changes, which hold the todo, go with the new task.
  const [movePrompt, setMovePrompt] = useState(false);
  const [workflows, setWorkflows] = useState([]);
  const [teams, setTeams] = useState([]);
  const [agents, setAgents] = useState([]);
  const [savedDevelopment, setDevelopment] = useState(null);
  // The development profile picked for this run; null uses the one its saved agent names.
  const [profileChoice, setProfileChoice] = useState(null);
  const [optOut, setOptOut] = useState(false);
  // After how many phases this run is checked, as typed for one workflow; null uses that workflow's number.
  const [phasesChoice, setPhasesChoice] = useState(null);
  const [teamId, setTeamId] = useState('');
  const [overrides, setOverrides] = useState({});
  const [verificationRoles, setVerificationRoles] = useState({});
  const [stepEnabledOverrides, setStepEnabledOverrides] = useState({});
  const [workflowId, setWorkflowId] = useState('');
  const [rawInput, setInput] = useState(initialInput);
  const [manualLocation, setManualLocation] = useState(false);
  const [creatingBranch, setCreatingBranch] = useState(false);
  const [branchError, setBranchError] = useState(null);
  const [preflight, setPreflight] = useState(null);
  const [worktrees, setWorktrees] = useState([]);
  const [listedCandidates, setCandidates] = useState([]);
  const [candidatePath, setCandidatePath] = useState(null);
  const [adoptedTask, setAdoptedTask] = useState(null);
  // The worktree the dialog was opened from, and what the lookup there found for a path workflow.
  const [continuation, setContinuation] = useState(null);
  const initialCwdApplied = useRef(false);
  const workflowEdited = useRef(false);
  const inputEdited = useRef(initialInput !== '');
  // Where the owner chose to work and in which task; null until they choose, and the dialog then
  // opens on the task they are looking at when it can take a run, or on a new task.
  const [place, setPlace] = useState(null);
  const [taskId, setTaskId] = useState(null);
  const [title, setTitle] = useState('');
  // The branch a new task is cut from, when the owner names one for this run; empty takes the default.
  const [baseBranch, setBaseBranch] = useState('');
  const [defaultBaseBranch, setDefaultBaseBranch] = useState(null);
  // The project's repositories as Git sees them now; empty for a project with only its own.
  const [projectRepositories, setProjectRepositories] = useState([]);
  // The repository the run starts in, when the owner picked one; the ones a new task also includes.
  const [startChoice, setStartChoice] = useState(null);
  const [included, setIncluded] = useState(new Set());
  // What the todo's Repositories line asks for, as the backend read it; the repositories whose own todo also gets a run.
  const [plan, setPlan] = useState(null);
  const [planFailure, setPlanFailure] = useState(null);
  const [extras, setExtras] = useState(new Set());
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);
  const [starting, setStarting] = useState(false);
  const [attachments, setAttachments] = useState([]);
  const [checkingFiles, setCheckingFiles] = useState(false);
  const [submission, setSubmission] = useState(null);
  const [startFailure, setStartFailure] = useState(null);
  const [reservation, setReservation] = useState(null);
  const nextRequestId = useRef(initialRequestId);
  const busy = useRef(false);
  const selectedWorkflow = workflows.find(workflow => workflow.id === workflowId);
  // An Adaptive run takes its steps and members from the profile, and is one run.
  const adaptiveRun = isAdaptiveWorkflow(selectedWorkflow);
  const identities = useAttachmentIdentities(adaptiveRun ? attachments : null);

  // An Adaptive run starts one member. The coordinator evaluates work for peers.
  const developmentProfiles = (savedDevelopment?.profiles ?? []).map(item => (adaptiveRun && item.staffing !== 'self'
    ? { ...item, problem: `The Adaptive Workflow needs a profile where the agents decide. Choose another than ${item.name}.` } : item));
  const usedProfile = developmentProfiles.find(item => item.name === (profileChoice ?? savedDevelopment.profile));
  const development = usedProfile ? { ...savedDevelopment, problem: usedProfile.problem } : savedDevelopment;

  const nodes = selectedWorkflow?.nodes ?? [];
  const isStepEnabled = node => (Object.hasOwn(stepEnabledOverrides, node.name) ? stepEnabledOverrides[node.name] : node.enabled !== false);
  const activeNodes = nodes.filter(isStepEnabled);
  const missingVerificationLoop = missingVerification(nodes,activeNodes);
  const capabilities = workflowCapabilities(activeNodes, verificationRoles, nodes);
  const reviewer = activeNodes.find((_, index) => capabilities.steps[index].reviewCapability === 'independent');
  // Only submit the roles shown in the preview, even after toggling steps.
  const mapped = Object.fromEntries(Object.entries(verificationRoles).filter(([name, role]) =>
    role === 'review-v1' ? reviewer?.name === name : activeNodes.some(n => n.name === name)));
  const disabledStepNames = nodes.filter(node => !isStepEnabled(node)).map(node => node.name);
  const brokenLoop = activeNodes.find((node, index) => node.repeat.mode === 'loop_back' && loopTargetIndex(activeNodes, index) < 0) ?? null;
  const offerChoice = !adaptiveRun && development?.toggleLabel && activeNodes.some(isDevelopmentStep);
  const developmentOptOut = Boolean(offerChoice && optOut);
  const managed = nodes.filter(node => development && !developmentOptOut && isDevelopmentStep(node)).map(node => node.name);
  const assignedSteps = activeNodes.filter(node => managed.includes(node.name));
  const teamSteps = activeNodes.filter(node => !managed.includes(node.name));
  // One profile that is in use already leaves nothing to choose.
  const offerProfiles = assignedSteps.length > 0 && developmentProfiles.length > (savedDevelopment.profile ? 1 : 0);
  const requiredRoles = requiredWorkflowRoles(teamSteps);
  const teamMissing = new Map(teams.map(item => [item.id, missingTeamRoles(teamSteps, item)]));
  const compatibleTeams = teams.filter(item => (teamMissing.get(item.id)?.length ?? 0) === 0);
  // An Adaptive run needs one agent of a team, its tester, so the owner is asked for that agent. The team
  // the run is filed under is then the one that builds this way, or else the first that has a tester.
  const checkedNode = adaptiveRun ? teamSteps.find(node => !isDevelopmentStep(node)) : undefined;
  const buildsThisWay = item => development?.launcherIds?.includes(teamMemberForRole(item, 'Developer')?.agentId);
  const selectedTeam = (adaptiveRun ? compatibleTeams.find(buildsThisWay) ?? compatibleTeams[0]
    : teams.find(item => item.id === teamId)) ?? null;
  const team = selectedTeam && isTeamCompatible(teamSteps, selectedTeam) ? selectedTeam : null;
  const agentById = new Map(agents.map(agent => [agent.id, agent]));
  const missing = team ? teamSteps.filter(node => !agentById.has(assignedAgentId(node, team, overrides))) : teamSteps;
  const excluded = (node, id) => developmentOptOut && isDevelopmentStep(node) && development.launcherIds.includes(id);
  const needsReplacement = teamSteps.filter(node => excluded(node, assignedAgentId(node, team, overrides)));
  const checkedMember = checkedNode && teamMemberForRole(team, checkedNode.role);
  const defaultChecker = agentById.get(checkedMember?.agentId);
  const stepOverrides = Object.fromEntries(Object.entries(overrides).filter(([name]) => !managed.includes(name)));
  // A check after every few phases fits a Develop step that repeats. Agents that build with their own checks get none.
  const plannedSteps = adaptiveRun ? null : plannedCheckSteps(activeNodes.map(node => ({ ...node, enabled: true })));
  const pacedNode = plannedSteps?.shape === 'paced' ? activeNodes[plannedSteps.developIndex] : null;
  const builder = pacedNode && agentById.get(assignedAgentId(pacedNode, team, overrides));
  const selfChecked = pacedNode !== null && (managed.includes(pacedNode.name) || Boolean(builder && buildsWithOwnChecks(builder)));
  const savedPhases = selectedWorkflow?.checks?.everyPhases ?? CHECK_DEFAULTS.everyPhases;
  const everyPhases = phasesChoice?.workflowId === workflowId ? phasesChoice.value : String(savedPhases);
  const offerChecks = pacedNode !== null && !selfChecked;
  const phasesValid = !offerChecks || (everyPhases.trim() !== '' && isPhasesPerCheck(Number(everyPhases)));
  const assignment = {
    ...(team && { teamId: team.id }),
    ...(developmentOptOut && { developmentOptOut }),
    ...(offerProfiles && profileChoice !== null && { developmentProfile: profileChoice }),
    ...(Object.keys(stepOverrides).length > 0 && { stepOverrides }),
    ...(Object.keys(mapped).length > 0 && {verificationRoles:mapped}),
    ...(Object.keys(stepEnabledOverrides).length > 0 && { disabledSteps: disabledStepNames }),
    ...(offerChecks && phasesValid && Number(everyPhases) !== savedPhases && { checks: { everyPhases: Number(everyPhases) } }),
  };

  const assignAgent = (node, value) => setOverrides(current => {
    // An effort the newly chosen agent's CLI does not offer is dropped, not carried over.
    const previousEffort = current[node.name]?.effort;
    const agent = agentById.get(value);
    const effort = agent && launchCommandEfforts(agent.launchCommand).includes(previousEffort) ? previousEffort : null;
    const next = { ...current, [node.name]: { agentId: value, effort } };
    if (!value) delete next[node.name];
    return next;
  });
  const effortOf = node => Object.hasOwn(stepOverrides, node.name) && <EffortField label={`${node.name} effort`} caption="Effort" value={overrides[node.name].effort}
    agent={agentById.get(overrides[node.name].agentId)} disabled={!isStepEnabled(node) || !team}
    onChange={effort => setOverrides(current => ({ ...current, [node.name]: { ...current[node.name], effort: effort || null } }))} />;

  // Auto-select the first compatible team when loading, switching workflows, or toggling steps
  // makes the previous choice incompatible.
  const compatibleTeamKey = compatibleTeams.map(item => item.id).join(',');
  useEffect(() => {
    if (!selectedWorkflow) return;
    if (teamId && compatibleTeams.some(item => item.id === teamId)) return;
    setTeamId(compatibleTeams[0]?.id ?? '');
    setOverrides({});
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [workflowId, compatibleTeamKey]);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      setLoading(true);
      setError(null);
      try {
        const [nextWorkflows, preflightResponse, nextTeams, nextAgents, settingsResponse] = await Promise.all([
          listWorkflows(),
          preflightProject(projectName, { host: selectedHost }), listTeams(), listAgents(), getPipelineSettings(),
        ]);
        const nextSettings = parseSettings(settingsResponse);
        const nextPreflight = parsePreflight(preflightResponse);
        // Existing worktrees are available even without an agent to set up new ones.
        const listable = nextPreflight.reasons.every(reason => reason.code === SETUP_AGENT_MISSING);
        const nextWorktrees = listable ? (await listWorktrees(projectName, hostOption)).map(parseWorktree) : [];
        const [nextRepositories, nextCandidates] = listable ? await Promise.all([
          repositories.length > 0 ? listProjectRepositories(projectName, hostOption) : [], listWorktreeCandidates(projectName, hostOption),
        ]) : [[], []];
        if (cancelled) return;
        const parsedWorkflows = nextWorkflows.map(parseWorkflow);
        const parsedAgents = nextAgents.map(parseAgent);
        const automatic = parsedWorkflows.some(workflow => workflow.nodes.some(isDevelopmentStep))
          ? await readDevelopmentAssignment(parsedAgents).catch(failure => ({ problem: failureText(failure) })) : null;
        if (cancelled) return;
        setDevelopment(automatic);
        setOptOut(false);
        setProfileChoice(null);
        setDefaultBaseBranch(nextSettings.defaultBaseBranch);
        setWorkflows(parsedWorkflows);
        setTeams(nextTeams.map(parseTeam));
        setAgents(parsedAgents);
        setPreflight(nextPreflight);
        setWorktrees(nextWorktrees);
        setProjectRepositories(nextRepositories);
        setCandidates(nextCandidates);
        // The owner picks the Adaptive workflow; it is never the one already selected.
        setWorkflowId(parsedWorkflows.find(workflow => !isAdaptiveWorkflow(workflow))?.id ?? '');
      } catch (failure) {
        if (!cancelled) setError(failure.message || 'Failed to load workflows');
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => { cancelled = true; };
  }, [projectName, selectedHost, repositories.length]);

  const projectTasks = tasks.filter(task => task.project === projectName && (task.host ?? 'local') === selectedHost);
  if (adoptedTask && !projectTasks.some(task => task.id === adoptedTask.id)) projectTasks.push(adoptedTask);
  const taskLocations = projectTasks.flatMap(task => task.worktrees
    .filter(part => OPEN_STATES.includes(part.state))
    .map(part => ({ task, part })));
  const claimedPaths = new Set(taskLocations.map(({ part }) => part.worktreePath));
  const candidates = listedCandidates.filter(entry => !claimedPaths.has(entry.path));
  const home = worktrees.find(worktree => worktree.current) ?? null;
  const listable = (preflight?.reasons ?? []).every(reason => reason.code === SETUP_AGENT_MISSING);
  const { input, pathInput, matches, pending, error: inputError } = useWorkflowFile({
    project: projectName, host: explicitHost, workflow: selectedWorkflow, raw: rawInput, delay: planDelay,
    enabled: !loading && !error && listable && inputEdited.current,
  });
  const locationsFound = matches.map(match => {
    const task = projectTasks.find(item => item.worktrees.some(part => part.worktreePath === match.path && OPEN_STATES.includes(part.state)));
    if (task) return { ...match, place: OPEN_TASK, task, repository: task.worktrees.find(part => part.worktreePath === match.path).repository };
    const repo = projectRepositories.find(entry => entry.path === match.path);
    if (repo || home?.path === match.path) return { ...match, place: MAIN, repository: repo?.name };
    return { ...match, place: EXISTING_WORKTREE };
  });
  const multiple = matches.length > 1;
  const foundTree = locationsFound.some(item => item.place === EXISTING_WORKTREE);
  const automatic = !manualLocation && !multiple ? locationsFound[0] : null;
  // A file in Main can seed a new task. Running directly in Main always takes an explicit choice.
  const suggestedPlace = automatic?.place === MAIN ? NEW_TASK : automatic?.place;
  const needsChoice = !manualLocation && multiple;
  const selectedPath = automatic?.place === EXISTING_WORKTREE ? automatic.path : needsChoice ? '' : candidatePath;
  const candidate = candidates.find(entry => entry.path === selectedPath) ?? null;
  const editInput = value => {
    inputEdited.current = true;
    setInput(value);
    setManualLocation(false);
    setBranchError(null);
  };
  function choosePlace(next) {
    setManualLocation(true);
    setPlace(next);
    setBranchError(null);
    if (next === EXISTING_WORKTREE) {
      if (multiple) setCandidatePath('');
      else if (candidate) setCandidatePath(candidate.path);
      else if (candidates.length === 1 && !taskLocations.length) setCandidatePath(candidates[0].path);
    }
  }
  function chooseLocation(item) {
    choosePlace(item.place);
    setStartChoice(item.repository ?? null);
    if (item.task) setTaskId(item.task.id);
    if (item.place === EXISTING_WORKTREE) setCandidatePath(item.path);
  }
  async function createBranch(worktreePath, branch) {
    if (busy.current || candidate?.path !== worktreePath || candidate.reason?.code !== 'detached') return;
    busy.current = true;
    setCreatingBranch(true);
    setBranchError(null);
    let created = false;
    try {
      await createWorktreeBranch({ project: projectName, host: explicitHost, worktreePath, branch });
      created = true;
      const refreshed = await listWorktreeCandidates(projectName, hostOption);
      if (!refreshed.some(entry => entry.path === worktreePath && entry.branch === branch)) {
        throw new Error('The worktree has changed. Reopen Run workflow to check its current state.');
      }
      setCandidates(refreshed);
      chooseLocation({ place: EXISTING_WORKTREE, path: worktreePath });
      setContinuation(null);
      showToast({ type: 'success', message: `Created ${branch} in this worktree.` });
    } catch (failure) {
      const message = (created ? `Created ${branch}, but could not refresh the worktree. ` : '') + failureText(failure);
      setBranchError(message);
      showToast({ type: 'error', message });
    } finally {
      busy.current = false;
      setCreatingBranch(false);
    }
  }
  const several = projectRepositories.length > 1;
  const ownRepository = projectRepositories.find(entry => entry.own) ?? null;
  // Only the project's own repository is inspected here. Other repositories are checked at start.
  const busyTasks = new Map();
  for (const tree of worktrees) {
    if (tree.reason?.code !== 'in_use') continue;
    const location = taskLocations.find(({ part }) => part.worktreePath === tree.path);
    if (location) busyTasks.set(location.task.id, tree.reason);
  }
  function worktreeOf(task, repository) {
    const part = task.worktrees.find(entry => OPEN_STATES.includes(entry.state)
      && (repository === undefined || entry.repository === repository));
    if (!part) return null;
    const path = part.worktreePath;
    const busyReason = busyTasks.get(task.id);
    if (busyReason) return { path, selectable: false, reason: busyReason };
    if (task.id === adoptedTask?.id && path === adoptedTask.worktreePath) {
      return { path, dirty: adoptedTask.dirty, selectable: true, reason: null };
    }
    if (!part.own) return { path, selectable: true, reason: null };
    return worktrees.find(entry => entry.path === path) ?? null;
  }
  const takesRun = task => worktreeOf(task)?.selectable === true;
  // The task the owner is looking at is offered first only when a run can start in it.
  const viewedTask = projectTasks.find(task => task.id === defaultTaskId && takesRun(task)) ?? null;
  const asked = suggestedPlace ?? (needsChoice && foundTree ? EXISTING_WORKTREE : null) ?? place ?? (viewedTask ? OPEN_TASK : NEW_TASK);
  // A task that was open when the dialog opened may have been finished since; then the run goes to a new one.
  const chosenTask = asked === OPEN_TASK ? automatic?.task ?? projectTasks.find(task => task.id === taskId) ?? viewedTask ?? projectTasks.find(takesRun)
    ?? projectTasks.find(task => task.id === defaultTaskId) ?? projectTasks[0] ?? null : null;
  const where = asked === OPEN_TASK ? (chosenTask ? OPEN_TASK : NEW_TASK) : asked;

  // When Run workflow was opened from a terminal, work in the worktree that terminal is in. This
  // happens once, after the lists load, and never overrides a place the owner chose later.
  useEffect(() => {
    if (initialCwdApplied.current || loading || !initialCwd) return;
    initialCwdApplied.current = true;
    if (typeof initialCwd !== 'string' || !initialCwd.startsWith('/')) return;
    const hit = candidateAtCwd(candidates, initialCwd);
    if (hit) {
      setCandidatePath(hit.path);
      setPlace(EXISTING_WORKTREE);
      setContinuation({ path: hit.path, label: hit.name, detail: hit.branch, status: hit.selectable ? 'loading' : 'unavailable', suggestions: [], error: null });
      return;
    }
    const taskHit = taskWorktreeAtCwd(projectTasks, projectName, initialCwd);
    if (taskHit) {
      setPlace(OPEN_TASK);
      setTaskId(taskHit.task.id);
      setStartChoice(taskHit.worktree.repository ?? null);
      setContinuation({ path: taskHit.worktree.worktreePath, label: taskHit.task.title, detail: null, status: 'loading', suggestions: [], error: null });
    }
  }, [loading, initialCwd, candidates, projectTasks, projectName]);

  // Choosing an existing worktree by hand gets the same read-only todo lookup. Without a
  // terminal context this is the only way the owner would otherwise have to retype the path.
  const chosenExistingPath = where === EXISTING_WORKTREE && candidate?.selectable ? candidate.path : null;
  useEffect(() => {
    if (!chosenExistingPath || inputEdited.current || continuation?.path === chosenExistingPath) return;
    setContinuation({
      path: chosenExistingPath,
      label: candidate.name,
      detail: candidate.branch,
      status: 'loading',
      suggestions: [],
      error: null,
    });
  }, [chosenExistingPath, continuation?.path, candidate?.name, candidate?.branch]);

  const continuationPath = continuation?.path;
  const continuationLoading = continuation?.status === 'loading';
  useEffect(() => {
    if (!continuationPath || !continuationLoading) return undefined;
    const controller = new AbortController();
    (async () => {
      try {
        const next = parseWorktreeSuggestions(await worktreeSuggestions({
          project: projectName,
          worktreePath: continuationPath,
          ...(explicitHost ? { host: explicitHost } : {}),
        }, { signal: controller.signal }));
        if (controller.signal.aborted) return;
        setContinuation(current => current?.path === continuationPath && current.status === 'loading'
          ? { ...current, status: 'ready', suggestions: next.suggestions } : current);
        const suggestion = next.suggestions[0];
        if (!suggestion) return;
        if (!inputEdited.current && !workflowEdited.current && workflows.some(workflow => workflow.id === suggestion.workflowId)) setWorkflowId(suggestion.workflowId);
      } catch (failure) {
        if (controller.signal.aborted) return;
        setContinuation(current => current?.path === continuationPath && current.status === 'loading'
          ? { ...current, status: 'failed', error: failure?.message || 'The todo could not be looked up.' } : current);
      }
    })();
    return () => controller.abort();
  }, [continuationPath, continuationLoading, projectName, explicitHost, workflows]);

  // A found todo is the input only of the workflow it was found for. Another one, such as Adaptive,
  // would take its path as the request.
  const foundTodos = continuation?.status === 'ready' ? continuation.suggestions : null;
  const workflowTodo = foundTodos?.find(item => item.workflowId === workflowId) ?? null;
  useEffect(() => {
    if (foundTodos && !inputEdited.current) setInput(workflowTodo?.input ?? '');
  }, [foundTodos, workflowTodo]);

  // Where the run can start: the repositories of the project for a new task and for Main, the open ones of the task for an open task.
  const openParts = where === OPEN_TASK ? chosenTask.worktrees.filter(worktree => OPEN_STATES.includes(worktree.state)) : [];
  const startOptions = where === OPEN_TASK
    ? (openParts.length > 1 ? openParts.map(worktree => ({ name: worktree.repository, usable: true, label: worktree.repository })) : [])
    : where === EXISTING_WORKTREE ? [] : several ? projectRepositories.map(entry => ({
      name: entry.name, usable: entry.usable, path: entry.path, own: entry.own,
      // Where a new task's copy starts from is said in its list of repositories, below.
      label: entry.usable ? entry.name : `${entry.name} — ${entry.reason.message}`,
    })) : [];
  // A new task starts where its todo is, when the backend found it in one of the project's repositories.
  const plannedStart = where === NEW_TASK && plan?.foundIn ? startOptions.find(option => option.name === plan.foundIn && option.usable) : undefined;
  const startDefault = where === OPEN_TASK ? startOptions[0] : plannedStart ?? startOptions.find(option => option.own && option.usable) ?? startOptions.find(option => option.usable);
  const start = startOptions.find(option => option.name === (automatic?.repository ?? startChoice) && option.usable) ?? startDefault ?? null;
  // In Main a run works in the own checkout of the repository chosen; the project's own is what Main always was.
  const mainElsewhere = where === MAIN && start !== null && !start.own;
  const chosenWorktree = where === OPEN_TASK ? worktreeOf(chosenTask, start?.name)
    : where === EXISTING_WORKTREE ? candidate
      : where === MAIN ? (mainElsewhere ? { path: start.path, dirty: false, selectable: true, reason: null } : home) : null;
  const alsoIncluded = where === NEW_TASK && start ? projectRepositories.filter(entry => entry.name !== start.name && entry.usable && included.has(entry.name)).map(entry => entry.name) : [];
  // A title is sent only when the owner typed one. Without it the backend calls the task after
  // the input and names it from the run's work, with the CLI chosen for session naming.
  const typedTitle = title.trim().slice(0, TASK_TITLE_MAX).trim();
  // A base branch is sent only when the owner typed one; the backend applies the default otherwise.
  const typedBase = where === NEW_TASK ? baseBranch.trim() : '';
  const baseError = typedBase !== '' && !isBranchName(typedBase) ? BRANCH_NAME_RULE : null;
  const effectiveBase = typedBase || defaultBaseBranch || preflight?.branch || null;
  const reasons = (preflight?.reasons ?? []).filter(reason => !(where !== NEW_TASK && reason.code === SETUP_AGENT_MISSING));
  const placeUsable = where === NEW_TASK ? typedTitle.length > 0 || input.trim().length > 0 : Boolean(chosenWorktree?.selectable);
  const selectedFilePath = where === OPEN_TASK
    ? openParts.find(part => !start || part.repository === start.name)?.worktreePath
    : chosenWorktree?.path;
  const mismatched = matches.length > 0 && selectedFilePath && !needsChoice && !matches.some(match => match.path === selectedFilePath);
  const eligible = !mismatched && preflight !== null && reasons.length === 0 && placeUsable;
  const inputRequired = pathInput || activeNodes.some(node => node.prompt.includes('{input}'));
  const locked = starting || creatingBranch || submission !== null;
  const draftValid = !starting && !creatingBranch && !pending && !needsChoice && !checkingFiles && (!adaptiveRun || identities.list !== null) && (submission !== null
    || (!loading && eligible && Boolean(workflowId) && Boolean(team) && activeNodes.length > 0 && phasesValid && !missingVerificationLoop && !brokenLoop && missing.length === 0
      && !(assignedSteps.length && development.problem) && !needsReplacement.length && !inputError && !baseError && (!inputRequired || input.trim().length > 0)));

  // The todo is looked up for a new task of a workflow that reads a Progress file, in a project with several repositories.
  // A project with one repository asks too: its todo may be only in Main's uncommitted files.
  const wantsPlan = !pending && !needsChoice && !loading && !error && !inputError && where === NEW_TASK && Boolean(selectedWorkflow?.progressFile) && input.trim().length > 0;
  useEffect(() => {
    setPlan(null);
    setPlanFailure(null);
    if (!wantsPlan) return undefined;
    const controller = new AbortController();
    const timer = setTimeout(async () => {
      try {
        const next = parseRunPlan(await planRun({
          workflowId,
          project: projectName,
          input,
          ...(explicitHost ? { host: explicitHost } : {}),
        }, { signal: controller.signal }));
        if (controller.signal.aborted) return;
        setPlan(next);
        if (several && next.repositories !== null) {
          setIncluded(new Set(next.repositories.filter(entry => entry.role === 'minor' && entry.listed).map(entry => entry.repository)));
          setExtras(new Set(next.repositories.filter(startable).map(entry => entry.repository)));
        }
      } catch (failure) {
        if (controller.signal.aborted) return;
        setPlanFailure(failure.message || 'Something went wrong. Please try again.');
      }
    }, planDelay);
    return () => { controller.abort(); clearTimeout(timer); };
  }, [wantsPlan, workflowId, input, projectName, explicitHost, planDelay]);

  const planned = where === NEW_TASK && several && plan?.repositories ? plan.repositories : [];
  // The todo is only in Main's uncommitted files, in the repository the new task starts in: Start offers to move them.
  const moveOffer = where === NEW_TASK && plan?.uncommitted && (start === null ? !several : start.name === plan.uncommitted.repository) ? plan.uncommitted : null;
  // The other repositories that have a todo of their own, and the ones of them that get a run when Start is pressed.
  const otherTodos = adaptiveRun ? [] : planned.filter(entry => entry.role === 'todo' && entry.repository !== start?.name);
  const extraRuns = otherTodos.filter(entry => startable(entry) && extras.has(entry.repository));
  const unlistedMinor = planned.filter(entry => entry.role === 'minor' && !entry.listed);
  const whyNot = entry => (!entry.listed ? `${entry.repository} is not one of this project's repositories.`
    : entry.input === null ? `${entry.todo} does not fit this workflow's Progress file, ${selectedWorkflow.progressFile}.`
      : `${entry.todo} is not committed in ${entry.repository}.`);

  function draftSubmission({ moveMain = false, preview = false } = {}) {
    const requestId = preview ? previewId : nextRequestId.current ?? newRequestId();
    if (!preview) nextRequestId.current = undefined;
    return {
      primary: {
        ...assignment,
        requestId,
        workflowId,
        input,
        ...(attachments.length > 0 ? { files: attachments.map(entry => entry.file) } : {}),
        ...(where === EXISTING_WORKTREE ? {} : where === NEW_TASK ? {
          newTask: { ...(typedTitle ? { title: typedTitle } : {}), ...(start ? { repositories: [start.name, ...alsoIncluded] } : {}), ...(typedBase ? { baseBranch: typedBase } : {}) },
          ...(start ? { startIn: start.name } : {}),
          // Main is dirty by definition, and the task must start from the commit the changes were made on: no pull.
          ...(moveMain ? { moveMainChanges: true, skipSync: true } : {}),
        }
          : where === OPEN_TASK ? { taskId: chosenTask.id, ...(start ? { startIn: start.name } : {}) }
            : { worktreePath: chosenWorktree.path }),
        ...(explicitHost ? { host: explicitHost } : {}),
      },
      extras: extraRuns.map(entry => ({ ...assignment, requestId: preview ? previewId : newRequestId(), workflowId, input: entry.input,
        ...(explicitHost ? { host: explicitHost } : {}),
        newTask: { repositories: [entry.repository], ...(typedBase ? { baseBranch: typedBase } : {}) }, startIn: entry.repository })),
    };
  }

  const [previewId] = useState(newRequestId);
  const [checks,setChecks] = useState({});
  const [generation,setGeneration] = useState(0);
  const preview = !submission && draftValid ? draftSubmission({moveMain:!!moveOffer,preview:true}) : null;
  const keys = preview ? [preview.primary,...preview.extras].map(({files,...intent},i) =>
    JSON.stringify({...intent,project:projectName,...(i===0 && where===EXISTING_WORKTREE ? {worktreePath:candidate.path} : {}),
      ...(adaptiveRun && { attachments: identities.list })})) : [];
  const scopeKey = JSON.stringify(keys);
  useEffect(()=>{setChecks({});},[scopeKey]);
  const record = React.useCallback((key,result)=>setChecks(previous=>({...previous,[key]:result})),[]);
  const canStart = draftValid && (submission !== null || keys.every(key=>checks[key]));

  const handleStart = async ({ moveMain = false } = {}) => {
    if (!canStart || busy.current) return;
    if (submission === null && moveOffer && !moveMain) {
      setMovePrompt(true);
      return;
    }
    setMovePrompt(false);
    busy.current = true;
    let attempt = submission ?? draftSubmission({ moveMain });
    if(!submission) {
      [attempt.primary,...attempt.extras].forEach((request,index)=>{request.preflight=checks[keys[index]];});
    }
    setStarting(true);
    setStartFailure(null);
    try {
      if (where === EXISTING_WORKTREE && submission === null) {
        try {
          const made = await makeTaskFromWorktree({ project: projectName, worktreePath: candidate.path,
            ...(typedTitle ? { title: typedTitle } : {}),
            ...(explicitHost ? { host: explicitHost } : {}) });
          setAdoptedTask({ ...made, dirty: candidate.uncommittedCount > 0 });
          showToast({ type: 'success', message: `Task “${made.title}” made from ${candidate.name}` });
          attempt = { ...attempt, primary: { ...attempt.primary, taskId: made.id,
            ...(several ? { startIn: candidate.repository } : {}) } };
        } catch (failure) {
          const message = failureText(failure);
          setStartFailure(message);
          showToast({ type: 'error', message });
          return;
        }
      }
      if (attempt.primary) {
        try {
          requireStarted(await onStart(attempt.primary));
        } catch (failure) {
          if (failure?.status === 409 && failure?.code === 'sync_blocked' && !attempt.primary.skipSync) {
            setSyncConflict({
              conflict: { host: failure.host || selectedHost, message: failure.message, results: failure.results },
              attempt,
            });
            return;
          }
          const reserved = failure?.reservation;
          const failedReservation = reserved?.requestId === attempt.primary.requestId && reserved.provisioningState === 'failed'
            && typeof reserved.runId === 'string' && reserved.runId.length > 0;
          setReservation(failedReservation ? reserved : null);
          const definitive = failure?.status >= 400 && failure.status < 500 && failure.status !== 408 && !failedReservation;
          setSubmission(definitive ? null : attempt);
          if (definitive) setGeneration(n=>n+1);
          setStartFailure(failureText(failure));
          // The worktree is a task now: a retry or a corrected draft goes to that open task, never makes it again.
          if ((attempt.primary.taskId && adoptedTask?.id === attempt.primary.taskId) || where === EXISTING_WORKTREE) {
            choosePlace(OPEN_TASK);
            setTaskId(attempt.primary.taskId);
          }
          showToast({ type: 'error', message: failureText(failure) });
          return;
        }
        setReservation(null);
      }
      const remaining = [];
      const errors = [];
      for (const extra of attempt.extras) {
        try {
          requireStarted(await onStart(extra, { follow: false }));
        } catch (failure) {
          remaining.push(extra);
          errors.push(`${extra.startIn}: ${failureText(failure)}`);
        }
      }
      if (remaining.length > 0) {
        setSubmission({ primary: null, extras: remaining });
        setStartFailure(errors.join(' '));
      } else {
        setSubmission(null);
        onClose();
      }
    } finally {
      busy.current = false;
      setStarting(false);
    }
  };

  const closeReservation = async () => {
    if (!reservation || busy.current) return;
    busy.current = true;
    setStarting(true);
    try {
      const closed = await cleanupRun(reservation.runId);
      if (closed?.provisioningState !== 'closed' || closed.runId !== reservation.runId) throw new Error('The server did not confirm that the start was closed.');
      setSubmission(null);
      setReservation(null);
      setStartFailure(closed.worktree?.state === 'removal_blocked' ? closed.worktree.detail : null);
    } catch (failure) {
      setStartFailure(failureText(failure));
    } finally {
      busy.current = false;
      setStarting(false);
    }
  };

  const inputHint = selectedWorkflow?.progressFile?.includes('{input}')
    ? `Paste a todo or spec path from this project, or enter the part that replaces {input} in ${selectedWorkflow.progressFile}.`
    : 'A description of the work, or the path of a file its steps should work from.';
  const ready = !loading && !error;
  // The context lasts only while its worktree, or that task, is still where the run would go.
  const continuingHere = !inputEdited.current && continuation && (
    (where === EXISTING_WORKTREE && candidate?.path === continuation.path)
    || (where === OPEN_TASK && chosenTask?.worktrees?.some(worktree => worktree.worktreePath === continuation.path))
  ) ? continuation : null;
  const continuingSuggestion = continuingHere?.status === 'ready' ? workflowTodo ?? continuingHere.suggestions[0] ?? null : null;
  const suggestionInUse = continuingSuggestion && continuingSuggestion.workflowId === workflowId && continuingSuggestion.input === input;
  const continuationSubtitle = continuingHere
    ? `Continue in ${continuingHere.label}${continuingHere.detail ? ` · ${continuingHere.detail}` : ''}`
    : undefined;
  const continuationNote = continuingSuggestion
    ? `Found ${continuingSuggestion.progressFile}${continuingSuggestion.progress
      ? ` — ${continuingSuggestion.progress.tasksDone} of ${continuingSuggestion.progress.tasksTotal} tasks done${continuingSuggestion.progress.phase
        ? `; next is ${formatPhasePosition(continuingSuggestion.progress.phase, continuingSuggestion.progress.phaseCount)}${continuingSuggestion.progress.phase.title ? `: ${continuingSuggestion.progress.phase.title}` : ''}`
        : '; every task is ticked'}`
      : ''}.`
    : null;

  const noTeam = compatibleTeams.length === 0 && activeNodes.length > 0 && (
    <Note tone="warning">
      {teams.length === 0
        ? requiredRoles.length ? `Create a team in Settings → Workflows covering: ${requiredRoles.join(', ')}.` : 'Create a team in Settings → Workflows.'
        : `No team covers all required roles (${requiredRoles.join(', ')}). Update a team in Settings → Workflows${adaptiveRun ? '' : ', or disable steps you do not need'}.`}
    </Note>
  );
  return (
    <Dialog title="Run workflow" subtitle={continuationSubtitle} closeLabel="Close run workflow" onClose={onClose} busy={starting || creatingBranch || Boolean(submission?.primary)}
      footer={ready && <>
        <Button onClick={onClose} disabled={starting || creatingBranch || Boolean(submission?.primary)}>{submission && !submission.primary ? 'Done' : 'Cancel'}</Button>
        {reservation && <Button onClick={closeReservation} disabled={starting}>Close failed start</Button>}
        <Button variant="primary" onClick={() => handleStart()} disabled={!canStart}>{starting ? 'Starting…' : submission?.primary ? 'Retry start' : submission ? 'Retry remaining runs' : 'Start'}</Button>
      </>}>
      {loading && <span className="ui-field-hint" role="status">Loading…</span>}
      {error && <Note tone="danger" role="alert">{error}</Note>}
      {startFailure && <Note tone="danger" role="alert">{startFailure}</Note>}
      {ready && continuingHere?.status === 'loading' && <span className="ui-field-hint" role="status">Looking for a todo in this worktree…</span>}
      {ready && continuingHere?.status === 'failed' && <Note tone="warning">{`Could not look for a todo in this worktree: ${continuingHere.error} Choose a workflow and enter the input.`}</Note>}
      {ready && continuingHere?.status === 'ready' && !continuingSuggestion && <span className="ui-field-hint">No todo for a workflow that reads a Progress file was found in this worktree. Choose a workflow and enter its input.</span>}
      {ready && continuationNote && <Note>{`${continuationNote}${suggestionInUse ? ` ${continuingSuggestion.workflowName} and its input are filled in.` : ''}`}</Note>}

      {ready && (
        <fieldset className="workflow-launch-fields" disabled={locked} aria-busy={starting} aria-label="Workflow launch settings">
          {locations.length > 1 && (
            <Field label="Host" hint="Which host runs this workflow and holds its worktree.">
              <Select label="Host" value={selectedHost} onChange={next => {
                setSelectedHost(next);
                setAdoptedTask(null);
                setManualLocation(false);
                setPlace(null);
                setCandidatePath(null);
                setContinuation(null);
                setBranchError(null);
                setStartChoice(null);
                setTaskId(null);
              }}>
                {locations.map(loc => (
                  <option key={loc.host} value={loc.host}>{loc.host === 'local' ? 'local (This Mac)' : loc.host} — {loc.path}</option>
                ))}
              </Select>
            </Field>
          )}
          <Field label="Workflow"
            action={<Button variant="link" onClick={() => { onClose(); openWorkflowBuilder(); }}>Edit workflows…</Button>}
            hint={selectedWorkflow?.description || null}>
            <Select label="Workflow" value={workflowId} onChange={id => {
              workflowEdited.current = true;
              setManualLocation(false);
              setWorkflowId(id);
              setPhasesChoice(null);
              setOverrides({});
              setStepEnabledOverrides({});
              setVerificationRoles({});
            }}>
              {workflowId === '' && <option value="">Choose a workflow</option>}
              {workflows.map(workflow => (
                <option key={workflow.id} value={workflow.id}>{workflow.kind && workflow.kind !== 'other' ? `${workflow.name} — ${WORKFLOW_KIND_LABELS[workflow.kind]}` : workflow.name}</option>
              ))}
            </Select>
          </Field>

          {selectedWorkflow && !adaptiveRun && <Field label="Team"
            hint={requiredRoles.length > 0 ? `Required roles: ${requiredRoles.join(', ')}` : null}>
            <Select label="Team" value={team?.id ?? ''} onChange={id => { setTeamId(id); setOverrides({}); }} disabled={compatibleTeams.length === 0}>
              {compatibleTeams.length === 0 && <option value="">No compatible team</option>}
              {teams.map(item => {
                const missingForTeam = teamMissing.get(item.id) ?? [];
                const incompatible = missingForTeam.length > 0;
                return <option key={item.id} value={item.id} disabled={incompatible}>
                  {incompatible ? `${item.name} — missing: ${missingForTeam.join(', ')}` : item.name}
                </option>;
              })}
            </Select>
            {noTeam}
          </Field>}
          {selectedWorkflow && <div className="ui-field">
            {offerChoice && <label className="pipeline-hint">
              <input type="checkbox" checked={!optOut} disabled={locked} onChange={event => setOptOut(!event.target.checked)} />
              {' '}{development.toggleLabel}
            </label>}
            {offerProfiles && <Field label="Who builds it?"
              hint={`${development.profileLabel} for ${assignedSteps.map(node => node.name).join(', ')}, for this run only, also when it is resumed.`}>
              <Select label="Who builds it?" value={profileChoice ?? savedDevelopment.profile ?? ''}
                onChange={name => setProfileChoice(name === savedDevelopment.profile ? null : name)}>
                {savedDevelopment.profile === null && <option value="" disabled>Choose a profile</option>}
                {developmentProfiles.map(item => <option key={item.name} value={item.name} disabled={item.problem !== null}>
                  {`${item.name}${item.name === savedDevelopment.profile ? ' (default)' : ''}${item.problem === null ? `: ${item.agents.join(', ')}`
                    : adaptiveRun && item.staffing !== 'self' ? ' — you choose its line-up' : ' — fewer than two agents'}`}
                </option>)}
              </Select>
            </Field>}
            {assignedSteps.length > 0 && usedProfile && <StarterWarnings profile={usedProfile.name} />}
            {checkedNode && <Field label="Who checks it?" hint={`One agent that did not build it reviews and tests the work in ${checkedNode.name}.`}>
              <Select label="Who checks it?" value={overrides[checkedNode.name]?.agentId ?? ''} disabled={!team} onChange={value => assignAgent(checkedNode, value)}>
                <option value="">{defaultChecker ? `${[defaultChecker.name, checkedMember.effort].filter(Boolean).join(' · ')} (default)` : 'No tester'}</option>
                {agents.map(agent => <option key={agent.id} value={agent.id} disabled={Boolean(development?.launcherIds?.includes(agent.id))}>{agent.name}</option>)}
              </Select>
              {effortOf(checkedNode)}
              {noTeam}
            </Field>}
            {offerChecks && <Field label="Check after every … phases" hint="1 for critical work, 3 for normal, more for low risk. A change here is for this run only."
              error={phasesValid ? null : `Use a whole number from 1 to ${MAX_PHASES_PER_CHECK}`}>
              <TextInput type="number" min={1} max={MAX_PHASES_PER_CHECK} step="1" inputMode="numeric" label="Check after every … phases" value={everyPhases} disabled={locked}
                invalid={!phasesValid} onChange={value => setPhasesChoice({ workflowId, value })} />
            </Field>}
            {selfChecked && !needsReplacement.includes(pacedNode) && <Note>{SELF_CHECKED_NOTE}</Note>}
            {plannedSteps?.shape === 'each_phase' && <Note>{CHECKED_EACH_PHASE}.</Note>}
            {needsReplacement.length > 0 && <Note tone="warning">Choose another agent or team for {needsReplacement.map(node => node.name).join(', ')}.</Note>}
            {assignedSteps.length > 0 && (!offerProfiles || development.problem) && <Note tone={development.problem ? 'warning' : undefined}>
              {`${assignedSteps.map(node => node.name).join(', ')} — ${development.problem ?? development.label}`}
            </Note>}
            {!adaptiveRun && capabilities.closureCapability === 'delivery-v1' && capabilities.steps.map((step, index) => {
              const checks = step.reviewCapability === 'combined' ? 'independent review and adverse tests'
                : step.reviewCapability ? 'independent review' : step.testCapability ? 'adverse tests'
                : step.commitCapability ? 'recheck evidence before commit' : null;
              return checks && <Note key={index}>{activeNodes[index].name} — {checks}{step.suiteCapability && ', suites for all changed repositories'}</Note>;
            })}
            {activeNodes.length > 0 && <div role="note" aria-label="When this run needs you" className="run-owner-stops">{ownerStopsText(ownerStops(activeNodes, capabilities, selectedWorkflow.agentsDecide))}</div>}
            {capabilities.closureCapability === 'report-v1' && <Note>Read-only review and report. No product verdict.</Note>}
            {capabilities.closureCapability === 'planning-v1' && <Note>Documentation only. No product verdict.</Note>}
            {!adaptiveRun && <details key={workflowId + (team?.id ?? '')}>
              <summary>Step assignments</summary>
              {nodes.map(node => {
                const member = teamMemberForRole(team, node.role);
                const inherited = agentById.get(member?.agentId);
                const enabled = isStepEnabled(node);
                return <Field key={node.name} label={node.role ? `${node.name} · ${node.role}` : node.name}
                  action={<label style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 12 }}>
                    <input type="checkbox" aria-label={`Run ${node.name}`} checked={enabled} disabled={adaptiveRun} onChange={event => {
                      const checked = event.target.checked;
                      setStepEnabledOverrides(current => {
                        const next = { ...current, [node.name]: checked };
                        if (checked === (node.enabled !== false)) delete next[node.name];
                        return next;
                      });
                    }} />
                    <span>{enabled ? 'Enabled' : 'Disabled'}</span>
                  </label>}>
                  {enabled && canMapVerification(node) && <Select label={`${node.name} verification role`}
                    value={Object.hasOwn(mapped,node.name) ? mapped[node.name] : ''}
                    onChange={value => setVerificationRoles(previous => {
                      const next = {...previous, [node.name]:value};
                      if (!value) delete next[node.name];
                      return next;
                    })}>
                    <option value="">No verification role</option>
                    {(!reviewer || reviewer === node) && <option value="review-v1">Independent review</option>}
                    <option value="commit-v1">Commit</option>
                  </Select>}
                  {managed.includes(node.name) ? <span className="pipeline-hint">{development.label ?? 'Check development settings'}</span> :
                  <Select label={`${node.name} agent`} disabled={!enabled || !team} value={overrides[node.name]?.agentId ?? ''} onChange={value => assignAgent(node, value)}>
                    <option value="">{inherited ? `Use ${[inherited.name, member.effort].filter(Boolean).join(' · ')}` : 'Select a compatible team first'}</option>
                    {agents.map(agent => <option key={agent.id} value={agent.id} disabled={excluded(node, agent.id)}>{agent.name}</option>)}
                  </Select>}
                  {/* A step left to its team runs at the team's effort, named in the agent option, so it has no picker of its own. */}
                  {effortOf(node)}
                </Field>;
              })}
            </details>}
            {missingVerificationLoop && <Note tone="warning">Keep a verification loop enabled for this workflow.</Note>}
            {activeNodes.length === 0 && <Note tone="warning">Keep at least one step enabled for this run.</Note>}
            {brokenLoop && <Note tone="warning">{`${brokenLoop.name} loops back to ${brokenLoop.repeat.to}, which is disabled.`}</Note>}
            {team && missing.length > 0 && <Note tone="warning">Choose an agent for {missing.map(node => node.name).join(', ')}.</Note>}
          </div>}

          <Field label={inputRequired ? 'What is this run about? (required)' : 'What is this run about?'} hint={inputHint} error={inputError}>
            {pathInput && !/[\r\n]/.test(rawInput)
              ? <TextInput label="Input" value={rawInput} onChange={editInput} maxLength={4096} disabled={locked} required={inputRequired} invalid={Boolean(inputError)} placeholder="e.g. docs/todos/replies.md" />
              : <TextArea label="Input" value={rawInput} onChange={editInput} maxLength={4096} rows={6} disabled={locked} required={inputRequired} invalid={Boolean(inputError)} placeholder="Describe what the workflow should do" />}
          </Field>
          <WorkflowAttachments entries={attachments} onChange={setAttachments} onChecking={setCheckingFiles} disabled={locked} primaryOnly={extraRuns.length > 0} />
          {identities.error && <Note tone="danger" role="alert">{identities.error}</Note>}

          {listable && (
            <Field label="Where to work">
              <SegmentedControl label="Where to work" value={where} onChange={choosePlace} options={[
                { value: NEW_TASK, label: 'New task' },
                { value: OPEN_TASK, label: 'Open task', disabled: projectTasks.length === 0, title: projectTasks.length === 0 ? 'This project has no open tasks' : undefined },
                ...(candidates.length || taskLocations.length ? [{ value: EXISTING_WORKTREE, label: 'Worktree' }] : []),
                { value: MAIN, label: 'Main', disabled: !home?.selectable && !several, title: home?.reason?.message },
              ]} />
              {pending && <span className="ui-field-hint" role="status">Looking for this todo…</span>}
              {needsChoice && <Note role="status">{matches.length} locations contain this todo. Choose where to run.</Note>}
              {matches.length > 0 && <span className="ui-field-hint workflow-match-file">{matches[0].progressFile}</span>}
              {locationsFound.filter(item => item.place !== EXISTING_WORKTREE && (needsChoice || !manualLocation && item.place === MAIN)).map(item => (
                <Button key={item.path} variant="link" onClick={() => chooseLocation(item)}
                  disabled={item.task ? !worktreeOf(item.task, item.repository)?.selectable : !home?.selectable && !several}
                  aria-label={item.task ? `Use task ${item.task.title}` : `Use Main in ${item.path}`}>
                  {item.task ? item.task.title : 'Main'} · {item.path}
                </Button>
              ))}
              {where === OPEN_TASK && matches.length > 0 && !needsChoice && <span className="ui-field-hint workflow-match-file">{selectedFilePath}</span>}
              {mismatched && <Note tone="warning">This worktree does not contain the selected todo path. Choose a matching location or change the input.</Note>}
              {where === NEW_TASK && <TaskTitleInput value={title} onChange={setTitle} optional />}
              {where === NEW_TASK && <>
                <span aria-hidden="true" style={{ fontSize: 12, fontWeight: 600, color: 'var(--text-secondary)' }}>Base branch</span>
                <TextInput label="Base branch" value={baseBranch} onChange={setBaseBranch} maxLength={200} disabled={locked} invalid={Boolean(baseError)}
                  placeholder={defaultBaseBranch ? `${defaultBaseBranch} (the default)` : preflight?.branch ? `${preflight.branch} (the branch Main is on)` : 'The branch Main is on'} />
                {baseError
                  ? <span className="ui-field-error" role="alert">{baseError}</span>
                  : <span className="ui-field-hint">The task is cut from this branch&apos;s latest local commit and merges back into it. Main is not switched.</span>}
              </>}
              {where === EXISTING_WORKTREE && <>
                <WorktreeCandidatePicker taskLocations={taskLocations.map(({ task, part }) => {
                  const tree = worktreeOf(task, part.repository);
                  return {
                    path: part.worktreePath, repository: part.repository, branch: part.branch,
                    label: placeLabel(task.title, tree), selectable: tree?.selectable === true,
                    choose: () => chooseLocation({ place: OPEN_TASK, task, repository: part.repository }),
                  };
                })} candidates={candidates} value={candidate?.path ?? ''} matches={matches}
                  onChange={path => chooseLocation({ place: EXISTING_WORKTREE, path })} disabled={locked || pending}
                  creatingBranch={creatingBranch} branchError={branchError} onCreateBranch={createBranch}
                  {...workflowFileNames(matches[0]?.progressFile, typedTitle, candidate?.path)} />
                {candidate && <TaskTitleInput value={title} onChange={setTitle} optional placeholder={candidate?.branch ? candidate.branch.split('/').at(-1).replace(/[-_]/g, ' ').slice(0, TASK_TITLE_MAX) : 'Task title'} />}
              </>}
              {where === OPEN_TASK && (
                <Select label="Task" value={chosenTask.id} onChange={next => { choosePlace(OPEN_TASK); setTaskId(next); setStartChoice(null); }}>
                  {projectTasks.map(task => (
                    <option key={task.id} value={task.id} disabled={!takesRun(task)}>{placeLabel(task.title, task === chosenTask ? chosenWorktree : worktreeOf(task))}</option>
                  ))}
                </Select>
              )}
              {startOptions.length > 0 && start && (
                <>
                  <span aria-hidden="true" style={{ fontSize: 12, fontWeight: 600, color: 'var(--text-secondary)' }}>Start in</span>
                  <Select label="Start in" value={start.name} onChange={repository => chooseLocation({ place: where, task: chosenTask, repository })}>
                    {startOptions.map(option => <option key={option.name} value={option.name} disabled={!option.usable}>{option.label}</option>)}
                  </Select>
                </>
              )}
              {where === NEW_TASK && several && start && (
                <TaskRepositories repositories={projectRepositories} ticked={included} startsIn={start.name} disabled={starting}
                  onToggle={name => setIncluded((current) => { const next = new Set(current); if (next.has(name)) next.delete(name); else next.add(name); return next; })} />
              )}
              {otherTodos.map(entry => (
                <React.Fragment key={entry.repository}>
                  <label style={{ display: 'flex', alignItems: 'baseline', gap: 8, fontSize: 13, color: startable(entry) ? 'var(--text-primary)' : 'var(--text-muted)' }}>
                    <input type="checkbox" aria-label={`Also start a run in ${entry.repository} with ${entry.todo}`} checked={startable(entry) && extras.has(entry.repository)} disabled={!startable(entry)}
                      onChange={() => setExtras((current) => { const next = new Set(current); if (next.has(entry.repository)) next.delete(entry.repository); else next.add(entry.repository); return next; })} />
                    <span>{`Also start a run in ${entry.repository} with ${entry.todo}`}</span>
                  </label>
                  {!startable(entry) && <span className="ui-field-hint">{whyNot(entry)}</span>}
                </React.Fragment>
              ))}
              {moveOffer && <Note tone="warning">{`${plan.progressFile} is not committed in ${moveOffer.repository}: it is only in Main's uncommitted files. Start will offer to move them into the new task.`}</Note>}
              {where === NEW_TASK && plan?.repositories && <span className="ui-field-hint">{`From the Repositories line of ${plan.progressFile}.`}</span>}
              {where === NEW_TASK && plan && plan.repositories === null && plan.problem === null && plan.foundIn !== null && <span className="ui-field-hint">{`${plan.progressFile} is in ${plan.foundIn}.`}</span>}
              {where === NEW_TASK && plan?.problem && <Note tone="warning">{`The Repositories line of ${plan.progressFile} was not used: ${plan.problem}`}</Note>}
              {where === NEW_TASK && planFailure && <Note tone="warning">{`The todo could not be looked up: ${planFailure}`}</Note>}
              {unlistedMinor.map(entry => <Note key={entry.repository} tone="warning">{`The todo names ${entry.repository}, which is not one of this project's repositories.`}</Note>)}
              <Note>
                {where === NEW_TASK && !several && <span>The task gets its own copy of the project{effectiveBase ? ` from ${effectiveBase}` : ''}, prepared by a Setup step, so other work can carry on beside it.</span>}
                {where === NEW_TASK && several && <span>{`A Setup step prepares each copy${typedBase || defaultBaseBranch ? `, each cut from ${typedBase || defaultBaseBranch}` : ''}, and the run starts in the repository chosen under Start in.`}</span>}
                {where === OPEN_TASK && <span>Runs in this task as it is, with no Setup step.</span>}
                {where === EXISTING_WORKTREE && candidate && <span>Makes this worktree a task, keeping its uncommitted files, then runs in it with no Setup step.</span>}
                {where === MAIN && !mainElsewhere && <span>Runs directly in Main, with no copy of its own and no Setup step.</span>}
                {mainElsewhere && <span>{`Runs directly in the checkout of ${start.name}, with no copy of its own and no Setup step. It changes that repository only.`}</span>}
              </Note>
              {where === NEW_TASK && preflight?.dirty && !moveOffer && <Note tone="warning">Uncommitted changes in Main will not be in the task.</Note>}
              {where !== NEW_TASK && chosenWorktree?.dirty && <Note tone="warning">There are uncommitted changes here.</Note>}
              {where === OPEN_TASK && chosenWorktree && !chosenWorktree.selectable && chosenWorktree.reason && <Note tone="warning">{chosenWorktree.reason.message}</Note>}
            </Field>
          )}

          {keys.map((key,i)=><div key={JSON.stringify([scopeKey,generation,i])}>
            {keys.length>1 && <strong>{JSON.parse(key).startIn}</strong>}
            <DependencyPreview intentKey={key} onResult={record}/>
          </div>)}
          {reasons.length > 0 && (
            <Note tone="danger" role="alert">
              {reasons.map(reason => <span key={reason.code || reason.message}>{reason.message}</span>)}
            </Note>
          )}
        </fieldset>
      )}
      {movePrompt && moveOffer && (
        <Dialog title="Move Main's changes into the new task?" closeLabel="Close without moving" onClose={() => setMovePrompt(false)}
          subtitle={`${plan.progressFile} is only in Main's uncommitted files in ${moveOffer.repository}. Moving takes every uncommitted change there into the new task, as its first commit, and leaves Main clean. Nothing is pulled first, and files Git ignores stay in Main.`}
          footer={<>
            <Button onClick={() => setMovePrompt(false)}>Keep them in Main</Button>
            <Button variant="primary" onClick={() => handleStart({ moveMain: true })}>Move and start</Button>
          </>}>
          <ul style={{ margin: 0, paddingLeft: 18, fontFamily: 'var(--font-mono)', fontSize: 12, color: 'var(--text-secondary)' }}>
            {moveOffer.paths.map(file => <li key={file}>{file}</li>)}
            {moveOffer.more > 0 && <li>{`and ${moveOffer.more} more`}</li>}
          </ul>
        </Dialog>
      )}
      {syncConflict && (
        <SyncConflictDialog
          conflict={syncConflict.conflict}
          actionLabel="start this workflow"
          busy={syncProceeding}
          onCancel={() => setSyncConflict(null)}
          onProceed={async () => {
            const pendingAttempt = syncConflict.attempt;
            setSyncProceeding(true);
            try {
              const retried = { ...pendingAttempt.primary, requestId: newRequestId(), skipSync: true };
              setSyncConflict(null);
              requireStarted(await onStart(retried));
              onClose();
            } catch (failure) {
              setStartFailure(failureText(failure));
              showToast({ type: 'error', message: failureText(failure) });
            } finally {
              setSyncProceeding(false);
            }
          }}
        />
      )}
    </Dialog>
  );
}
