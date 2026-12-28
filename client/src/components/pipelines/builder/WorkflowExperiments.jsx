import { experimentScope } from '../../../../../shared/workflow-experiments.mjs';
import { isAdaptiveWorkflow } from '../../../../../shared/adaptive-workflow.mjs';
import { useToast } from '../../ToastContext';
import React, { useEffect, useState } from 'react';
import { median, metricNames } from '../../../../../shared/workflow-improvements.mjs';
import { loadExperiments, savePlan, decideExperiment } from '../../../utils/workflowExperiments';
import { improvementAction } from '../../../utils/pipelinesApi';
import { duration } from './ImprovementProposal';
import './workflow-experiments.css';

const categories = ['regression', 'control', 'holdout', 'adversarial'];
const value = (metric, n) => (n === null ? 'Unavailable' : metric === 'activeMs' ? duration(n) : n);

function Plan({ workflow, data, busy, act }) {
  const { plan, agents, cases } = data;
  const [agentId, setAgent] = useState(plan?.agentId ?? '');
  const [challengerId, setChallenger] = useState(plan?.challengerId ?? '');
  const [developerId, setDeveloper] = useState(plan?.developerId ?? '');
  const [limit, setLimit] = useState(String(plan?.dailyLimit ?? 0));
  const [authorized, authorize] = useState(false);
  const [chosen, setChosen] = useState(() => new Map(plan?.cases.map((c) => [c.caseId, c.category])));
  const selected = cases
    .filter((c) => chosen.has(c.id))
    .map((c) => ({ caseId: c.id, category: chosen.get(c.id) }));
  const scope = experimentScope(workflow.nodes);
  const adaptive = isAdaptiveWorkflow(workflow);
  const saved = (id) => agents.some((a) => a.id === id);
  const canCompare = !adaptive && workflow.nodes.some((n) => n.role === 'Developer' && scope.tested.includes(n.name));
  const valid =
    scope.tested.length > 0 &&
    saved(agentId) &&
    (!adaptive || (developerId !== agentId && saved(developerId))) &&
    (!challengerId || (canCompare && challengerId !== agentId && agents.some((a) => a.id === challengerId))) &&
    selected.length >= 5 &&
    selected.length <= 20 &&
    categories.every((category) => selected.some((c) => c.category === category)) &&
    /^([1-9]|[1-3][0-9]|40)$/.test(limit) &&
    authorized;
  const stale = plan && plan.revision !== workflow.revision;
  return (
    <section>
      <div className="imp-heading">
        <h3>
          Automatic tests · {plan?.dailyLimit ? plan.dailyLimit + ' runs/day · r' + plan.revision : 'Off'}
        </h3>
        {plan?.dailyLimit > 0 && (
          <button disabled={busy} onClick={() => act(() => savePlan({ ...plan, dailyLimit: 0 }), 'Tests paused.')}>
            Pause tests
          </button>
        )}
      </div>
      <p>Test scope · {scope.tested.join(' → ') || 'No steps before the first gate'}</p>
      {scope.excluded.length > 0 && (
        <p>Tests stop before approval or delivery. Excluded · {scope.excluded.join(' → ')}</p>
      )}
      {data.issue && <p role="alert">{data.issue}</p>}
      {stale && <p>The workflow changed. Review the plan before enabling tests for this revision.</p>}
      <details open={!plan || stale}>
        <summary>Test plan for revision {workflow.revision}</summary>
        <p>
          Choose 5–20 ready cases with at least one of each type. Prompt trials use the same agent and
          starting commit. Each pair uses two workflow runs.
        </p>
        <div className="imp-filters">
          <label>
            {adaptive ? 'Independent verifier' : 'Saved agent'}
            <select
              value={agentId}
              onChange={(e) => {
                setAgent(e.target.value);
                if (e.target.value === challengerId) setChallenger('');
                if (e.target.value === developerId) setDeveloper('');
                authorize(false);
              }}
            >
              <option value="">Choose an agent</option>
              {agents.map((a) => (
                <option key={a.id} value={a.id}>
                  {a.name}
                </option>
              ))}
            </select>
          </label>
          {adaptive && (
            <label>
              Developer
              <select value={developerId} onChange={(e) => {
                setDeveloper(e.target.value);
                authorize(false);
              }}>
                <option value="">Choose a Developer</option>
                {agents.filter((a) => a.id !== agentId).map((a) => (
                  <option key={a.id} value={a.id}>{a.name}</option>
                ))}
              </select>
            </label>
          )}
          {canCompare && (
            <label>
              Compare Developer with
              <select value={challengerId} onChange={(e) => {
                setChallenger(e.target.value);
                authorize(false);
              }}>
                <option value="">No comparison</option>
                {agents.filter((a) => a.id !== agentId).map((a) => (
                  <option key={a.id} value={a.id}>{a.name}</option>
                ))}
              </select>
            </label>
          )}
          <label>
            Runs per day
            <input
              type="number"
              min="1"
              max="40"
              value={limit}
              onChange={(e) => {
                setLimit(e.target.value);
                authorize(false);
              }}
            />
          </label>
          <strong>
            {selected.length} cases · {2 * selected.length} runs per comparison
          </strong>
        </div>
        {challengerId && <p>Saving queues one comparison first under the same daily cap. Only Developer changes. Both presets run the same cases from identical starting commits. No automatic switch.</p>}
        {!cases.length && <p>No ready cases. Prepare and validate cases in Settings → Workflows → Evals.</p>}
        {selected.length < chosen.size && (
          <p>Some saved cases are unavailable and will be omitted when you save.</p>
        )}
        <div className="experiment-cases">
          {cases.map((c) => (
            <label key={c.id}>
              <span>
                {c.name} · {c.project} · {c.role} · r{c.revision}
              </span>
              <select
                aria-label={c.name}
                value={chosen.get(c.id) ?? ''}
                onChange={(e) => {
                  const next = new Map(chosen);
                  if (e.target.value) next.set(c.id, e.target.value);
                  else next.delete(c.id);
                  setChosen(next);
                  authorize(false);
                }}
              >
                <option value="">Exclude</option>
                {categories.map((k) => (
                  <option key={k} value={k}>
                    {k}
                  </option>
                ))}
              </select>
            </label>
          ))}
        </div>
        <div className="imp-actions">
          <p>
            Each CLI runs with local permissions in a fresh repository without OS sandboxing. Use only trusted
            cases and agents.
          </p>
          <label>
            <input type="checkbox" checked={authorized} onChange={(e) => authorize(e.target.checked)} />I
            authorize up to {limit} automated runs per day for r{workflow.revision}. Model charges may apply.
            This cap counts runs. Costs vary.
          </label>
          <button
            className="imp-primary"
            disabled={busy || !valid}
            onClick={() =>
              act(() =>
                savePlan({
                  workflowId: workflow.id,
                  revision: workflow.revision,
                  version: plan?.version ?? 0,
                  dailyLimit: Number(limit),
                  agentId,
                  ...(challengerId && !adaptive ? { challengerId } : {}),
                  ...(adaptive ? { developerId } : {}),
                  cases: selected,
                }),
                'Test plan saved.',
              )
            }
          >
            Save plan
          </button>
        </div>
      </details>
    </section>
  );
}

function Arm({ arm }) {
  if (!arm) return <td>Not run</td>;
  return (
    <td>
      <strong>{arm.status}</strong> · {arm.reason}
      <p>
        {duration(arm.activeMs)} · {arm.loops} loops · {arm.launches} launches · {arm.proofGaps} proof gaps ·{' '}
        {arm.missingFinalNotes} missing notes
      </p>
      <code>{arm.runId}</code>
      <div className="imp-refs">
        {arm.checks.map((c) => (
          <span key={c.id}>
            {c.id} {c.passed ? '✓' : '✗'}
          </span>
        ))}
      </div>
    </td>
  );
}

function Evidence({ row }) {
  const paired = row.pairs.filter((p) => p.current && p.candidate);
  return (
    <div className="experiment-report">
      <strong>
        {row.status} · {row.verdict} · {row.agentName}
      </strong>
      <p>{row.reason}</p>
      <p>Compared steps · {row.scope.tested.join(' → ')}</p>
      {row.scope.excluded.length > 0 && <p>Untested steps · {row.scope.excluded.join(' → ')}</p>}
      <div className="imp-pair">
        <div>
          Current · r{row.revision}
          <pre>{row.before}</pre>
        </div>
        <div>
          Candidate · {row.step}
          <pre>{row.after}</pre>
        </div>
      </div>
      <p>
        {paired.length}/{row.pairs.length} pairs measured · Median per run · Cost unavailable
      </p>
      <table>
        <thead>
          <tr>
            <th>Measure</th>
            <th>Current</th>
            <th>Candidate</th>
          </tr>
        </thead>
        <tbody>
          <tr>
            <th>Cases passed</th>
            {['current', 'candidate'].map((side) => (
              <td key={side}>
                {paired.filter((p) => p[side].status === 'passed').length}/{paired.length}
              </td>
            ))}
          </tr>
          {Object.entries(metricNames).map(([key, name]) => (
            <tr key={key}>
              <th>{name}</th>
              {['current', 'candidate'].map((side) => (
                <td key={side}>{value(key, median(paired.map((p) => p[side][key])))}</td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
      <details>
        <summary>Case evidence and run IDs</summary>
        <table>
          <thead>
            <tr>
              <th>Case and commit</th>
              <th>Current</th>
              <th>Candidate</th>
            </tr>
          </thead>
          <tbody>
            {row.pairs.map((pair) => (
              <tr key={pair.caseId}>
                <th>
                  {pair.name} · {pair.category}
                  <p>
                    <code>{pair.baseCommit}</code>
                  </p>
                </th>
                <Arm arm={pair.current} />
                <Arm arm={pair.candidate} />
              </tr>
            ))}
          </tbody>
        </table>
      </details>
    </div>
  );
}

function Proposal({ p, history, plan, workflow, busy, act }) {
  const [reason, setReason] = useState('');
  const [row, ...older] = history;
  const { draft: d, result } = p;
  const pending = p.status === 'pending';
  const stale = p.revision !== workflow.revision;
  const matches = row && row.revision === p.revision && row.after === d.change && row.step === d.step;
  const canApprove =
    plan?.dailyLimit > 0 && !stale && matches && row.status === 'complete' && row.verdict === 'recommend';
  return (
    <section>
      <small>
        Revision {p.revision} · {p.status}
      </small>
      <h4>{d.title}</h4>
      <p>{d.reason}</p>
      <p>
        Target · {metricNames[d.metric]} ↓ · Safeguard · {metricNames[d.safeguard]}
      </p>
      <details>
        <summary>Hypothesis and sources</summary>
        <p>Test · {d.test}</p>
        <p>Counterevidence · {d.counterevidence}</p>
        <div className="imp-refs">
          Source runs{' '}
          {d.citations.map((id) => (
            <code key={id}>{id}</code>
          ))}
        </div>
      </details>
      {row ? (
        <Evidence row={row} />
      ) : (
        <>
          <strong>Proposed instruction · {d.step}</strong>
          <pre>{d.change}</pre>
          {experimentScope(workflow.nodes).tested.includes(d.step) ? (
            <p>No comparison yet. Approval requires a completed recommendation.</p>
          ) : (
            <p>This step is outside the automatic test scope. Approval is blocked.</p>
          )}
        </>
      )}
      {older.map((r) => (
        <details key={r.id}>
          <summary>
            Previous comparison · {new Date(r.at).toLocaleString()} · {r.verdict}
          </summary>
          <Evidence row={r} />
        </details>
      ))}
      {p.reason && <p>{p.reason}</p>}
      {pending && (
        <>
          {stale && <p>Stale proposal · workflow is now at revision {workflow.revision}.</p>}
          <div className="imp-actions">
            {canApprove && (
              <button
                className="imp-primary"
                disabled={busy}
                onClick={() => act(() => decideExperiment(row, 'approve'), 'Workflow edit approved.', true)}
              >
                Approve workflow edit
              </button>
            )}
            {!stale &&
              matches &&
              plan?.dailyLimit > 0 &&
              plan.revision === p.revision &&
              row.verdict === 'inconclusive' &&
              ['complete', 'error', 'blocked', 'stale'].includes(row.status) && (
                <button disabled={busy} onClick={() => act(() => decideExperiment(row, 'retry'), 'More evidence requested.')}>
                  Request more evidence
                </button>
              )}
            <input
              aria-label="Rejection reason"
              placeholder="Reason for rejection"
              maxLength={1500}
              value={reason}
              onChange={(e) => setReason(e.target.value)}
            />
            <button
              disabled={busy || !reason.trim()}
              onClick={() =>
                act(
                  () =>
                    improvementAction('proposals/' + p.id + '/decision', {
                      action: 'dismiss',
                      reason: reason.trim(),
                    }),
                  'Proposal rejected.',
                )
              }
            >
              Reject
            </button>
          </div>
        </>
      )}
      {result && (
        <div className="imp-result">
          <strong>
            After adoption · {result.verdict} · {result.afterIds.length}/5 runs
          </strong>
          <p>
            {metricNames[d.metric]} · {value(d.metric, result.before)} → {value(d.metric, result.after)}
          </p>
          <p>
            {metricNames[d.safeguard]} · {value(d.safeguard, result.guardBefore)} →{' '}
            {value(d.safeguard, result.guardAfter)}
          </p>
          {result.verdict === 'regressed' && <p>Review the previous instruction for rollback.</p>}
        </div>
      )}
    </section>
  );
}

function Workspace({ workflow: saved, onChanged }) {
  const [data, setData] = useState(null);
  // The main dashboard only loads its definitions on open. A just-approved
  // prompt preserves the step layout and advances the revision for the next plan.
  const workflow = data
    ? {
        ...saved,
        revision: data.proposals.reduce(
          (revision, p) => (p.effectiveRevision > revision ? p.effectiveRevision : revision),
          saved.revision,
        ),
      }
    : saved;
  const [version, refresh] = useState(0);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [failed, setFailed] = useState(false);
  const { showToast } = useToast();
  useEffect(() => {
    const c = new AbortController();
    async function load() {
      try {
        const next = await loadExperiments(workflow.id, c.signal);
        if (!c.signal.aborted) {
          setData(next);
          setFailed(false);
        }
      } catch (e) {
        if (!c.signal.aborted) {
          setError(e.message);
          setFailed(true);
        }
      }
    }
    load();
    const timer = setInterval(load, 30000);
    return () => {
      clearInterval(timer);
      c.abort();
    };
  }, [workflow.id, version]);
  async function act(fn, done, approved = false) {
    setBusy(true);
    setError('');
    try {
      await fn();
      showToast({ type: 'success', message: done });
      if (approved) onChanged?.();
      setData(null);
      refresh((v) => v + 1);
    } catch (e) {
      setError(e.message);
      showToast({ type: 'error', message: e.message });
    } finally {
      setBusy(false);
    }
  }
  return (
    <>
      {error && <div role="alert">{error}</div>}
      {failed && (
        <button
          onClick={() => {
            setError('');
            refresh((v) => v + 1);
          }}
        >
          Refresh evidence
        </button>
      )}
      {!data && !failed && <p>Loading experiments…</p>}
      {data && (
        <>
          <Plan key={data.plan?.version ?? 0} {...{ workflow, data, act }} busy={busy || failed} />
          {data.history.filter((r) => r.challengerId).map((row) => (
            <section key={row.id}>
              <h3>Developer comparison · {row.before} vs {row.after}</h3>
              <Evidence row={row} />
            </section>
          ))}
          {!data.proposals.length && <p>No workflow changes proposed yet for this workflow.</p>}
          {data.proposals.map((p) => (
            <Proposal
              key={p.id}
              {...{ workflow, p, act }}
              busy={busy || failed}
              plan={data.issue ? null : data.plan}
              history={data.history.filter((r) => r.proposalId === p.id)}
            />
          ))}
        </>
      )}
    </>
  );
}

export default function WorkflowExperiments({ workflows, switcher, onChanged, initialWorkflow }) {
  const [selected, select] = useState(initialWorkflow);
  const workflow = workflows.find((w) => w.id === selected) ?? workflows[0];
  return (
    <main className="imp-page">
      <div className="imp-inner workflow-experiments">
        <header>
          <h2>Workflow experiments</h2>
          <p>Compare proposed edits on isolated tasks. Only your approval changes the workflow.</p>
        </header>
        {switcher}
        {workflow ? (
          <>
            <div className="imp-filters">
              <label>
                Workflow
                <select value={workflow.id} onChange={(e) => select(e.target.value)}>
                  {workflows.map((w) => (
                    <option key={w.id} value={w.id}>
                      {w.name} · r{w.revision}
                    </option>
                  ))}
                </select>
              </label>
            </div>
            <Workspace key={workflow.id + '-' + workflow.revision} {...{ workflow, onChanged }} />
          </>
        ) : (
          <p>Save a workflow to start testing.</p>
        )}
      </div>
    </main>
  );
}
