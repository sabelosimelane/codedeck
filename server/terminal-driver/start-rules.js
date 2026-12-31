// Whether a Start may go ahead: first what it says, then what stands in its way, in a fixed order.
import { normalizeText, parseDriverPreset, startErrors } from '../../shared/terminal-driver.mjs';
import { findAgentProfilesByCommand } from '../agent-profiles/index.js';
import { isOpenRun } from '../pipelines/run-worktree-hold.js';
import { LOCAL_HOST } from '../project-config.js';
import { decisionAgentErrors } from './decision-agent.js';
import { secretError } from './redaction.js';
import { driverTarget } from './targets.js';

export class DriverRequestError extends Error {
  constructor(errors) {
    super('One or more fields failed validation.');
    this.name = 'DriverRequestError';
    this.errors = errors;
  }
}

const CONFLICTS = Object.freeze({
  already_driven: 'This terminal is already driven',
  remote: 'Remote terminals cannot be driven',
  workflow: 'A workflow owns this terminal',
  task_driver: 'A task driver owns this terminal',
  closing: 'This terminal is closing',
  no_agent: 'No verified agent prompt is available',
  terminal_changed: 'The terminal changed. Reopen Driver',
  agent_changed: 'The saved agent changed. Choose it again',
  cap_changed: 'The prompt limit changed. Review it again',
});

export class DriverConflictError extends Error {
  constructor(code) {
    super(CONFLICTS[code]);
    this.name = 'DriverConflictError';
    this.code = code;
  }
}

/** A run keeps the terminals of its steps, earlier ones included, for as long as it is open. */
export function workflowOwns(runs, sessionId) {
  return runs.filter(isOpenRun).some(run => run.steps.some(step => {
    if (!Array.isArray(step.priorSessionIds)) throw new Error('terminal driver: a run step must list its priorSessionIds');
    return step.sessionId === sessionId || step.priorSessionIds.includes(sessionId);
  }));
}

export function createStartRules({ agentStore, settingsStore, runStore, isClosing, hasInputReader, ownedByTaskDriver = () => false }) {
  const required = { agentStore: agentStore?.get, settingsStore: settingsStore?.get, runStore: runStore?.list, isClosing, hasInputReader, ownedByTaskDriver };
  for (const [name, method] of Object.entries(required)) {
    if (typeof method !== 'function') throw new Error(`terminal driver start rules: ${name} is required`);
  }

  /**
   * True when the foreground command itself names one agent, the screen agrees and its input can be
   * read. A screen alone proves nothing: an agent that ended can leave its screen behind.
   */
  function runsVerifiedAgent({ incarnationId, paneId, dead, foregroundCommand, agentCli }) {
    if (incarnationId === null || paneId === null || dead || foregroundCommand === null || agentCli === null) return false;
    const named = findAgentProfilesByCommand(foregroundCommand);
    return named.length === 1 && named[0].id === agentCli && hasInputReader(agentCli);
  }

  return {
    /** The request in canonical form, or a DriverRequestError with every bad field. */
    parse(body) {
      const errors = startErrors(body);
      const failed = new Set(errors.map(error => error.field));
      if (failed.has('body')) throw new DriverRequestError(errors);
      const objective = failed.has('objective') ? null : normalizeText('objective', body.objective).value;
      if (objective !== null) {
        const message = secretError(objective);
        if (message !== null) errors.push({ field: 'objective', message });
      }
      if (!failed.has('agentId')) errors.push(...decisionAgentErrors(agentStore, { agentId: body.agentId, effort: failed.has('effort') ? null : body.effort }));
      if (errors.length > 0) throw new DriverRequestError(errors);
      const { sessionId, agentId, effort, agentRevision, promptCap, target } = body;
      return { sessionId, objective, agentId, effort, agentRevision, promptCap, target };
    },

    /**
     * What to store for this request and reading, or the first DriverConflictError. It waits for
     * nothing, so it can run inside the transaction that inserts the driver.
     */
    snapshot(request, facts, { isDriven }) {
      const { sessionId } = request;
      const agent = agentStore.get(request.agentId);
      const conflicts = [
        ['already_driven', () => isDriven(sessionId)],
        ['remote', () => facts.host !== LOCAL_HOST],
        ['workflow', () => workflowOwns(runStore.list(), sessionId)],
        ['task_driver', () => ownedByTaskDriver(sessionId)],
        ['closing', () => isClosing(sessionId)],
        ['no_agent', () => !runsVerifiedAgent(facts)],
        ['terminal_changed', () => driverTarget(facts) !== request.target],
        ['agent_changed', () => agent === null || agent.revision !== request.agentRevision || parseDriverPreset(agent.launchCommand) === null],
        ['cap_changed', () => settingsStore.get().promptCap !== request.promptCap],
      ];
      for (const [code, applies] of conflicts) if (applies()) throw new DriverConflictError(code);
      return {
        sessionId, incarnationId: facts.incarnationId, paneId: facts.paneId, agentCli: facts.agentCli, objective: request.objective,
        agentId: request.agentId, agentName: agent.name, agentRevision: request.agentRevision, effort: request.effort, promptCap: request.promptCap,
      };
    },
  };
}
