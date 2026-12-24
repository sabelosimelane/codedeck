// Whether a saved agent may decide for a driver, for a Start and for the saved defaults alike.
import { effortError, parseDriverPreset, textError } from '../../shared/terminal-driver.mjs';
import { secretError } from './redaction.js';

/** The faults of a chosen agent and effort. Pass effort null when it was already refused. */
export function decisionAgentErrors(agentStore, { agentId, effort }) {
  const agent = agentStore.get(agentId);
  const preset = agent === null ? null : parseDriverPreset(agent.launchCommand);
  if (preset === null) return [{ field: 'agentId', message: 'Choose a saved Claude Code or Codex preset' }];
  // The name is copied into the record and its messages.
  if (textError('agentName', agent.name) !== null || secretError(agent.name) !== null) {
    return [{ field: 'agentId', message: 'Rename this agent: its name holds a secret or a control character' }];
  }
  const message = effortError(preset.provider, effort);
  return message === null ? [] : [{ field: 'effort', message }];
}
