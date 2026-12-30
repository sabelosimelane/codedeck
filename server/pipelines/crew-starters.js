/** What the agents that take turns to start a crew run have to show for the runs they started. Pure. */
import { starterAdvice } from '../../shared/crew-starters.mjs';
import { isVerifierStep, verificationRequests } from './verification-requests.js';

/** The states in which a run no longer goes on by itself. */
const ENDED = ['complete', 'stopped', 'error', 'interrupted'];
const average = values => (values.length === 0 ? null : values.reduce((total, value) => total + value, 0) / values.length);

/**
 * How often the independent check sent the work of a run back, and whether the run was completed.
 * Null while that cannot be said: the run goes on, nobody checked it, it is an eval, or it is not
 * a run of this CodeDeck.
 */
export function checkedOutcome(run, noteStore) {
  if (run === null || run.purpose !== 'work' || !ENDED.includes(run.status)) return null;
  const { steps } = run.definition;
  const checked = [...noteStore.latestByStep(run.id).keys()]
    .some(index => isVerifierStep(run.definition, steps[index], index) && noteStore.lastWritten(run.id, index) !== null);
  if (!checked) return null;
  const rounds = new Set(verificationRequests(run, noteStore).map(({ stepIndex, attempt }) => `${stepIndex}:${attempt}`));
  return { sentBack: rounds.size, completed: run.status === 'complete' };
}

/** One row for each agent of the reply of `codedeck-crew starters`. `outcomeOf(workflowRunId)` is `checkedOutcome`. */
export function scoreStarters({ agents, runs }, outcomeOf) {
  const judged = runs.map(run => ({ ...run, outcome: run.workflowRunId === null ? null : outcomeOf(run.workflowRunId) }));
  const sentBackBy = rows => rows.map(({ outcome }) => outcome.sentBack);
  const checked = judged.filter(({ outcome }) => outcome !== null);
  return agents.map(({ name, provider, model, effort, efforts, startedWith, waiting }) => {
    const own = checked.filter(run => run.agent === name);
    const sentBack = sentBackBy(own);
    const others = sentBackBy(checked.filter(run => run.agent !== name));
    return {
      name, provider, model, effort, waiting,
      started: runs.filter(run => run.agent === name).length,
      sentBack,
      completed: own.filter(({ outcome }) => outcome.completed).length,
      agentMs: own.reduce((total, run) => total + run.agentMs, 0),
      othersAverage: average(others),
      ...starterAdvice({ sentBack, others, effort, efforts, startedWith }),
    };
  });
}
