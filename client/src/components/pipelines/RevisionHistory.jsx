import React, { useCallback, useState } from 'react';
import { performanceCards } from '../../utils/performanceApi';
import { TIME_FRAMES, customProblem, periodOf } from '../../utils/timeFrames';
import { Results } from './builder/WorkflowPerformance';
import { Analysis } from './WorkflowAnalysis';

const two = (number) => String(number).padStart(2, '0');
const dateInput = (date) => [date.getFullYear(), two(date.getMonth() + 1), two(date.getDate())].join('-');

export default function RevisionHistory({ card, cards, onClose }) {
  const [frame, setFrame] = useState('recent');
  const [ownerPick, setOwnerPick] = useState(card.revision);
  const [today] = useState(() => dateInput(new Date()));
  const [from, setFrom] = useState(() => {
    const date = new Date();
    date.setDate(date.getDate() - 29); // Today is the thirtieth day.
    return dateInput(date);
  });
  const [to, setTo] = useState(today);
  const problem = frame === 'custom' ? customProblem({ from, to }) : null;
  const periodFor = useCallback(() => periodOf({ id: frame, from, to }), [frame, from, to]);
  const load = useCallback(
    async ({ signal }) => {
      const all = [];
      const period = periodFor();
      let result;
      for (let page = 0; !signal.aborted; page++) {
        result = await performanceCards({
          workflowId: card.workflowId,
          purpose: card.purpose,
          period,
          page,
          size: 100,
          signal,
        });
        if (signal.aborted) return result;
        all.push(...result.data);
        if (!result.page.hasNextPage) break;
      }
      return {
        ...result,
        data: all,
        page: {
          currentPage: 0,
          size: Math.max(1, all.length),
          totalElements: all.length,
          totalPages: all.length ? 1 : 0,
          hasNextPage: false,
        },
      };
    },
    [card.workflowId, card.purpose, periodFor],
  );

  function analysis(available, withPeriod) {
    // The latest view also lists a revision that has not run yet. In a period it would only be noise.
    const visible = available.filter(
      (candidate) =>
        candidate.workflowId === card.workflowId &&
        candidate.purpose === card.purpose &&
        (!withPeriod || candidate.total > 0),
    );
    if (!visible.length) return <p>No runs in this time frame.</p>;
    const selected =
      visible.find((candidate) => candidate.revision === ownerPick) ??
      [...visible].sort((a, b) => b.revision - a.revision)[0];
    return (
      <Analysis
        card={selected}
        cards={visible}
        picked={selected.revision}
        onPick={setOwnerPick}
        periodFor={withPeriod ? periodFor : undefined}
      />
    );
  }

  return (
    <>
      <header className="revision-dialog-header">
        <strong>{card.name} · Revision history</strong>
        <div role="group" aria-label="Time frame" className="revision-time-frames">
          {TIME_FRAMES.map(({ id, label }) => (
            <button key={id} type="button" aria-pressed={frame === id} onClick={() => setFrame(id)}>
              {label}
            </button>
          ))}
        </div>
        {frame === 'custom' && (
          <div className="revision-custom-dates">
            <label>
              From{' '}
              <input type="date" value={from} max={today} onChange={(event) => setFrom(event.target.value)} />
            </label>
            <label>
              To <input type="date" value={to} max={today} onChange={(event) => setTo(event.target.value)} />
            </label>
          </div>
        )}
        <button type="button" onClick={onClose}>
          Close history
        </button>
      </header>
      <div className="revision-dialog-body">
        {frame === 'recent' ? (
          analysis(cards, false)
        ) : problem ? (
          <p role="alert">{problem}</p>
        ) : (
          <Results key={[frame, from, to].join('/')} load={load} label="revisions">
            {(loaded) => analysis(loaded, true)}
          </Results>
        )}
      </div>
    </>
  );
}
