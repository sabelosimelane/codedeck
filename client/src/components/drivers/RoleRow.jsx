import React from 'react';

/** One role on a single line: its name, the agent, and the effort that agent will use. */
export default function RoleRow({ role, agent, effort, agentError, effortError }) {
  const problem = [agentError, effortError].filter(Boolean).join(' ');
  return (
    <div className="task-driver-role">
      <span className="task-driver-role-name">{role}</span>
      <div className="task-driver-role-agent">{agent}</div>
      <div className="task-driver-role-effort">{effort}</div>
      {problem !== '' && <span className="ui-field-error task-driver-role-error" role="alert">{problem}</span>}
    </div>
  );
}
