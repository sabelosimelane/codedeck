/** How the agents of a crew profile do as they take turns to start its runs. The backend counts and judges. */
import React, { useEffect, useState } from 'react';
import { STARTER_MIN_RUNS, STARTER_ROTATIONS } from '../../../../shared/crew-starters.mjs';
import { readCrewStarters } from '../../utils/crewSettings';
import { shortEvalDuration } from '../../utils/evalQualification';
import { useToast } from '../ToastContext';
import { Note } from '../ui/index.jsx';
import { failureMessage } from './definitionForm';

/** Null while reading, then `{ agents, error }` of a saved profile. Null as the profile reads nothing; `version` reads again. */
export function useCrewStarters(profile, version) {
  const { showToast } = useToast();
  const [state, setState] = useState(null);
  useEffect(() => {
    setState(null);
    if (profile === null) return undefined;
    const controller = new AbortController();
    readCrewStarters(profile, { signal: controller.signal }).then(
      ({ data }) => { if (!controller.signal.aborted) setState({ agents: data, error: null }); },
      (failure) => {
        if (controller.signal.aborted) return;
        const message = failureMessage(failure);
        setState({ agents: [], error: message });
        showToast({ type: 'error', message });
      },
    );
    return () => controller.abort();
    // showToast is stable for the provider's lifetime; reading again on a new one is not wanted.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [profile, version]);
  return state;
}

const total = values => values.reduce((sum, value) => sum + value, 0);
const rounded = value => String(Math.round(value * 10) / 10);
const average = ({ sentBack }) => rounded(total(sentBack) / sentBack.length);

function recordWords({ started, sentBack, completed, agentMs, othersAverage }) {
  if (started === 0) return 'Has not started a run yet';
  const runs = `Started ${started} ${started === 1 ? 'run' : 'runs'}`;
  const checked = sentBack.length;
  if (checked === 0) return `${runs}, none checked yet`;
  const others = othersAverage === null ? '' : ` (others ${rounded(othersAverage)})`;
  return `${runs} · sent back per run: ${average({ sentBack })}${others} · completed ${completed} of ${checked} · ${shortEvalDuration(agentMs / checked)} a run`;
}

/** Why an agent is not holding its place, and what the owner can do about it. */
function warningWords(agent) {
  const action = agent.advice === 'replace' ? 'Replace it with another agent'
    : agent.nextEffort === null ? 'Choose a higher effort than its CLI takes by itself' : `Raise its effort to ${agent.nextEffort}`;
  return `its runs were sent back ${average(agent)}× on average, those of the others ${rounded(agent.othersAverage)}×. ${action}`;
}

/** What one member of the profile has to show, found by what it runs and not by its name. Nothing for one that is not saved like this. */
export function StarterRecord({ starters, member }) {
  const agent = starters?.agents.find(one => one.provider === member.provider && one.model === member.model && one.effort === member.effort);
  if (!agent) return null;
  const turn = !agent.waiting ? '' : starters.agents.filter(one => one.waiting).length === 1 ? ' · starts the next run' : ' · may start the next run';
  return (
    <span className="pipeline-item-meta pipeline-starter-record">
      {recordWords(agent)}{turn}
      {agent.advice !== null && <><br /><span className="pipeline-reliability-warning">{`Not holding its place: ${warningWords(agent)}.`}</span></>}
    </span>
  );
}

/** How the turns go and what is counted, or why that cannot be shown. */
export function StarterRule({ starters }) {
  if (starters?.error) return <p className="pipeline-hint" role="alert">How the agents did could not be read: {starters.error}</p>;
  if (!starters || starters.agents.length < 2) return null;
  return (
    <p className="pipeline-hint">
      {'They take turns to start a run: each starts once, in random order, and then a new order is drawn. What counts is how often the runs an agent started '
        + `were sent back by the independent check, over the last ${STARTER_ROTATIONS} rotations. After ${STARTER_MIN_RUNS} checked runs, one whose runs come back at least `
        + 'twice as often as those of the others, and at least once more each, is marked here. You decide what to do about it.'}
    </p>
  );
}

/** Before a run starts: the agents of its profile that are not holding their place. */
export function StarterWarnings({ profile }) {
  const starters = useCrewStarters(profile, 0);
  return (starters?.agents ?? []).filter(agent => agent.advice !== null)
    .map(agent => <Note key={agent.name} tone="warning">{`${agent.name} is not holding its place: ${warningWords(agent)} in Settings → Agents.`}</Note>);
}
