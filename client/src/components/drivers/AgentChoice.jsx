import React from 'react';
import { Field, Select } from '../ui/index.jsx';
import { agentEfforts, agentLabel, eligibleAgents } from './driverAgents.js';
import RoleRow from './RoleRow.jsx';

const UNAVAILABLE = 'unavailable';

/**
 * The agent that decides and its effort. `value` is `{ agentId, effort }`. With `unavailable` the
 * stored agent is shown as such, and nothing is chosen in its place. Another agent clears the effort.
 * `role` puts the agent and effort on one row under that name; without it they stay stacked.
 */
export default function AgentChoice({ agents, value, unavailable = false, onChange, disabled = false, names, emptyLabel, agentError, effortError, role = null }) {
  const chosen = unavailable ? null : agents.find(agent => agent.id === value.agentId) ?? null;
  const efforts = agentEfforts(chosen);
  const agent = (
    <Select label={names.agent} value={unavailable ? UNAVAILABLE : value.agentId} disabled={disabled} aria-invalid={Boolean(agentError) || undefined}
      onChange={agentId => onChange({ agentId, effort: null })}>
      {unavailable && <option value={UNAVAILABLE} disabled>Unavailable agent</option>}
      <option value="">{emptyLabel}</option>
      {eligibleAgents(agents).map(entry => <option key={entry.id} value={entry.id}>{agentLabel(entry)}</option>)}
    </Select>
  );
  const effort = (
    <Select label={names.effort} value={chosen === null ? '' : value.effort ?? ''} disabled={disabled || chosen === null} aria-invalid={Boolean(effortError) || undefined}
      title={chosen === null ? 'Choose an agent first' : undefined}
      onChange={next => onChange({ ...value, effort: next || null })}>
      <option value="">{chosen === null && role !== null ? 'Choose an agent first' : 'CLI default'}</option>
      {efforts.map(entry => <option key={entry} value={entry}>{entry}</option>)}
    </Select>
  );
  if (role !== null) return <RoleRow role={role} agent={agent} effort={effort} agentError={agentError} effortError={effortError} />;
  return (
    <>
      <Field label="Agent" error={agentError}>{agent}</Field>
      <Field label="Effort" error={effortError}>{effort}</Field>
    </>
  );
}
