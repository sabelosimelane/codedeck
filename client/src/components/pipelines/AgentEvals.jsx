import React, { useEffect, useState } from 'react';
import { launchCommandEfforts, parseLaunchCommand } from '../../../../shared/agent-presets.mjs';
import { listEvalRuns, startEvalBatches } from '../../utils/evalsApi';
import { EVAL_SETTINGS_HASH, followEvalLink } from '../../utils/evalNavigation';
import { qualificationWords, shortEvalDuration } from '../../utils/evalQualification';
import { noteEvalBatchesStarted } from '../../hooks/useEvalBatches';
import { useToast } from '../ToastContext';
import { Button, Dialog, Field, Select } from '../ui/index.jsx';

const UNFINISHED = new Set(['queued', 'running', 'scoring']);

function roleChoices(rows, effort) {
  const choices = new Map();
  for (const row of rows) {
    if (!choices.has(row.role)) {
      choices.set(row.role, {
        role: row.role, estimatedSec: row.estimatedSec,
        canEvaluate: row.readyCases >= 3, cannotEvaluateReason: row.readyCases < 3 ? 'Too few cases' : null,
      });
    }
    if (row.effort === effort) choices.set(row.role, row);
  }
  return [...choices.values()];
}

function WorkingLine({ batch, version }) {
  const [runs, setRuns] = useState(null);
  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    listEvalRuns({ batchId: batch.id, signal }).then(
      rows => { if (!signal.aborted) setRuns(rows); },
      error => { if (!signal.aborted) console.error('Could not read evaluation runs', error.message); },
    );
    return () => controller.abort();
  }, [batch.id, version]);
  const completed = runs?.filter(run => !UNFINISHED.has(run.state)).length;
  const total = runs === null ? batch.cases.length * batch.runsPerCase : runs.length;
  return <a className="pipeline-item-meta" href={`${EVAL_SETTINGS_HASH}/${batch.id}`}
    onClick={event => followEvalLink(event, { batchId: batch.id })}>
    {batch.role} · Evaluating{completed !== undefined && ` · ${completed} of ${total} runs`}
  </a>;
}

function EvaluateAgent({ agent, rows, initialEffort, onClose }) {
  const { showToast } = useToast();
  const [effort, setEffort] = useState(initialEffort);
  const choices = roleChoices(rows, effort);
  const available = options => options.filter(choice => choice.canEvaluate).map(choice => choice.role);
  const [selected, setSelected] = useState(() => available(choices));
  const [pending, setPending] = useState(false);
  const [error, setError] = useState(null);
  const requested = choices.filter(row => row.canEvaluate && selected.includes(row.role));

  const start = async () => {
    setPending(true);
    setError(null);
    try {
      const batches = await startEvalBatches({ agentId: agent.id, effort, roles: requested.map(row => row.role) });
      noteEvalBatchesStarted(batches);
      showToast({ type: 'success', message: `Evaluation queued for ${agent.name}` });
      onClose();
    } catch (failure) {
      setError(failure.message);
      showToast({ type: 'error', message: failure.message });
    } finally {
      setPending(false);
    }
  };

  return <Dialog title={`Evaluate ${agent.name}`} busy={pending} onClose={onClose}
    footer={<Button variant="primary" disabled={pending || requested.length === 0 || requested.length > 8} onClick={start}>Start</Button>}>
    <Field label="Effort">
      <Select label="Effort" disabled={pending} value={effort ?? ''} onChange={value => {
        const next = value || null;
        setEffort(next);
        setSelected(available(roleChoices(rows, next)));
      }}>
        <option value="">CLI default</option>
        {launchCommandEfforts(agent.launchCommand).map(value => <option key={value} value={value}>{value}</option>)}
      </Select>
    </Field>
    {choices.map(row => <div key={row.role}>
      <label className="pipeline-check">
        <input type="checkbox" checked={row.canEvaluate && selected.includes(row.role)}
          disabled={pending || !row.canEvaluate} onChange={event => {
            const checked = event.target.checked;
            setSelected(current => checked ? [...current, row.role] : current.filter(role => role !== row.role));
          }} />
        <span>{row.role}</span>
      </label>
      {row.cannotEvaluateReason && <p className="pipeline-hint">{row.cannotEvaluateReason}</p>}
    </div>)}
    {requested.length > 8 && <p>Choose up to eight roles.</p>}
    <p>Estimated agent time: {shortEvalDuration(requested.reduce((sum, row) => sum + row.estimatedSec * 1000, 0))}</p>
    {error && <p role="alert">{error}</p>}
  </Dialog>;
}

export default function AgentEvals({ agent, rows, working, offer, dismiss }) {
  const [open, setOpen] = useState(false);
  if (rows.length === 0) return null;
  if (!parseLaunchCommand(agent.launchCommand)) return <span className="pipeline-item-meta">Cannot be evaluated: custom command</span>;
  const roles = [...new Set(rows.map(row => row.role))];
  const efforts = [null, ...launchCommandEfforts(agent.launchCommand)];
  const firstEligible = efforts.find(effort => roleChoices(rows, effort).some(row => row.canEvaluate));
  return <>
    {roles.map(role => {
      const batch = working.find(item => item.agentId === agent.id && item.role === role);
      if (batch) return <WorkingLine key={batch.id} batch={batch} version={working} />;
      const results = rows.filter(row => row.role === role);
      const row = results.find(item => item.qualification === 'evaluating')
        ?? results.reduce((latest, item) => (item.at ?? '') > (latest.at ?? '') ? item : latest);
      return <span className="pipeline-item-meta" key={role}>{role} · {qualificationWords(row)}</span>;
    })}
    <div className="pipeline-item-actions">
      <Button aria-label={`Evaluate ${agent.name}`} onClick={() => setOpen(true)}>Evaluate…</Button>
    </div>
    {offer && firstEligible !== undefined && <div>
      <p>Evaluate this agent for its roles?</p>
      <div className="pipeline-item-actions">
        <Button onClick={() => setOpen(true)}>Evaluate…</Button>
        <Button onClick={dismiss}>Not now</Button>
      </div>
    </div>}
    {open && <EvaluateAgent agent={agent} rows={rows} initialEffort={firstEligible ?? null} onClose={() => setOpen(false)} />}
  </>;
}
