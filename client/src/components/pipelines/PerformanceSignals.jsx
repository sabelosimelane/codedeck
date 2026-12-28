import React, { createContext, useContext, useEffect, useRef, useState } from 'react';
import WorkflowAnalysis from './WorkflowAnalysis';
import RevisionHistory from './RevisionHistory';
import { Gauge } from 'lucide-react';
import { performanceCards, performanceRuns } from '../../utils/performanceApi';
import { duration } from './builder/ImprovementProposal';
import { categoryLabel, performanceLevels as levels } from './performanceLevels';
import './performance-signals.css';

const Signals = createContext(null);

async function collect(load, query, signal, visit) {
  for (let page = 0; !signal.aborted; page++) {
    const result = await load({ ...query, page, size: 100, signal });
    if (signal.aborted || visit(result.data) || !result.page.hasNextPage) return;
  }
}

async function readActive(cards, signal) {
  const live = new Map();
  for (const card of cards) {
    if (!card.active) continue;
    let remaining = card.active;
    const { workflowId, revision, purpose } = card;
    await collect(performanceRuns, { workflowId, revision, purpose }, signal, (rows) => {
      for (const row of rows) {
        if (row.status === 'pending' || row.status === 'running') {
          remaining--;
          live.set(row.id, { row, card });
        }
      }
      return remaining <= 0;
    });
  }
  return live;
}

// Seed the first sample with historical incidents already acknowledged. Keep
// dismissals only while the exact run, step and reason are still present.
function nextIncidents(previous, cards) {
  const next = new Map();
  for (const card of cards) {
    for (const issue of card.incidents) {
      // Elapsed time spans steps. Keep it in the run and Performance without interrupting each handoff.
      if (issue.reason === 'At least 2 hours active without a timing baseline') continue;
      const key = JSON.stringify([issue.runId, issue.step, issue.reason]);
      const dismissed = previous === null ? !issue.live : previous.get(key)?.dismissed === true;
      next.set(key, { card, issue, dismissed });
    }
  }
  return next;
}

function IncidentAlerts({ incidents, dismiss }) {
  if (!incidents) return null;
  const visible = Array.from(incidents).filter(([, entry]) => !entry.dismissed);
  if (!visible.length) return null;
  return (
    <aside className="performance-alerts" aria-label="Workflow alerts">
      {visible.map(([key, { card, issue }]) => (
        <section key={key} role="alert">
          <strong>
            {card.purpose === 'eval' && 'Evaluation · '}{card.name} · Revision {card.revision} · {issue.step} · {categoryLabel(issue.cause)}
          </strong>
          <div>
            Run <code title={issue.runId}>{issue.runId.slice(0, 8)}</code> · {issue.reason}
          </div>
          <div>{issue.action}</div>
          <button type="button" aria-label={'Dismiss alert for ' + issue.runId} onClick={() => dismiss(key)}>
            Dismiss
          </button>
        </section>
      ))}
    </aside>
  );
}

export function PerformanceProvider({ children }) {
  const [state, setState] = useState(null);
  const [incidents, setIncidents] = useState(null);
  function dismiss(key) {
    setIncidents((previous) =>
      previous.has(key) ? new Map(previous).set(key, { ...previous.get(key), dismissed: true }) : previous,
    );
  }
  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    let timer;
    async function refresh() {
      const all = [];
      try {
        await collect(performanceCards, {}, signal, (rows) => {
          all.push(...rows);
        });
        if (signal.aborted) return;
        const cards = all.filter((c) => c.purpose === 'work');
        const count = new Set(
          cards
            .filter(
              (c) =>
                (c.currentRevision && ['action', 'watch'].includes(c.level)) ||
                c.incidents.some((i) => i.live),
            )
            .map((c) => c.workflowId),
        ).size;
        setIncidents((previous) => nextIncidents(previous, all));
        let live;
        try {
          live = await readActive(cards, signal);
        } catch {
          live = null;
        }
        if (!signal.aborted) setState({ cards, count, live });
      } catch {
        if (!signal.aborted) setState({ error: true });
      } finally {
        if (!signal.aborted) timer = setTimeout(refresh, 10000);
      }
    }
    refresh();
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, []);
  return (
    <Signals.Provider value={state}>
      {children}
      {!state?.error && <IncidentAlerts incidents={incidents} dismiss={dismiss} />}
    </Signals.Provider>
  );
}

export function PerformanceButton({ compact, onClick }) {
  const state = useContext(Signals);
  const count = state?.count;
  const label =
    'Performance · ' +
    (!state
      ? 'Loading'
      : state.error
        ? 'Data unavailable'
        : count === 1
          ? '1 workflow needs attention'
          : count + ' workflows need attention');
  return (
    <button
      type="button"
      className="performance-link"
      onClick={onClick}
      aria-label={label}
      title={label + ' · Current work revisions and live incidents across revisions'}
    >
      <Gauge size={16} aria-hidden="true" />
      {!compact && 'Performance'}
      {(state?.error || count > 0) && <b>{state.error ? '!' : compact ? count : count + ' to review'}</b>}
    </button>
  );
}

export function WorkflowHealth({ workflow }) {
  const state = useContext(Signals);
  if (!state) return null;
  if (state.error) return <span className="pipeline-item-meta">Performance unavailable</span>;
  const c = state.cards.find((c) => c.workflowId === workflow.id && c.revision === workflow.revision);
  if (!c) return <span className="pipeline-item-meta">No work data · Check Evaluation for replays</span>;
  const rate = c.settled
    ? Math.round((100 * c.completed) / c.settled) + '% complete (' + c.completed + '/' + c.settled + ')'
    : 'No outcomes';
  return (
    <>
      <span className="pipeline-item-meta performance-health" data-level={c.level} title={c.reason}>
        {levels[c.level]} · {rate} · Median active {duration(c.medianActiveMs)}
      </span>
      <DefinitionHistory card={c} cards={state.cards} />
    </>
  );
}

export function RunPerformanceWarning({ run }) {
  const state = useContext(Signals);
  if (!state || run.status !== 'running') return null;
  if (!state.live) return <span className="pipeline-run-muted">Timing check unavailable</span>;
  const warning = state.live.get(run.id);
  if (warning?.row.issue && warning.row.issue !== 'Execution reached twice the recent median') {
    return (
      <span role="status" className="performance-warning">
        {warning.row.issue}
      </span>
    );
  }
  return warning?.row.issue ? (
    <span role="status" className="performance-warning" title={warning.row.issue}>
      Slow run · {duration(warning.row.activeMs)} active vs {duration(warning.card.medianActiveMs)} median
    </span>
  ) : null;
}

function DefinitionHistory({ card, cards }) {
  const dialog = useRef(null);
  const [open, setOpen] = useState(false);
  return (
    <div className="revision-panel">
      <button
        type="button"
        className="revision-toggle"
        aria-haspopup="dialog"
        onClick={() => {
          dialog.current.showModal();
          setOpen(true);
        }}
      >
        Revision history · {card.kaizen.verdict}
      </button>
      <dialog
        className="revision-dialog"
        ref={dialog}
        aria-label={card.name + ' revision history'}
        onClose={() => setOpen(false)}
        onKeyDown={(event) => {
          if (event.key === 'Escape') event.stopPropagation();
        }}
      >
        {open && <RevisionHistory card={card} cards={cards} onClose={() => dialog.current.close()} />}
      </dialog>
    </div>
  );
}

function AnalysisPanel({ card, cards, children }) {
  const [open, setOpen] = useState(false);
  return (
    <div className="revision-panel">
      <button type="button" className="revision-toggle" aria-expanded={open} onClick={() => setOpen(!open)}>
        {children}
        <span aria-hidden="true">{open ? '▴' : '▾'}</span>
      </button>
      {open && <WorkflowAnalysis card={card} cards={cards} />}
    </div>
  );
}

// The task record has a run ID, not the revision pinned at launch. Never guess
// from a workflow name or use the latest saved definition in its place.
export function RunPerformance({ run }) {
  const state = useContext(Signals);
  const active = state?.live?.get(run.id)?.card;
  const [lookup, setLookup] = useState(null);
  useEffect(() => {
    if (!state || state.error || active) return;
    const controller = new AbortController();
    const { signal } = controller;
    performanceCards({ runId: run.id, page: 0, size: 1, signal })
      .then(({ data }) => {
        if (!signal.aborted) setLookup({ id: run.id, card: data[0] });
      })
      .catch(() => {
        if (!signal.aborted) setLookup({ id: run.id, error: true });
      });
    return () => controller.abort();
  }, [state, active, run.id]);
  if (!state) return null;
  const matched = lookup?.id === run.id;
  if (state.error || (!active && matched && lookup.error))
    return <span className="pipeline-run-muted">Performance unavailable</span>;
  const c = active || (matched && lookup.card);
  if (!c)
    return (
      <span className="pipeline-run-muted">Performance · {matched ? 'Awaiting run data' : 'Loading…'}</span>
    );
  const cards = state.cards.some(
    (item) => item.workflowId === c.workflowId && item.revision === c.revision && item.purpose === c.purpose,
  )
    ? state.cards
    : [c, ...state.cards];
  return (
    <AnalysisPanel card={c} cards={cards}>
      <strong>Performance</strong>
      <b className="performance-health" data-level={c.level}>
        {levels[c.level]}
      </b>
      <span>
        Revision {c.revision} · {c.total} {c.total === 1 ? 'run' : 'runs'} · {c.userStops} stopped by user
      </span>
      <span>{c.settled ? c.completed + '/' + c.settled + ' completed' : 'No settled outcomes'}</span>
      <span>
        {c.timed < 5
          ? 'Establishing baseline (' + c.timed + '/5)'
          : 'Median active ' + duration(c.medianActiveMs)}
      </span>
      <span>{c.kaizen.bottleneck}</span>
    </AnalysisPanel>
  );
}

export function WorkflowRecommendations({ workflow, revision }) {
  const state = useContext(Signals);
  const [all, setAll] = useState(false);
  if (!state) return null;
  if (state.error) return <p role="alert">Workflow recommendations unavailable</p>;
  const selected = new Map();
  for (const c of state.cards) {
    if ((workflow && c.workflowId !== workflow) || (revision && c.revision !== Number(revision))) continue;
    const previous = selected.get(c.workflowId);
    if (!previous || previous.revision < c.revision) selected.set(c.workflowId, c);
  }
  const cards = state.cards.filter((c) => selected.get(c.workflowId) === c);
  return (
    <section className="workflow-recommendations" aria-label="Continuous improvement">
      <h3>Continuous improvement</h3>
      <p>
        Latest work revision per workflow unless a revision is selected. Uses full history, independent of the
        date range.
      </p>
      {cards.length === 0 && <p>No matching revision.</p>}
      {cards.slice(0, all ? cards.length : 3).map((c) => (
        <AnalysisPanel key={c.workflowId + '/' + c.revision} card={c} cards={state.cards}>
          <strong>{c.name}</strong>
          <span>Revision {c.revision}</span>
          <b className="performance-health" data-level={c.level}>
            {levels[c.level]}
          </b>
          <span>{c.kaizen.bottleneck}</span>
          <span>{c.kaizen.verdict}</span>
        </AnalysisPanel>
      ))}
      {cards.length > 3 && (
        <button type="button" onClick={() => setAll(!all)}>
          {all ? 'Show fewer' : 'Show all ' + cards.length + ' workflows'}
        </button>
      )}
    </section>
  );
}
