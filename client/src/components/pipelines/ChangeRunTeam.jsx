import React, { useEffect, useState } from 'react';
import { firstReassignableStep, isDevelopmentStep, isLiveAssignmentStatus, missingTeamRoles, teamMemberForRole } from '../../../../shared/pipeline-definitions.mjs';
import { readDevelopmentAssignment } from './AgentSettings';
import { changeRunTeam, listAgents, listTeams } from '../../utils/pipelinesApi';
import { parseAgent, parseTeam } from '../../utils/pipelineRecords';
import { Button, Dialog, Field, Note, Select } from '../ui/index.jsx';
import { useEvalQualifications } from '../../hooks/useEvalQualifications';
import { useAgentReliability } from '../../hooks/useAgentReliability';
import AgentReliability from './AgentReliability';
import { qualificationFor, qualificationWords } from '../../utils/evalQualification';
import { EffortField } from './definitionForm';
import { launchCommandEfforts } from '../../../../shared/agent-presets.mjs';

function AssignmentDialog({ run, onClose }) {
  const live = isLiveAssignmentStatus(run.status);
  const [choices, setChoices] = useState(null);
  const [teamId, setTeamId] = useState('');
  const [overrides, setOverrides] = useState({});
  const [optOut, setOptOut] = useState(run.developmentOptOut === true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const steps = run.steps.slice(firstReassignableStep(run.steps, run.currentStepIndex)).filter(step => step.kind === 'node');
  const checkDevelopment = Boolean(run.host) && steps.some(isDevelopmentStep);
  useEffect(() => {
    const controller = new AbortController();
    const options = { signal: controller.signal };
    Promise.all([listTeams(options), listAgents(options)]).then(async ([teams, agents]) => {
      if (controller.signal.aborted) return;
      const parsedAgents = agents.map(parseAgent);
      const development = checkDevelopment ? await readDevelopmentAssignment(parsedAgents, run.developmentProfile) : null;
      if (!controller.signal.aborted) setChoices({ teams: teams.map(parseTeam), agents: parsedAgents, development });
    }).catch(failure => { if (!controller.signal.aborted) setError(failure.message); });
    return () => controller.abort();
  }, [checkDevelopment, run.developmentProfile]);

  const rows = useEvalQualifications(true)?.rows;
  const reliability = useAgentReliability(true);
  const development = choices?.development;
  const preferenceChanged = development && optOut !== (run.developmentOptOut === true);
  const managed = step => development && !optOut && isDevelopmentStep(step)
    && (!live || development.launcherIds.includes(step.agentId));
  const teamSteps = steps.filter(step => !managed(step));
  const stepOverrides = Object.fromEntries(teamSteps.filter(step => Object.hasOwn(overrides, step.name)).map(step => [step.name, overrides[step.name]]));
  const team = choices?.teams.find(item => item.id === teamId);
  const teamMissing = choices ? new Map(choices.teams.map(item => [item.id, missingTeamRoles(teamSteps, item)])) : new Map();
  const teamCompatible = !team || (teamMissing.get(team.id)?.length ?? 0) === 0;
  const assignedName = step => {
    if (!team || !step.role) return step.nextAgentName ?? step.agentName;
    const member = teamMemberForRole(team, step.role);
    const agent = choices.agents.find(item => item.id === member?.agentId);
    return agent ? [agent.name, member.effort].filter(Boolean).join(' · ') : undefined;
  };
  const selectedFor = step => overrides[step.name] ?? (team && step.role ? teamMemberForRole(team, step.role) : {
    agentId: step.nextAgentId ?? step.agentId,
    effort: step.nextAgentId ? step.nextAgentEffort : step.agentEffort,
  });
  const qualification = step => {
    if (!rows || !step.role) return null;
    const selected = selectedFor(step);
    return selected?.agentId && <span className="pipeline-item-meta">
      {qualificationWords(qualificationFor(rows, step.role, selected.agentId, selected.effort))}
    </span>;
  };
  const excluded = (step, id) => development && optOut && isDevelopmentStep(step) && development.launcherIds.includes(id);
  const needsReplacement = teamSteps.filter(step => excluded(step, selectedFor(step)?.agentId));
  const applyTeam = team && teamSteps.length > 0;
  const ready = choices && teamCompatible && (preferenceChanged || applyTeam || Object.keys(stepOverrides).length > 0)
    && (live || optOut || !development?.problem) && !needsReplacement.length
    && teamSteps.every(step => Object.hasOwn(stepOverrides, step.name) || assignedName(step));
  async function apply() {
    setBusy(true);
    setError('');
    try {
      await changeRunTeam(run.id, {
        expectedUpdatedAt: run.updatedAt,
        ...(live && { nextIteration: true }),
        ...(applyTeam && { teamId }),
        ...(preferenceChanged && { developmentOptOut: optOut }),
        ...(Object.keys(stepOverrides).length > 0 && { stepOverrides }),
      });
      onClose();
    } catch (failure) {
      setError(failure.errors?.map(item => item.message).join('. ') || failure.message);
      setBusy(false);
    }
  }
  return <Dialog title="Change team" onClose={onClose} busy={busy}
    subtitle={live ? 'The current iteration stays unchanged. Your choices apply from the next iteration.'
      : 'Choose agents for the remaining work, including repeat rounds. Resume when you’re ready.'}
    footer={<><Button onClick={onClose} disabled={busy}>Cancel</Button>
      <Button variant="primary" disabled={!ready || busy} onClick={apply}>{live ? 'Apply next iteration' : 'Apply to run'}</Button></>}>
    {error && <Note tone="danger" role="alert">{error}</Note>}
    {!choices && !error && <span role="status">Loading teams…</span>}
    {choices && <>
      {development && !live && <label className="pipeline-hint">
        <input type="checkbox" checked={!optOut} disabled={busy} onChange={event => setOptOut(!event.target.checked)} />
        {' '}{development.toggleLabel}
      </label>}
      {development && !live && !optOut && (development.problem
        ? <Note tone="danger" role="alert">{development.problem}</Note>
        : <Note>{preferenceChanged ? 'Apply this change before resuming.' : 'Resume uses this assignment automatically without clicking Apply to run.'}</Note>)}
      {live && steps.some(managed) && <Note>Automatic development stays on. Stop the run to change that setting.</Note>}
      {needsReplacement.length > 0 && <Note tone="warning">Choose another agent or team for {needsReplacement.map(step => step.name).join(', ')}.</Note>}
      {teamSteps.length > 0 && <Field label="Team"><Select label="Team" value={teamId} disabled={busy} onChange={id => { setTeamId(id); setOverrides({}); }}>
        <option value="">Current run assignments</option>
        {choices.teams.map(item => {
          const missing = teamMissing.get(item.id) ?? [];
          const incompatible = missing.length > 0;
          return <option key={item.id} value={item.id} disabled={incompatible}>
            {incompatible ? `${item.name} — missing: ${missing.join(', ')}` : item.name}
          </option>;
        })}
      </Select></Field>}
      {teamSteps.length > 0 && choices.teams.length === 0 && <Note>Create a team in Settings → Workflows, or choose an agent for a step below.</Note>}
      {steps.map(step => <Field key={step.index} label={[step.name, step.role, !live && step.index < run.currentStepIndex && 'next round'].filter(Boolean).join(' · ')}>
        {managed(step) ? <span className="pipeline-hint">{development.label ?? 'Check development settings'}</span> : <>
        <Select label={`${step.name} agent`} disabled={busy} value={overrides[step.name]?.agentId ?? ''}
          onChange={value => setOverrides(current => {
            const previousEffort = current[step.name]?.effort;
            const agent = choices.agents.find(item => item.id === value);
            const effort = agent && launchCommandEfforts(agent.launchCommand).includes(previousEffort) ? previousEffort : null;
            const next = { ...current, [step.name]: { agentId: value, effort } };
            if (!value) delete next[step.name];
            return next;
          })}>
          <option value="">{assignedName(step) || 'Choose an agent'}</option>
          {choices.agents.map(agent => <option key={agent.id} value={agent.id} disabled={excluded(step, agent.id)}>{agent.name}</option>)}
        </Select>
        {/* A step left to its team runs at the team's effort, named in the agent option, so it has no picker of its own. */}
        {Object.hasOwn(overrides, step.name) && <EffortField label={`${step.name} effort`} caption="Effort" value={overrides[step.name].effort}
          agent={choices.agents.find(item => item.id === overrides[step.name].agentId)}
          onChange={effort => setOverrides(current => ({ ...current, [step.name]: { ...current[step.name], effort: effort || null } }))} />}
        {qualification(step)}
        <AgentReliability reliability={reliability} agentId={selectedFor(step)?.agentId} />
        </>}
      </Field>)}
    </>}
  </Dialog>;
}

export default function ChangeRunTeam({ run }) {
  const [editing, setEditing] = useState(null);
  const live = isLiveAssignmentStatus(run.status);
  if (run.status === 'complete' || (!live && run.actions?.resume === false)) return null;
  return <>
    <button type="button" onClick={() => setEditing(run)} title={live ? 'Change team for the next iteration' : undefined}>Change team</button>
    {editing && <AssignmentDialog run={editing} onClose={() => setEditing(null)} />}
  </>;
}
