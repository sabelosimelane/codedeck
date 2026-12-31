import React from 'react';
import { Field, Select } from '../ui/index.jsx';
import { workerLabel } from './taskDriverAgents.js';

/** One nominated worker: any saved agent, then an effort that agent accepts. */
export default function WorkerChoice({ agents, value, onChange, disabled = false, names, emptyLabel, agentError, effortError, defaultEffort }) {
  const chosen = agents.find(agent => agent.id === value.agentId) ?? null;
  const efforts = chosen?.efforts ?? [];
  return (
    <>
      <Field label={names.role} error={agentError}>
        <Select label={names.agent} value={value.agentId} disabled={disabled} aria-invalid={Boolean(agentError) || undefined}
          onChange={agentId => {
            const next = agents.find(agent => agent.id === agentId);
            const effort = next && defaultEffort && next.efforts.includes(defaultEffort) ? defaultEffort : null;
            onChange({ agentId, effort, revision: next?.revision ?? null });
          }}>
          <option value="">{emptyLabel}</option>
          {agents.map(agent => <option key={agent.id} value={agent.id}>{workerLabel(agent)}</option>)}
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
