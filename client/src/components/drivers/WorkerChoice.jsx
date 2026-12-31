import React from 'react';
import { Select } from '../ui/index.jsx';
import { workerLabel } from './taskDriverAgents.js';
import RoleRow from './RoleRow.jsx';

/** One nominated worker: any saved agent, then an effort that agent accepts, on one row. */
export default function WorkerChoice({ agents, value, onChange, disabled = false, names, emptyLabel, agentError, effortError, defaultEffort }) {
  const chosen = agents.find(agent => agent.id === value.agentId) ?? null;
  const efforts = chosen?.efforts ?? [];
  return (
    <RoleRow role={names.role} agentError={agentError} effortError={effortError}
      agent={(
        <Select label={names.agent} value={value.agentId} disabled={disabled} aria-invalid={Boolean(agentError) || undefined}
          onChange={agentId => {
            const next = agents.find(agent => agent.id === agentId);
            const effort = next && defaultEffort && next.efforts.includes(defaultEffort) ? defaultEffort : null;
            onChange({ agentId, effort, revision: next?.revision ?? null });
          }}>
          <option value="">{emptyLabel}</option>
          {agents.map(agent => <option key={agent.id} value={agent.id}>{workerLabel(agent)}</option>)}
        </Select>
      )}
      effort={(
        <Select label={names.effort} value={chosen === null ? '' : value.effort ?? ''} disabled={disabled || chosen === null} aria-invalid={Boolean(effortError) || undefined}
          title={chosen === null ? 'Choose an agent first' : undefined}
          onChange={effort => onChange({ ...value, effort: effort || null })}>
          <option value="">{chosen === null ? 'Choose an agent first' : 'CLI default'}</option>
          {efforts.map(effort => <option key={effort} value={effort}>{effort}</option>)}
        </Select>
      )} />
  );
}
