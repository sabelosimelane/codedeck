import React, { createContext, useContext, useEffect, useState } from 'react';
import { Gauge } from 'lucide-react';
import { performanceCards, performanceRuns } from '../../utils/performanceApi';
import { duration } from './builder/ImprovementProposal';
import './performance-signals.css';

const Signals = createContext(null);
const levels = { action: 'Action needed', watch: 'Watch', learning: 'Learning', stable: 'Stable' };

async function collect(load, query, signal, visit) {
  for (let page = 0; !signal.aborted; page++) {
    const result = await load({ ...query, page, size: 100, signal });
    if (signal.aborted || visit(result.data) || !result.page.hasNextPage) return;
  }
}

async function readWarnings(cards, signal) {
  const warnings = new Map();
  for (const card of cards) {
    if (!card.active) continue;
    let remaining = card.active;
    const { workflowId, revision, purpose } = card;
    await collect(performanceRuns, { workflowId, revision, purpose }, signal, (rows) => {
      for (const row of rows) {
        if (row.status === 'pending' || row.status === 'running') remaining--;
        if (row.status === 'running' && row.issue) warnings.set(row.id, { row, median: card.medianActiveMs });
      }
      return remaining <= 0;
    });
  }
  return warnings;
}

export function PerformanceProvider({ children }) {
  const [state, setState] = useState(null);
  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    let timer;
    async function refresh() {
      const cards = [];
      try {
        await collect(performanceCards, { purpose: 'work' }, signal, (rows) => {
          cards.push(...rows);
        });
        if (signal.aborted) return;
        const count = new Set(
          cards.filter((c) => ['action', 'watch'].includes(c.level)).map((c) => c.workflowId),
        ).size;
        let warnings;
        try {
          warnings = await readWarnings(cards, signal);
        } catch {
          warnings = null;
        }
        if (!signal.aborted) setState({ cards, count, warnings });
      } catch {
        if (!signal.aborted) setState({ error: true });
      } finally {
        if (!signal.aborted) timer = setTimeout(refresh, 30000);
      }
    }
    refresh();
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, []);
  return <Signals.Provider value={state}>{children}</Signals.Provider>;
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
      title={label + ' · Work runs across all revisions'}
    >
      <Gauge size={16} aria-hidden="true" />
      {!compact && 'Performance'}
      {(state?.error || count > 0) && <b>{state.error ? '!' : count}</b>}
    </button>
  );
}

export function WorkflowHealth({ workflow }) {
  const state = useContext(Signals);
  if (!state) return null;
  if (state.error) return <span className="pipeline-item-meta">Performance unavailable</span>;
  const c = state.cards.find((c) => c.workflowId === workflow.id && c.revision === workflow.revision);
  if (!c) return <span className="pipeline-item-meta">Awaiting revision data</span>;
  const rate = c.settled
    ? Math.round((100 * c.completed) / c.settled) + '% complete (' + c.completed + '/' + c.settled + ')'
    : 'No outcomes';
  return (
    <span className="pipeline-item-meta performance-health" data-level={c.level} title={c.reason}>
      {levels[c.level]} · {rate} · Median active {duration(c.medianActiveMs)}
    </span>
  );
}

export function RunPerformanceWarning({ run }) {
  const state = useContext(Signals);
  if (!state || run.status !== 'running') return null;
  if (!state.warnings) return <span className="pipeline-run-muted">Timing check unavailable</span>;
  const warning = state.warnings.get(run.id);
  return warning ? (
    <span role="status" className="performance-warning" title={warning.row.issue}>
      Slow run · {duration(warning.row.activeMs)} active vs {duration(warning.median)} median
    </span>
  ) : null;
}
