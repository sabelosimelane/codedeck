import React, { useEffect, useState } from 'react';
import { benchmarkClasses } from '../../../utils/benchmarkResponse';
import { benchmarkPage } from '../../../utils/pipelinesApi';

const rate = (value, hits, total) =>
  value === null ? 'unavailable' : (value * 100).toFixed(1) + '% (' + hits + '/' + total + ')';

function Metrics({ m }) {
  return (
    <>
      <div>
        {m.correct}/{m.total} correct · {m.falseAlarms} false alarms · {m.missed} missed · {m.falsePasses}{' '}
        unsupported passes · {m.abstentions} abstentions
      </div>
      <div>
        Precision {rate(m.precision, m.tp, m.tp + m.fp)} · Recall {rate(m.recall, m.tp, m.tp + m.fn)}
      </div>
    </>
  );
}

function Cases({ evaluation }) {
  const [filter, setFilter] = useState('');
  const [index, setIndex] = useState(0);
  const [attempt, retry] = useState(0);
  const [result, setResult] = useState(null);
  const [error, setError] = useState('');
  useEffect(() => {
    const c = new AbortController();
    setResult(null);
    setError('');
    benchmarkPage(evaluation, index, filter, c.signal)
      .then((page) => {
        if (!c.signal.aborted) setResult(page);
      })
      .catch((e) => {
        if (!c.signal.aborted) setError(e.message);
      });
    return () => c.abort();
  }, [evaluation, index, filter, attempt]);
  return (
    <>
      <label>
        Case class{' '}
        <select
          value={filter}
          onChange={(e) => {
            setFilter(e.target.value);
            setIndex(0);
          }}
        >
          <option value="">All classes</option>
          {benchmarkClasses.map((name) => (
            <option key={name}>{name}</option>
          ))}
        </select>
      </label>
      {error ? (
        <p role="alert">
          {error} <button onClick={() => retry(attempt + 1)}>Retry</button>
        </p>
      ) : !result ? (
        <p role="status">Loading comparisons…</p>
      ) : !result.data.length ? (
        <p role="status">No matching cases.</p>
      ) : (
        <>
          <div className="imp-actions">
            <button disabled={index === 0} onClick={() => setIndex(index - 1)}>
              Previous cases
            </button>
            <span role="status">
              Page {index + 1} of {result.page.totalPages}
            </span>
            <button disabled={!result.page.hasNextPage} onClick={() => setIndex(index + 1)}>
              Next cases
            </button>
          </div>
          {result.data.map((row) => (
            <section key={row.id}>
              <h5>
                {row.class} · {row.id} · Check {row.checkId}
              </h5>
              <p>{row.evidence}</p>
              <dl>
                {['workflow', 'delivery'].map((lane) => (
                  <React.Fragment key={lane}>
                    <dt>
                      {lane === 'workflow' ? 'Workflow' : 'Delivery'} · Expected {row[lane].expected}
                    </dt>
                    <dd>
                      Current r{row.rubricVersion} · {row[lane].current} → Candidate r{row.candidateVersion} ·{' '}
                      {row[lane].candidate}{' '}
                      {row[lane].candidate === row[lane].expected ? '(match)' : '(mismatch)'}
                    </dd>
                  </React.Fragment>
                ))}
              </dl>
            </section>
          ))}
        </>
      )}
    </>
  );
}
export default function ImprovementBenchmark({ value }) {
  const [open, setOpen] = useState(false);
  if (!value.id) return <p>Legacy benchmark · {value.count} cases. Evaluate again before adopting.</p>;
  return (
    <>
      <p role="status">
        Benchmark ·{' '}
        {value.stale
          ? 'Outdated results. Evaluate again before adopting.'
          : value.passed
            ? 'Qualified for adoption'
            : 'Not qualified'}{' '}
        · {value.count} labelled cases
      </p>
      {['workflow', 'delivery'].map((lane) => (
        <section key={lane}>
          <h4>{lane === 'workflow' ? 'Workflow reviewer' : 'Delivery reviewer'}</h4>
          <p>{value[lane].reason}</p>
          <dl>
            <dt>Current</dt>
            <dd>
              <Metrics m={value[lane].current} />
            </dd>
            <dt>Candidate</dt>
            <dd>
              <Metrics m={value[lane].candidate} />
            </dd>
          </dl>
        </section>
      ))}
      <button aria-expanded={open} onClick={() => setOpen(!open)}>
        {open ? 'Hide comparisons' : 'Compare cases'}
      </button>
      {open && <Cases evaluation={value.id} />}
    </>
  );
}
