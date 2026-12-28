import React, { useEffect, useId, useRef, useState } from 'react';
import { Button, Field, Note, TextArea } from '../ui/index.jsx';
import { useToast } from '../ToastContext';
import { getDriverSettings, outcomeUnknown, startDriver } from '../../utils/terminalDriversApi.js';
import { DRIVER_LIMITS, normalizeText } from '../../../../shared/terminal-driver.mjs';
import AgentChoice from './AgentChoice.jsx';
import DriverDialog from './DriverDialog.jsx';
import { choiceFault, eligibleAgents, readAgents } from './driverAgents.js';

const APPROVAL = 'The driver handles routine steps and is instructed to ask before high-stakes actions such as deployments, access changes and payments. The model can miss a risk.';
const DISCLOSURE = 'The selected provider receives your objective, earlier prompts and reasons, and redacted terminal text. Prompts go directly to this agent. Switch off before taking over. Records stay on this instance after the tab closes.';
const PLACEHOLDER = 'What are we after, and where does it end? For example, find the cause, fix it, verify the fix, then deploy.';
const NOBODY = { agentId: '', effort: null, revision: null };
const SHOWN_FIELDS = ['objective', 'agentId', 'effort'];
const count = number => number.toLocaleString('en-US');

/** The stored choice if it still holds, or nobody and the reason: another agent is never chosen instead. */
function pickAgent(agents, { agentId, effort, revision }, changed) {
  const refuse = reason => ({ choice: NOBODY, reason: `${reason} Choose an agent.` });
  const agent = agents.find(entry => entry.id === agentId);
  const fault = choiceFault(agents, { agentId, effort });
  if (fault?.code === 'missing') return refuse('The saved agent no longer exists.');
  if (fault?.code === 'ineligible') return refuse(`${fault.name} can no longer drive a terminal.`);
  if (fault?.code === 'effort') return refuse(`${fault.name} does not take the effort ${effort}.`);
  if (agent === undefined) return { choice: NOBODY, reason: null };
  if (revision !== null && agent.revision !== revision) return refuse(`${agent.name} ${changed}.`);
  return { choice: { agentId, effort, revision: agent.revision }, reason: null };
}

/**
 * Starts a driver in the terminal it was opened for. `target` names that terminal and `latestId` its
 * latest record at that moment; `lookup(sessionId)` reads both again. `previous` is the record to
 * drive again. Without a target, `refusal` says why there can be no Start.
 */
export default function StartDriverDialog({ sessionId, title, target, refusal = null, latestId, previous = null, lookup, onStarted, onFound, onClose }) {
  const { showToast } = useToast();
  const [facts, setFacts] = useState(null);
  const [busy, setBusy] = useState('reading');
  const [objective, setObjective] = useState(previous?.objective ?? '');
  const [choice, setChoice] = useState(NOBODY);
  const [choiceReason, setChoiceReason] = useState(null);
  const [errors, setErrors] = useState([]);
  // `blocked` rules a Start out; `unread` does until the facts were read again; `notice` only informs.
  const [blocked, setBlocked] = useState(target === null ? refusal : null);
  const [unread, setUnread] = useState(null);
  const [notice, setNotice] = useState(null);
  const lifeRef = useRef(null);
  const busyRef = useRef(false);
  // A Start whose answer was lost: it may have happened.
  const lostRef = useRef(false);
  const formId = useId();

  /** Reads the settings and agents, and after the first time the terminal too. Sends nothing. */
  async function read(signal, { chosen, terminal }) {
    setBusy('reading');
    try {
      const [settings, agents, found] = await Promise.all([getDriverSettings({ signal }), readAgents({ signal }), terminal ? lookup(sessionId, { signal }) : null]);
      if (signal.aborted) return;
      if (found !== null && found.driver !== null && found.driver.id !== latestId) {
        const own = lostRef.current && found.driver.state === 'driving' && found.driver.objective === normalizeText('objective', objective).value;
        (own ? onStarted : onFound)(found.driver);
        return;
      }
      const stored = chosen ?? (previous === null ? { ...settings, revision: null } : { agentId: previous.agentId, effort: previous.effort, revision: previous.agentRevision });
      const picked = pickAgent(agents, stored, chosen === null ? 'was changed since that driver' : 'was changed');
      setFacts({ settings, agents });
      setChoice(picked.choice);
      if (chosen === null || picked.reason !== null) setChoiceReason(picked.reason);
      if (found !== null && target !== null) setBlocked(found.target === target ? null : 'The terminal changed. Reopen Driver');
      lostRef.current = false;
      setUnread(null);
    } catch (error) {
      if (!signal.aborted) setUnread(error.message);
    }
    if (!signal.aborted) setBusy(null);
  }

  useEffect(() => {
    const controller = new AbortController();
    lifeRef.current = controller.signal;
    read(controller.signal, { chosen: null, terminal: false });
    return () => controller.abort();
    // The dialog is mounted anew for each terminal and record.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const checkAgain = () => {
    if (busy !== null) return;
    setNotice(null);
    read(lifeRef.current, { chosen: facts === null ? null : choice, terminal: true });
  };

  const text = normalizeText('objective', objective);
  const written = objective.trim() !== '';
  const ready = busy === null && blocked === null && unread === null && facts !== null && text.error === null && choice.agentId !== '';

  const submit = async event => {
    event.preventDefault();
    if (!ready || busyRef.current) return;
    busyRef.current = true;
    const signal = lifeRef.current;
    setBusy('starting');
    setErrors([]);
    setNotice(null);
    try {
      const driver = await startDriver({
        sessionId, objective, agentId: choice.agentId, effort: choice.effort, agentRevision: choice.revision, promptCap: facts.settings.promptCap, target,
      });
      if (!signal.aborted) onStarted(driver);
    } catch (error) {
      if (signal.aborted) return;
      if (error.status === 400 && error.errors.length > 0) {
        setErrors(error.errors);
        if (error.errors.some(({ field }) => field === 'agentId' || field === 'effort')) {
          await read(signal, { chosen: choice, terminal: true });
        } else setBusy(null);
        return;
      }
      lostRef.current = outcomeUnknown(error);
      showToast({ type: 'error', message: error.message });
      setNotice(error.message);
      await read(signal, { chosen: choice, terminal: true });
    } finally {
      busyRef.current = false;
    }
  };

  const errorOf = field => errors.find(error => error.field === field)?.message ?? null;
  const dropErrors = (...fields) => setErrors(current => current.filter(error => !fields.includes(error.field)));
  const alert = unread ?? blocked ?? notice;
  return (
    <DriverDialog title="Drive this terminal" subtitle={title} onClose={onClose} busy={busy === 'starting'} width={560} closeLabel="Close"
      footer={<>
        <Button onClick={onClose} disabled={busy === 'starting'}>Cancel</Button>
        <Button variant="primary" type="submit" form={formId} disabled={!ready}>{busy === 'starting' ? 'Starting…' : 'Start driver'}</Button>
      </>}>
      <form id={formId} onSubmit={submit} className="driver-form">
        <Field label="Objective" action={<span className="ui-field-hint">{`${count(objective.replaceAll('\r\n', '\n').trim().length)} / ${count(DRIVER_LIMITS.objective)}`}</span>}
          error={errorOf('objective') ?? (written ? text.error : null)}>
          <TextArea label="Objective" value={objective} rows={5} placeholder={PLACEHOLDER} autoFocus invalid={errorOf('objective') !== null || (written && text.error !== null)}
            onChange={value => { setObjective(value); dropErrors('objective'); }} disabled={busy === 'starting'} />
        </Field>
        <p className="ui-field-hint">{APPROVAL}</p>
        {facts === null && busy !== null && <Note>Reading the saved agents…</Note>}
        {facts !== null && eligibleAgents(facts.agents).length === 0 && (
          <Note tone="warning">Add a Claude Code or Codex preset in Settings → Agents. An agent whose command already sets an effort cannot drive.</Note>
        )}
        {facts !== null && (
          <>
            <AgentChoice agents={facts.agents} value={choice} disabled={busy === 'starting'} names={{ agent: 'Driver agent', effort: 'Driver effort' }} emptyLabel="Choose an agent"
              agentError={errorOf('agentId') ?? choiceReason} effortError={errorOf('effort')}
              onChange={({ agentId, effort }) => {
                setChoice(agentId === '' ? NOBODY : { agentId, effort, revision: facts.agents.find(agent => agent.id === agentId).revision });
                setChoiceReason(null);
                dropErrors('agentId', 'effort');
              }} />
            <p className="driver-limit">{`Stops after ${facts.settings.promptCap} ${facts.settings.promptCap === 1 ? 'prompt' : 'prompts'}.`}</p>
          </>
        )}
        <Note>{DISCLOSURE}</Note>
        {errors.filter(error => !SHOWN_FIELDS.includes(error.field)).map(error => <Note key={error.field} tone="danger" role="alert">{`${error.field}: ${error.message}`}</Note>)}
        {alert !== null && <Note tone="danger" role="alert">{alert}</Note>}
        {unread !== null && (
          <div className="driver-check">
            <Button size="small" onClick={checkAgain} disabled={busy !== null}>Check again</Button>
            {lostRef.current && <span className="ui-field-hint">It is not known whether the driver started.</span>}
          </div>
        )}
      </form>
    </DriverDialog>
  );
}
