// Whether a task driver Start may go ahead.
import {
  driverChoiceError, getDriverWorkflow, taskDriverStartErrors, workerEffortError, workerLaunch,
} from '../../shared/driver-workflows.mjs';
import { LOCAL_HOST } from '../project-config.js';
import { secretError } from '../terminal-driver/redaction.js';

export class TaskDriverRequestError extends Error {
  constructor(errors) {
    super('One or more fields failed validation.');
    this.name = 'TaskDriverRequestError';
    this.errors = errors;
  }
}

const CONFLICTS = Object.freeze({
  already_driven: 'This task already has a driver',
  remote: 'Remote tasks cannot be driven',
  finished: 'This task is finished',
  missing_worktree: "This task's files are no longer on disk",
  pipeline: 'A workflow run already owns this task',
  agent_changed: 'A saved agent changed. Choose it again',
});

export class TaskDriverConflictError extends Error {
  constructor(code) {
    super(CONFLICTS[code]);
    this.name = 'TaskDriverConflictError';
    this.code = code;
  }
}

const OPEN = new Set(['active', 'pr_open']);

function snapshotRole(agentStore, role, choice, { decisionMaker }) {
  const agent = agentStore.get(choice.agentId);
  if (agent === null) return { error: { field: `${role}.agentId`, message: 'Choose an existing agent' } };
  if (agent.revision !== choice.agentRevision) throw new TaskDriverConflictError('agent_changed');
  if (decisionMaker) {
    const problem = driverChoiceError(agent, choice.effort);
    if (problem) return { error: { field: `${role}.agentId`, message: problem } };
    return { value: { agentId: agent.id, agentName: agent.name, agentRevision: agent.revision, effort: choice.effort } };
  }
  const effortProblem = workerEffortError(agent, choice.effort);
  if (effortProblem) return { error: { field: `${role}.effort`, message: effortProblem } };
  const launch = workerLaunch(agent, choice.effort);
  if (launch.errors.length > 0 || typeof launch.command !== 'string') {
    return { error: { field: `${role}.effort`, message: launch.errors[0]?.message ?? 'This agent cannot be launched at that effort' } };
  }
  return {
    value: {
      agentId: agent.id, agentName: agent.name, agentRevision: agent.revision, effort: choice.effort, launchCommand: launch.command,
    },
  };
}

export function createTaskDriverStartRules({ agentStore, taskStore, runStore, pathExists, store, promptCap }) {
  for (const [name, value] of Object.entries({ agentStore, taskStore, runStore, pathExists, store, promptCap })) {
    if (value === undefined || value === null) throw new Error(`task driver start rules: ${name} is required`);
  }

  return {
    async admit(body) {
      const errors = taskDriverStartErrors(body);
      if (errors.length > 0) throw new TaskDriverRequestError(errors);
      const secret = secretError(body.objective);
      if (secret) throw new TaskDriverRequestError([{ field: 'objective', message: secret }]);

      const workflow = getDriverWorkflow(body.workflowId);
      if (workflow === null) throw new TaskDriverRequestError([{ field: 'workflowId', message: 'Choose Defect fix' }]);

      const task = taskStore.get(body.taskId);
      if (task === null) throw new TaskDriverRequestError([{ field: 'taskId', message: 'Choose an open task' }]);
      if (!OPEN.has(task.state)) throw new TaskDriverConflictError('finished');
      if ((task.host ?? LOCAL_HOST) !== LOCAL_HOST) throw new TaskDriverConflictError('remote');
      if (store.listDriving().some(driver => driver.taskId === task.id)) throw new TaskDriverConflictError('already_driven');
      if (runStore.list().some(run => run.taskId === task.id && run.status !== 'complete')) throw new TaskDriverConflictError('pipeline');

      const worktree = task.worktrees.find(entry => OPEN.has(entry.state)) ?? null;
      if (worktree === null) throw new TaskDriverConflictError('finished');
      const exists = await pathExists(worktree.worktreePath);
      if (exists !== true) throw new TaskDriverConflictError('missing_worktree');

      const fieldErrors = [];
      const driver = snapshotRole(agentStore, 'driver', body.driver, { decisionMaker: true });
      if (driver.error) fieldErrors.push(driver.error);
      const workers = {};
      for (const role of ['investigator', 'fixer', 'reviewer']) {
        const snapped = snapshotRole(agentStore, role, body[role], { decisionMaker: false });
        if (snapped.error) fieldErrors.push(snapped.error);
        else workers[role] = snapped.value;
      }
      if (fieldErrors.length > 0) throw new TaskDriverRequestError(fieldErrors);

      return {
        taskId: task.id,
        project: task.project,
        worktreePath: worktree.worktreePath,
        workflowId: workflow.id,
        objective: body.objective.trim(),
        outline: workflow.outline,
        driver: driver.value,
        ...workers,
        promptCap: promptCap(),
      };
    },
  };
}
