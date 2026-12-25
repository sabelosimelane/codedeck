import React, { useCallback, useState } from 'react';
import { performanceRuns } from '../../utils/performanceApi';
import { duration } from './builder/ImprovementProposal';
import { Results, RunTable } from './builder/WorkflowPerformance';
import './workflow-analysis.css';

const rate = (count, total) =>
  total ? Math.round((100 * count) / total) + '% (' + count + '/' + total + ')' : 'N/A';
const time = (ms) => (ms === null ? 'N/A' : duration(ms));
const metrics = [
  ['Runs', (c) => c.total],
  ['Completed', (c) => rate(c.completed, c.settled)],
  ['Verified', (c) => rate(c.verified, c.settled)],
  ['Median active', (c) => time(c.medianActiveMs)],
  ['Median wait', (c) => time(c.medianWaitMs)],
  ['User stops', (c) => c.userStops],
  ['Interrupted', (c) => c.interrupted],
  ['Waiting', (c) => c.waiting],
  ['Looped runs', (c) => (c.settled ? c.looped : 'N/A')],
  ['Rounds', (c) => c.kaizen.loopRounds],
  ['At risk', (c) => (c.completed ? c.risks : 'N/A')],
  ['Unverified', (c) => (c.completed ? c.unknown : 'N/A')],
  ['Escapes', (c) => c.kaizen.escapes],
];

function Evidence({ card: { workflowId, revision, purpose }, periodFor }) {
  const [open, setOpen] = useState(false);
  const load = useCallback(
    (options) =>
      performanceRuns({
        workflowId,
        revision,
        purpose,
        ...options,
        ...(periodFor ? { period: periodFor() } : {}),
      }),
    [workflowId, revision, purpose, periodFor],
  );
  return (
    <div className="wa-evidence">
      <button type="button" aria-expanded={open} onClick={() => setOpen(!open)}>
        {open ? 'Hide runs' : 'Show runs'}
      </button>
      {open && (
        <Results label="runs" load={load}>
          {(runs) => <RunTable runs={runs} />}
        </Results>
      )}
    </div>
  );
}

export function Analysis({ card, cards, picked, onPick, periodFor }) {
  const history = cards
    .filter((c) => c.workflowId === card.workflowId && c.purpose === card.purpose)
    .sort((a, b) => b.revision - a.revision);
  const selected = history.find((c) => c.revision === picked) ?? card;
  const { revision, kaizen: k } = selected;
  const previous = history.find((c) => c.revision === k.previousRevision);
  return (
    <div className="workflow-analysis">
      <div className="wa-heading" aria-live="polite">
        <strong>
          Revision {revision}
          {k.previousRevision !== null && ' vs ' + k.previousRevision}
        </strong>
        <b data-verdict={k.verdict}>{k.verdict[0].toUpperCase() + k.verdict.slice(1)}</b>
        <span>{k.assessment}</span>
      </div>
      {k.previousRevision !== null && (
        <div className="wa-follow-up">
          <strong>Revision {k.previousRevision} target</strong>{' '}
          {previous && <span>{previous.kaizen.target}</span>} <span>{k.followUp}</span>
        </div>
      )}
      <dl>
        <div>
          <dt>Objective</dt>
          <dd>Finish more runs with verified results while reducing execution time and owner wait.</dd>
        </div>
        <div>
          <dt>Bottleneck</dt>
          <dd>{k.bottleneck}</dd>
        </div>
        <div>
          <dt>Hypothesis</dt>
          <dd>{k.hypothesis}</dd>
        </div>
        <div>
          <dt>Target</dt>
          <dd>{k.target}</dd>
        </div>
      </dl>
      <div className="wa-history" tabIndex={0} role="region" aria-label="Compare revisions">
        <table aria-label="Revision history">
          <thead>
            <tr>
              <th scope="col">Revision</th>
              {metrics.map(([label]) => (
                <th key={label} scope="col">
                  {label}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {history.map((c) => (
              <tr key={c.revision} data-selected={revision === c.revision}>
                <th scope="row">
                  <button
                    type="button"
                    aria-pressed={revision === c.revision}
                    onClick={() => onPick(c.revision)}
                  >
                    Revision {c.revision}
                  </button>
                  {k.previousRevision === c.revision && <small>Previous</small>}
                </th>
                {metrics.map(([label, read]) => (
                  <td key={label}>{read(c)}</td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {periodFor ? (
        <div className="wa-caption">
          Figures cover every run last updated in this time frame. Rates, looped runs and quality counts use
          its settled runs, without user stops, and medians its timed completions. The bottleneck, hypothesis
          and target look at its latest 10 settled runs. N/A means no sample.
        </div>
      ) : (
        <div className="wa-caption">
          <span>
            Rates, looped runs and quality counts cover up to 10 settled runs. User stops are excluded.
          </span>{' '}
          <span>
            Medians use up to 5 timed completions in that window. Other counts span the revision. N/A means no
            sample.
          </span>
        </div>
      )}
      <Evidence key={revision} card={selected} periodFor={periodFor} />
    </div>
  );
}

function UncontrolledAnalysis({ card, cards }) {
  const [picked, onPick] = useState(card.revision);
  return <Analysis card={card} cards={cards} picked={picked} onPick={onPick} />;
}

export default function WorkflowAnalysis({ card, cards }) {
  return (
    <UncontrolledAnalysis
      key={[card.workflowId, card.purpose, card.revision].join('/')}
      card={card}
      cards={cards}
    />
  );
}
