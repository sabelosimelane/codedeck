import React from 'react';
import { Field, Select } from '../ui/index.jsx';
import { agentEfforts, agentLabel, eligibleAgents } from './driverAgents.js';

const UNAVAILABLE = 'unavailable';

/**
 * The agent that decides and its effort. `value` is `{ agentId, effort }`. With `unavailable` the
 * stored agent is shown as such, and nothing is chosen in its place. Another agent clears the effort.
 */
export default function AgentChoice({ agents, value, unavailable = false, onChange, disabled = false, names, emptyLabel, agentError, effortError }) {
  const chosen = unavailable ? null : agents.find(agent => agent.id === value.agentId) ?? null;
  const efforts = agentEfforts(chosen);
  return (
    <>
      <Field label="Agent" error={agentError}>
        <Select label={names.agent} value={unavailable ? UNAVAILABLE : value.agentId} disabled={disabled} aria-invalid={Boolean(agentError) || undefined}
          onChange={agentId => onChange({ agentId, effort: null })}>
          {unavailable && <option value={UNAVAILABLE} disabled>Unavailable agent</option>}
          <option value="">{emptyLabel}</option>
          {eligibleAgents(agents).map(agent => <option key={agent.id} value={agent.id}>{agentLabel(agent)}</option>)}
        </Select>
      </Field>
      <Field label="Effort" error={effortError}>
        <Select label={names.effort} value={chosen === null ? '' : value.effort ?? ''} disabled={disabled || chosen === null} aria-invalid={Boolean(effortError) || undefined}
          onChange={effort => onChange({ ...value, effort: effort || null })}>
          <option value="">CLI default</option>
          {efforts.map(effort => <option key={effort} value={effort}>{effort}</option>)}
        </Select>
      </Field>
    </>
  );
}
