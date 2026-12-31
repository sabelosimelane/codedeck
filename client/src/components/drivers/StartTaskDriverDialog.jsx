import React, { useEffect, useId, useRef, useState } from 'react';
import { Button, Field, Note, Select, TextArea } from '../ui/index.jsx';
import { useToast } from '../ToastContext';
import { getDriverSettings } from '../../utils/terminalDriversApi.js';
import { listDriverWorkflows, outcomeUnknown, startTaskDriver } from '../../utils/taskDriversApi.js';
import { DRIVER_LIMITS, normalizeText } from '../../../../shared/terminal-driver.mjs';
import AgentChoice from './AgentChoice.jsx';
import DriverDialog from './DriverDialog.jsx';
import WorkerChoice from './WorkerChoice.jsx';
import { choiceFault, eligibleAgents, readAgents } from './driverAgents.js';
import { readWorkerAgents, workerChoiceFault } from './taskDriverAgents.js';
import './terminal-driver.css';

const PLACEHOLDER = 'What is the bug, and how will we know it is gone?';
const NOBODY = { agentId: '', effort: null, revision: null };
const ROLES = [
  { id: 'investigator', name: 'Investigator', defaultEffort: 'max' },
  { id: 'fixer', name: 'Fixer', defaultEffort: 'medium' },
  { id: 'reviewer', name: 'Reviewer', defaultEffort: 'high' },
];
const count = number => number.toLocaleString('en-US');

function pickDriver(agents, stored) {
  const refuse = reason => ({ choice: NOBODY, reason: `${reason} Choose an agent.` });
  const agent = agents.find(entry => entry.id === stored.agentId);
  const fault = choiceFault(agents, stored);
  if (fault?.code === 'missing') return refuse('The saved agent no longer exists.');
  if (fault?.code === 'ineligible') return refuse(`${fault.name} can no longer drive.`);
  if (fault?.code === 'effort') return refuse(`${fault.name} does not take the effort ${stored.effort}.`);
  if (agent === undefined) return { choice: NOBODY, reason: null };
  if (stored.revision !== null && agent.revision !== stored.revision) return refuse(`${agent.name} was changed.`);
  return { choice: { agentId: stored.agentId, effort: stored.effort, revision: agent.revision }, reason: null };
}

function pickWorker(agents, stored, fallbackEffort) {
  if (!stored?.agentId) {
    return { choice: { ...NOBODY, effort: fallbackEffort }, reason: null };
  }
  const agent = agents.find(entry => entry.id === stored.agentId);
  const fault = workerChoiceFault(agents, stored);
  if (fault?.code === 'missing') return { choice: NOBODY, reason: 'The saved agent no longer exists. Choose an agent.' };
  if (fault?.code === 'effort') return { choice: NOBODY, reason: `${fault.name} does not take the effort ${stored.effort}. Choose an agent.` };
  if (agent === undefined) return { choice: NOBODY, reason: null };
  if (stored.revision !== null && stored.revision !== undefined && agent.revision !== stored.revision) {
    return { choice: NOBODY, reason: `${agent.name} was changed. Choose an agent.` };
  }
  const effort = stored.effort ?? (fallbackEffort && agent.efforts.includes(fallbackEffort) ? fallbackEffort : null);
  return { choice: { agentId: stored.agentId, effort, revision: agent.revision }, reason: null };
}

function previousWorker(previous, role) {
  return previous?.workers?.find(worker => worker.role === role) ?? null;
}

/** Starts Defect fix on one task. Last choices on that task are offered again. */
export default function StartTaskDriverDialog({ task, previous = null, onStarted, onClose }) {
  const { showToast } = useToast();
  const [facts, setFacts] = useState(null);
  const [busy, setBusy] = useState('reading');
  const [workflowId, setWorkflowId] = useState(previous?.workflowId ?? 'defect-fix');
  const [objective, setObjective] = useState(previous?.objective ?? '');
  const [driver, setDriver] = useState(NOBODY);
  const [driverReason, setDriverReason] = useState(null);
  const [workers, setWorkers] = useState({ investigator: NOBODY, fixer: NOBODY, reviewer: NOBODY });
  const [workerReasons, setWorkerReasons] = useState({});
  const [errors, setErrors] = useState([]);
  const [unread, setUnread] = useState(null);
  const [notice, setNotice] = useState(null);
  const lifeRef = useRef(null);
  const busyRef = useRef(false);
  const formId = useId();

  async function read(signal) {
    setBusy('reading');
    try {
      const [workflows, settings, drivers, workerAgents] = await Promise.all([
        listDriverWorkflows({ signal }), getDriverSettings({ signal }), readAgents({ signal }), readWorkerAgents({ signal }),
      ]);
      if (signal.aborted) return;
      const driverStored = previous === null
        ? { agentId: settings.agentId, effort: settings.effort, revision: null }
        : { agentId: previous.driverAgentId, effort: previous.driverEffort, revision: previous.driverAgentRevision };
      const pickedDriver = pickDriver(drivers, driverStored);
      const nextWorkers = {};
      const nextReasons = {};
      for (const role of ROLES) {
        const stored = previousWorker(previous, role.id);
        const picked = pickWorker(workerAgents, stored === null ? null : { agentId: stored.agentId, effort: stored.effort, revision: stored.agentRevision }, role.defaultEffort);
        nextWorkers[role.id] = picked.choice.agentId === '' && stored === null
          ? { ...NOBODY, effort: role.defaultEffort }
          : picked.choice;
        nextReasons[role.id] = picked.reason;
      }
      setFacts({ workflows, settings, drivers, workerAgents });
      setDriver(pickedDriver.choice);
      setDriverReason(pickedDriver.reason);
      setWorkers(nextWorkers);
      setWorkerReasons(nextReasons);
      setUnread(null);
    } catch (error) {
      if (!signal.aborted) setUnread(error.message);
    }
    if (!signal.aborted) setBusy(null);
  }

  useEffect(() => {
    const controller = new AbortController();
    lifeRef.current = controller.signal;
    read(controller.signal);
    return () => controller.abort();
    // Mounted anew for each task and previous record.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const text = normalizeText('objective', objective);
  const written = objective.trim() !== '';
  const workersReady = ROLES.every(role => workers[role.id].agentId !== '');
  const ready = busy === null && unread === null && facts !== null && workflowId === 'defect-fix' && text.error === null && driver.agentId !== '' && workersReady;

  const submit = async event => {
    event.preventDefault();
    if (!ready || busyRef.current) return;
    busyRef.current = true;
    const signal = lifeRef.current;
    setBusy('starting');
    setErrors([]);
    setNotice(null);
    try {
      const started = await startTaskDriver({
        taskId: task.id, workflowId, objective,
        driver: { agentId: driver.agentId, effort: driver.effort, agentRevision: driver.revision },
        investigator: { agentId: workers.investigator.agentId, effort: workers.investigator.effort, agentRevision: workers.investigator.revision },
        fixer: { agentId: workers.fixer.agentId, effort: workers.fixer.effort, agentRevision: workers.fixer.revision },
        reviewer: { agentId: workers.reviewer.agentId, effort: workers.reviewer.effort, agentRevision: workers.reviewer.revision },
      });
      if (!signal.aborted) {
        showToast({ type: 'success', message: 'Driver started' });
        onStarted(started);
      }
    } catch (error) {
      if (signal.aborted) return;
      if (error.status === 400 && error.errors.length > 0) {
        setErrors(error.errors);
        setBusy(null);
        return;
      }
      showToast({ type: 'error', message: error.message });
      setNotice(error.message);
      if (outcomeUnknown(error)) await read(signal);
      else setBusy(null);
    } finally {
      busyRef.current = false;
    }
  };

  const errorOf = field => errors.find(error => error.field === field)?.message ?? null;
  const dropErrors = (...fields) => setErrors(current => current.filter(error => !fields.includes(error.field) && !fields.some(name => error.field.startsWith(`${name}.`))));

  return (
    <DriverDialog title="Drive this task" subtitle={task.title} onClose={onClose} busy={busy === 'starting'} width={720} closeLabel="Close"
      footer={<>
        <Button onClick={onClose} disabled={busy === 'starting'}>Cancel</Button>
        <Button variant={ready ? 'primary' : 'secondary'} type="submit" form={formId} disabled={!ready}>{busy === 'starting' ? 'Starting…' : 'Start driver'}</Button>
      </>}>
      <form id={formId} onSubmit={submit} className="driver-form task-driver-form">
        {facts === null && busy !== null && <Note>Reading the saved agents…</Note>}
        {facts !== null && (
          <Field label="Driver workflow" error={errorOf('workflowId')}>
            <Select label="Driver workflow" value={workflowId} disabled={busy === 'starting'}
              onChange={value => { setWorkflowId(value); dropErrors('workflowId'); }}>
              {facts.workflows.map(workflow => <option key={workflow.id} value={workflow.id}>{workflow.name}</option>)}
            </Select>
          </Field>
        )}
        <Field label="Bug" action={<span className="ui-field-hint">{`${count(objective.replaceAll('\r\n', '\n').trim().length)} / ${count(DRIVER_LIMITS.objective)}`}</span>}
          error={errorOf('objective') ?? (written ? text.error : null)}>
          <TextArea label="Bug" value={objective} rows={4} placeholder={PLACEHOLDER} autoFocus invalid={errorOf('objective') !== null || (written && text.error !== null)}
            onChange={value => { setObjective(value); dropErrors('objective'); }} disabled={busy === 'starting'} />
        </Field>
        {facts !== null && eligibleAgents(facts.drivers).length === 0 && (
          <Note tone="warning">Add a Claude Code or Codex preset in Settings → Agents. An agent whose command already sets an effort cannot drive.</Note>
        )}
        {facts !== null && (
          <div className="task-driver-roles" role="group" aria-label="Agents">
            <p className="task-driver-roles-title">Agents</p>
            <AgentChoice agents={facts.drivers} value={driver} disabled={busy === 'starting'} role="Driver" names={{ agent: 'Driver agent', effort: 'Driver effort' }} emptyLabel="Choose an agent"
              agentError={errorOf('driver.agentId') ?? driverReason} effortError={errorOf('driver.effort')}
              onChange={({ agentId, effort }) => {
                setDriver(agentId === '' ? NOBODY : { agentId, effort, revision: facts.drivers.find(agent => agent.id === agentId).revision });
                setDriverReason(null);
                dropErrors('driver');
              }} />
            {ROLES.map(role => (
              <WorkerChoice key={role.id} agents={facts.workerAgents} value={workers[role.id]} disabled={busy === 'starting'}
                names={{ role: role.name, agent: `${role.name} agent`, effort: `${role.name} effort` }} emptyLabel="Choose an agent"
                defaultEffort={role.defaultEffort} agentError={errorOf(`${role.id}.agentId`) ?? workerReasons[role.id]} effortError={errorOf(`${role.id}.effort`)}
                onChange={choice => {
                  setWorkers(current => ({ ...current, [role.id]: choice }));
                  setWorkerReasons(current => ({ ...current, [role.id]: null }));
                  dropErrors(role.id);
                }} />
            ))}
            <p className="driver-limit">{`Stops after ${facts.settings.promptCap} ${facts.settings.promptCap === 1 ? 'prompt' : 'prompts'}.`}</p>
          </div>
        )}
        <Note>The driver follows Defect fix on this task only. It opens the investigator, fixer and reviewer you choose, and records every action.</Note>
        {errors.filter(error => !['objective', 'workflowId', 'driver.agentId', 'driver.effort', 'investigator.agentId', 'investigator.effort', 'fixer.agentId', 'fixer.effort', 'reviewer.agentId', 'reviewer.effort'].includes(error.field)).map(error => (
          <Note key={error.field} tone="danger" role="alert">{`${error.field}: ${error.message}`}</Note>
        ))}
        {(unread ?? notice) !== null && <Note tone="danger" role="alert">{unread ?? notice}</Note>}
      </form>
    </DriverDialog>
  );
}
