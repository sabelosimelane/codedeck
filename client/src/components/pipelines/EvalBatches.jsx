import React, { useEffect, useRef, useState } from 'react';
import { launchCommandEfforts, parseLaunchCommand } from '../../../../shared/agent-presets.mjs';
import { cancelEvalBatch, listEvalBatches, listEvalQualifications, listEvalRuns, startEvalBatches } from '../../utils/evalsApi';
import { noteEvalBatchesStarted } from '../../hooks/useEvalBatches';
import { useToast } from '../ToastContext';
import { Button, Dialog, Field, Select } from '../ui/index.jsx';
import './EvalBatches.css';

const LABELS = {
  qualified: 'Qualified', failed: 'Failed', incomplete: 'Incomplete', not_evaluated: 'Not evaluated',
  evaluating: 'Evaluating', stale: 'Out of date', too_few_cases: 'Too few cases',
};

function duration(seconds) {
  const hours = Math.floor(seconds / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  const remainder = Number((seconds % 60).toFixed(3));
  return [hours && `${hours} h`, minutes && `${minutes} min`, remainder && `${remainder} s`].filter(Boolean).join(' ') || '0 s';
}

function compareRows(first, second) {
  const firstQualified = first.qualification === 'qualified';
  const secondQualified = second.qualification === 'qualified';
  if (firstQualified !== secondQualified) return firstQualified ? -1 : 1;
  if (firstQualified && first.totalMedianActiveMs !== second.totalMedianActiveMs) {
    return first.totalMedianActiveMs - second.totalMedianActiveMs;
  }
  return first.agentName.localeCompare(second.agentName);
}

function choicesFor(row, rows, agent) {
  if (!agent || !parseLaunchCommand(agent.launchCommand)) return [];
  return [null, ...launchCommandEfforts(agent.launchCommand)].map((effort) => {
    const known = rows.find((entry) => entry.agentId === row.agentId && entry.effort === effort);
    return { effort, reason: known ? known.cannotEvaluateReason : row.readyCases < 3 ? row.cannotEvaluateReason : null };
  });
}

export default function EvalBatches({ agents, role, active, cases, renderRun, batchId }) {
  const { showToast } = useToast();
  const focused = useRef(null);
  const [model, setModel] = useState({ qualifications: [], batches: [] });
  const [refresh, setRefresh] = useState(0);
  const [readError, setReadError] = useState(null);
  const [selection, setSelection] = useState(null);
  const [startError, setStartError] = useState(null);
  const [starting, setStarting] = useState(false);
  const [cancelling, setCancelling] = useState([]);

  useEffect(() => {
    if (!active) return;
    const controller = new AbortController();
    const { signal } = controller;
    let timer;
    let working = false;

    const read = async () => {
      try {
        // Reading queued before running ensures a batch moving between them is still seen.
        const queued = await listEvalBatches({ state: 'queued', signal });
        const running = await listEvalBatches({ state: 'running', signal });
        const batches = [...new Map([...queued, ...running].map((batch) => [batch.id, batch])).values()];
        working = batches.length > 0;
        const [qualifications, detailed] = await Promise.all([
          listEvalQualifications({ role, signal }),
          Promise.all(batches.filter((batch) => !role || batch.role === role).map(async (batch) => ({
            ...batch, runs: await listEvalRuns({ batchId: batch.id, signal }),
          }))),
        ]);
        if (signal.aborted) return;
        setModel({ qualifications, batches: detailed });
        setReadError(null);
      } catch (failure) {
        if (signal.aborted) return;
        setReadError(failure.message);
      }
      if (working && !signal.aborted) timer = setTimeout(read, 2000);
    };
    read();
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, [active, role, cases, refresh]);

  const linked = model.batches.some(batch => batch.id === batchId);
  useEffect(() => {
    if (active && linked) focused.current?.scrollIntoView?.({ block: 'nearest' });
  }, [active, batchId, linked]);

  const groups = new Map();
  for (const row of model.qualifications) {
    if (role && row.role !== role) continue;
    if (!groups.has(row.role)) groups.set(row.role, []);
    groups.get(row.role).push(row);
  }
  const agentOf = (id) => agents.find((agent) => agent.id === id);
  const selectedRows = selection ? groups.get(selection.role) ?? [] : [];
  const selectedRow = selection && selectedRows.find((row) => row.agentId === selection.agentId);
  const selectedChoices = selectedRow ? choicesFor(selectedRow, selectedRows, agentOf(selection.agentId)) : [];
  const chosen = selectedChoices.find((choice) => choice.effort === selection?.effort);

  const evaluate = async () => {
    setStarting(true);
    setStartError(null);
    try {
      const [batch] = await startEvalBatches({
        agentId: selection.agentId, effort: selection.effort, roles: [selection.role],
      });
      noteEvalBatchesStarted([batch]);
      showToast({ type: 'success', message: `Evaluation queued for ${batch.agentName}` });
      setSelection(null);
      setRefresh((value) => value + 1);
    } catch (failure) {
      setStartError(failure.message);
      showToast({ type: 'error', message: failure.message });
    } finally {
      setStarting(false);
    }
  };

  const cancel = async (batch) => {
    setCancelling((ids) => [...ids, batch.id]);
    try {
      const cancelled = await cancelEvalBatch(batch.id);
      showToast({ type: 'success', message: `Evaluation cancelled for ${cancelled.agentName}` });
      setRefresh((value) => value + 1);
    } catch (failure) {
      showToast({ type: 'error', message: failure.message });
    } finally {
      setCancelling((ids) => ids.filter((id) => id !== batch.id));
    }
  };

  return (
    <section className="pipeline-section">
      <h3>Agent qualifications</h3>
      {readError && <p role="alert" className="pipeline-error">{readError}</p>}
      {[...groups].map(([name, rows]) => {
        const sortedRows = [...rows].sort(compareRows);
        return (
          <div className="eval-table-scroll" key={name}>
            <table className="eval-qualifications" aria-label={`${name} agents`}>
              <caption>{name}</caption>
              <thead><tr>
                <th scope="col">Agent</th><th scope="col">Effort</th><th scope="col">Qualification</th>
                <th scope="col">Cases passed</th><th scope="col">Total time</th><th scope="col">Date</th><th scope="col">Action</th>
              </tr></thead>
              <tbody>{sortedRows.map((row) => {
                const first = sortedRows.find((entry) => entry.agentId === row.agentId) === row;
                const choices = first ? choicesFor(row, rows, agentOf(row.agentId)) : [];
                const available = choices.some((choice) => choice.reason === null);
                return (
                  <tr key={JSON.stringify([row.agentId, row.effort])}>
                    <th scope="row">{row.agentName}</th>
                    <td>{row.effort ?? 'CLI default'}</td>
                    <td>{LABELS[row.qualification]}</td>
                    <td>{row.casesPassed} of {row.casesTotal}</td>
                    <td>{row.at !== null || row.casesPassed > 0 ? duration(row.totalMedianActiveMs / 1000) : '—'}</td>
                    <td>{row.at === null ? '—' : <time dateTime={row.at}>{row.at.slice(0, 10)}</time>}</td>
                    <td>{first && <>
                      <Button aria-label={`Evaluate ${row.agentName} for ${name}`} disabled={!available} onClick={() => {
                        const initial = choices.find((choice) => choice.effort === row.effort) ?? choices[0];
                        setSelection({ role: name, agentId: row.agentId, effort: initial.effort });
                        setStartError(null);
                      }}>Evaluate</Button>
                      {!available && row.cannotEvaluateReason && <div>{row.cannotEvaluateReason}</div>}
                    </>}</td>
                  </tr>
                );
              })}</tbody>
            </table>
          </div>
        );
      })}

      {model.batches.filter((batch) => !role || batch.role === role).map((batch) => (
        <article className="pipeline-eval-case" key={batch.id} ref={batch.id === batchId ? focused : null}>
          <div className="pipeline-eval-case-head">
            <h4>{batch.role} · {batch.agentName} · {batch.profile.effort ?? 'CLI default'}</h4>
            <span className="pipeline-eval-state">{batch.state}</span>
            <Button aria-label={`Cancel ${batch.agentName} evaluation for ${batch.role}`}
              disabled={cancelling.includes(batch.id)} onClick={() => cancel(batch)}>Cancel</Button>
          </div>
          {batch.cases.map((entry) => (
            <div key={entry.caseId}>
              <strong>{entry.name}</strong> <span className="pipeline-eval-state">{entry.result}</span>
              {batch.runs.filter((run) => run.caseId === entry.caseId).map((run) => (
                <React.Fragment key={run.id}>{renderRun(run)}</React.Fragment>
              ))}
            </div>
          ))}
        </article>
      ))}

      {selectedRow && (
        <Dialog title={`Evaluate ${selectedRow.agentName} for ${selectedRow.role}`} busy={starting} onClose={() => setSelection(null)}
          footer={<Button variant="primary" disabled={starting || chosen?.reason !== null} onClick={evaluate}>Start evaluation</Button>}>
          <Field label="Effort" hint={chosen?.reason}>
            <Select label="Effort" value={selection.effort ?? ''} disabled={starting || selectedChoices.length < 2}
              onChange={(effort) => setSelection({ ...selection, effort: effort || null })}>
              {selectedChoices.map(({ effort }) => <option key={effort ?? ''} value={effort ?? ''}>{effort ?? 'CLI default'}</option>)}
            </Select>
          </Field>
          <p>Estimated agent time: {duration(selectedRow.estimatedSec)}</p>
          {startError && <p role="alert" className="pipeline-error">{startError}</p>}
        </Dialog>
      )}
    </section>
  );
}
