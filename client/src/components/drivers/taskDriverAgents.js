// Saved agents a Defect fix worker may use: any launchable agent, at an effort its CLI accepts.
import { AGENT_PRESETS, launchCommandEfforts, parseLaunchCommand } from '../../../../shared/agent-presets.mjs';
import { listAgents } from '../../utils/pipelinesApi.js';
import { parseAgent } from '../../utils/pipelineRecords.js';

export async function readWorkerAgents({ signal } = {}) {
  const records = (await listAgents({ signal })).map(parseAgent);
  return records.map(({ id, name, revision, launchCommand }) => {
    const selection = parseLaunchCommand(launchCommand);
    return {
      id, name, revision, launchCommand,
      provider: selection?.provider ?? null,
      model: selection?.model ?? '',
      efforts: launchCommandEfforts(launchCommand),
    };
  }).sort((a, b) => a.name.localeCompare(b.name));
}

export function workerLabel(agent) {
  if (agent.provider === null) return `${agent.name} — custom command`;
  const provider = AGENT_PRESETS.find(entry => entry.id === agent.provider).label;
  return `${agent.name} — ${provider} · ${agent.model || 'CLI default'}`;
}

export function workerChoiceFault(agents, { agentId, effort }) {
  if (agentId === '') return null;
  const agent = agents.find(entry => entry.id === agentId);
  if (agent === undefined) return { code: 'missing', name: null };
  if (effort === null) return null;
  if (agent.efforts.length === 0) return { code: 'effort', name: agent.name };
  return agent.efforts.includes(effort) ? null : { code: 'effort', name: agent.name };
}
