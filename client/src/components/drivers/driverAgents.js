// Which saved agents may decide for a terminal driver, and what is wrong with a stored choice of one.
import { AGENT_PRESETS } from '../../../../shared/agent-presets.mjs';
import { driverEfforts, parseDriverPreset } from '../../../../shared/terminal-driver.mjs';
import { listAgents } from '../../utils/pipelinesApi.js';
import { parseAgent } from '../../utils/pipelineRecords.js';

/** Every saved agent, checked. `preset` is null for one that cannot drive. */
export async function readAgents({ signal } = {}) {
  const records = (await listAgents({ signal })).map(parseAgent);
  return records.map(({ id, name, revision, launchCommand }) => ({ id, name, revision, preset: parseDriverPreset(launchCommand) }));
}

export const eligibleAgents = agents => agents.filter(agent => agent.preset !== null).sort((a, b) => a.name.localeCompare(b.name));

export function agentLabel({ name, preset }) {
  const provider = AGENT_PRESETS.find(entry => entry.id === preset.provider).label;
  return `${name} — ${provider} · ${preset.model || 'CLI default'}`;
}
export const agentEfforts = agent => (agent === null ? [] : driverEfforts(agent.preset.provider));

/** Why a stored agent and effort cannot be used now, as a code, or null. An empty choice has no fault. */
export function choiceFault(agents, { agentId, effort }) {
  if (agentId === '') return null;
  const agent = agents.find(entry => entry.id === agentId);
  if (agent === undefined) return { code: 'missing', name: null };
  if (agent.preset === null) return { code: 'ineligible', name: agent.name };
  return effort === null || agentEfforts(agent).includes(effort) ? null : { code: 'effort', name: agent.name };
}
