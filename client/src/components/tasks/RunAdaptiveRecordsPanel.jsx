import React, { useCallback, useEffect, useRef, useState } from 'react';
import { listObjectiveRecords } from '../../utils/objectiveApi';
import './run-adaptive-records.css';

const KINDS = ['all', 'decision', 'work', 'hold', 'hypothesis', 'measurement', 'proof', 'progress'];
const KIND_LABELS = {
  all: 'All records',
  decision: 'Decisions',
  work: 'Work',
  hold: 'Holds',
  hypothesis: 'Hypotheses',
  measurement: 'Measurements',
  proof: 'Proof',
  progress: 'Progress',
};
const PAGE_SIZE = 10;

function formatMs(ms) {
  if (typeof ms !== 'number' || !Number.isFinite(ms)) return null;
  if (ms < 1000) return `${ms}ms`;
  const seconds = Math.round(ms / 1000);
  if (seconds < 60) return `${seconds}s`;
  return `${Math.floor(seconds / 60)}m ${seconds % 60}s`;
}

function recordSummary(record) {
  const parts = [];
  if (record.state) parts.push(record.state.replaceAll('_', ' '));
  else if (record.decision) parts.push(record.decision.replaceAll('_', ' '));
  else if (record.phase) parts.push(record.phase);
  else if (record.status) parts.push(record.status);
  else if (record.relation) parts.push(record.relation);
  if (record.code) parts.push(`reason: ${record.code.replaceAll('_', ' ')}`);
  if (record.reason) parts.push(`reason: ${record.reason.replaceAll('_', ' ')}`);
  return parts.join(' · ');
}

function recordDetails(record) {
  const details = [];
  if (record.criterionId) details.push(`Obligation: ${record.criterionId}`);
  if (record.pieceId) details.push(`Piece: ${record.pieceId}`);
  if (record.memberId ?? record.assignee) details.push(`Member: ${record.memberId ?? record.assignee}`);
  if (record.round !== null && record.round !== undefined) details.push(`Round: ${record.round}`);
  if (typeof record.gainMs === 'number') details.push(`Est. saved: ${formatMs(record.gainMs)}`);
  if (typeof record.withoutMs === 'number' && typeof record.withMs === 'number') {
    details.push(`Finish: ${formatMs(record.withMs)} vs ${formatMs(record.withoutMs)}`);
  }
  if (typeof record.stopLagMs === 'number') details.push(`Stop lag: ${formatMs(record.stopLagMs)}`);
  if (record.role) details.push(`Role: ${record.role}`);
  if (Array.isArray(record.missing) && record.missing.length > 0) {
    details.push(`Missing: ${record.missing.map(gap => gap.field).join(', ')}`);
  }
  if (Array.isArray(record.criteria) && record.criteria.length > 0) {
    details.push(`Obligations: ${record.criteria.map(item => item.id).join(', ')}`);
  }
  if (record.reused) details.push('Reused proof');
  return details;
}

/**
 * Snapshot-pinned, filterable live log of adaptive decisions, obligations, hypotheses,
 * stop acknowledgements, holds, proof and measurements for one run.
 * Does not duplicate owner acceptance (RunObjectivePanel) or hold answers (RunHoldsPanel).
 */
export default function RunAdaptiveRecordsPanel({ runId, updatedAt }) {
  const [kind, setKind] = useState('all');
  const [sort, setSort] = useState('seq,desc');
  const [page, setPage] = useState(0);
  const [state, setState] = useState({ data: null, error: null, loading: true });
  const latest = useRef(0);
  const throughSeqRef = useRef(undefined);

  const load = useCallback(async ({ resetSnapshot = false } = {}) => {
    const request = ++latest.current;
    const pin = resetSnapshot ? undefined : throughSeqRef.current;
    const targetPage = resetSnapshot ? 0 : page;
    setState(previous => ({ ...previous, loading: true }));
    try {
      const response = await listObjectiveRecords(runId, {
        page: targetPage,
        size: PAGE_SIZE,
        sort,
        ...(kind !== 'all' ? { kind } : {}),
        ...(pin !== undefined ? { throughSeq: pin } : {}),
      });
      if (request !== latest.current) return;
      if (resetSnapshot || throughSeqRef.current === undefined) throughSeqRef.current = response.throughSeq;
      if (resetSnapshot && page !== 0) setPage(0);
      setState({ data: response, error: null, loading: false });
    } catch (error) {
      if (request === latest.current) {
        setState(previous => ({ data: previous.data, error: error.message, loading: false }));
      }
    }
  }, [runId, kind, sort, page]);

  useEffect(() => {
    load();
  }, [load, updatedAt]);

  const { data, error, loading } = state;
  const rows = data?.data ?? [];
  const pageInfo = data?.page;
  const canGoBack = !loading && pageInfo?.currentPage > 0;
  const canGoForward = !loading && pageInfo?.hasNextPage === true;

  const onKindChange = (event) => {
    setKind(event.target.value);
    setPage(0);
  };

  const toggleSort = () => {
    setSort(previous => (previous === 'seq,desc' ? 'seq,asc' : 'seq,desc'));
    setPage(0);
  };

  const refresh = () => {
    if (loading) return;
    throughSeqRef.current = undefined;
    if (page !== 0) setPage(0);
    else load({ resetSnapshot: true });
  };

  return (
    <section
      aria-label="Adaptive activity"
      className="task-adaptive-records"
      data-stale={(data !== null && error !== null) || undefined}
    >
      <div className="task-adaptive-records-head">
        <strong>Adaptive activity</strong>
        <div className="task-adaptive-records-controls">
          <select aria-label="Filter records by kind" value={kind} onChange={onKindChange}>
            {KINDS.map(value => (
              <option key={value} value={value}>{KIND_LABELS[value]}</option>
            ))}
          </select>
          <button type="button" onClick={toggleSort}>
            {sort === 'seq,desc' ? 'Newest first' : 'Oldest first'}
          </button>
          <button type="button" aria-disabled={loading} onClick={refresh}>
            Refresh
          </button>
        </div>
      </div>

      {error !== null && (
        <div role="alert" className="pipeline-run-danger">
          {data === null
            ? `Adaptive activity could not be loaded: ${error}`
            : `The adaptive activity shown may be out of date: ${error}`}
        </div>
      )}

      {data === null && loading && (
        <span role="status" className="pipeline-run-muted">Loading…</span>
      )}

      {data !== null && rows.length === 0 && (
        <div className="pipeline-run-muted">No matching records in this snapshot.</div>
      )}

      {rows.length > 0 && (
        <ul className="task-adaptive-records-list" aria-label="Adaptive records">
          {rows.map(record => {
            const summary = recordSummary(record);
            const details = recordDetails(record);
            return (
              <li key={record.id} className="task-adaptive-record">
                <div className="task-adaptive-record-top">
                  <span>
                    <strong>{KIND_LABELS[record.kind] ?? record.kind}</strong>
                    {summary ? ` · ${summary}` : ''}
                  </span>
                  <span className="pipeline-run-muted">{`#${record.seq}`}</span>
                </div>
                {details.length > 0 && (
                  <div className="task-adaptive-record-meta">
                    {details.map((text, index) => (
                      <span key={index}>{text}</span>
                    ))}
                  </div>
                )}
              </li>
            );
          })}
        </ul>
      )}

      {pageInfo && (
        <div className="task-adaptive-records-pager">
          <span className="pipeline-run-muted">
            {`Page ${pageInfo.currentPage + 1} of ${Math.max(1, pageInfo.totalPages)} · ${pageInfo.totalElements} ${pageInfo.totalElements === 1 ? 'record' : 'records'} (through #${data.throughSeq})`}
          </span>
          <div className="task-adaptive-records-controls">
            <button
              type="button"
              aria-disabled={!canGoBack}
              onClick={() => { if (canGoBack) setPage(current => current - 1); }}
            >
              Previous
            </button>
            <button
              type="button"
              aria-disabled={!canGoForward}
              onClick={() => { if (canGoForward) setPage(current => current + 1); }}
            >
              Next
            </button>
          </div>
        </div>
      )}
    </section>
  );
}
