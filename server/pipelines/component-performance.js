import { isCrewLaunch } from '../crew-settings.js';
import { median } from './workflow-performance.js';

const key = (index, attempt) => index + ':' + attempt;
const version = (id, revision) => id + ':' + revision;
const label = (name, id, revision) => (name ? name + ' · ' : '') + id.slice(0, 8) + ' r' + revision;

// The assignment journal pins IDs and revisions. Recover a display name and launch type only
// from an exact version match, including when another run retained an earlier assignment.
function labelsFor(records) {
  const agents = new Map();
  const teams = new Map();
  for (const { steps, history } of records) {
    for (const { agent } of steps) {
      if (agent.assignment) agents.set(version(agent.id, agent.assignment.agentRevision), agent);
    }
    if (history.teamId) teams.set(version(history.teamId, history.teamRevision), history.teamName);
  }
  return { agents, teams };
}

function summary({ id, kind, name, samples }) {
  const all = [...samples.values()];
  const timed = all.filter(s => s.timed);
  const quality = value => all.filter(s => s.outcome.quality === value).length;
  return {
    id, kind, name, settled: all.length,
    completed: all.filter(s => s.outcome.status === 'complete' || s.outcome.reportDelivered).length,
    verified: quality('verified'), risks: quality('risk'), unknown: quality('unknown'),
    errors: all.filter(s => s.error).length, repeated: all.filter(s => s.repeated).length,
    timed: timed.length, medianActiveMs: median(timed, 'activeMs'), medianWaitMs: median(timed, 'waitMs'),
    runIds: [...samples.keys()],
  };
}

// All inputs are hydrated by the performance monitor, run store, assignment journal and run clock.
// One sample per component per workflow instance, regardless of how many steps or attempts it ran.
export function componentScores(workflow, records, runId) {
  const { agents, teams } = labelsFor(records);
  const groups = new Map();
  for (const { outcome, steps, events, history } of records) {
    if (runId !== undefined && outcome.id !== runId) continue;
    function sample(id, kind, name) {
      if (!groups.has(id)) groups.set(id, { id, kind, name, samples: new Map() });
      const { samples } = groups.get(id);
      if (!samples.has(outcome.id)) samples.set(outcome.id, {
        outcome, timed: outcome.activeMs !== null, activeMs: 0, waitMs: 0, error: false, repeated: false,
      });
      return samples.get(outcome.id);
    }
    const whole = [sample('0', 'workflow', workflow), sample('6:' + outcome.id, 'run', outcome.id)];
    const failed = outcome.status === 'error' || (outcome.status === 'stopped' && outcome.stopReason !== 'user');
    for (const s of whole) {
      s.error = failed;
      s.activeMs = outcome.activeMs;
      s.waitMs = outcome.waitMs;
    }

    function step(index) {
      if (!steps[index]) throw new Error('Invalid component step for run ' + outcome.id);
      return sample('1:' + String(index).padStart(2, '0'), 'step', (index + 1) + '. ' + steps[index].name);
    }

    const participants = new Map();
    for (const a of history.attempts) {
      const agentKey = version(a.agentId, a.agentRevision);
      const pinned = agents.get(agentKey);
      const kind = !pinned ? 'executor' : isCrewLaunch(pinned.launchCommand) ? 'crew' : 'agent';
      const list = [step(a.stepIndex), sample('2:' + agentKey, kind, label(pinned?.name, a.agentId, a.agentRevision))];
      if (a.teamId !== null) {
        const teamKey = version(a.teamId, a.teamRevision);
        list.push(sample('3:' + teamKey, 'team', label(teams.get(teamKey), a.teamId, a.teamRevision)));
      }
      participants.set(key(a.stepIndex, a.attempt), list);
      if (a.attempt > 1) for (const s of [...whole, ...list]) s.repeated = true;
    }

    // Account for time once per view. The owner clock is kept separate even during a retry.
    const observed = new Set();
    for (const [index, event] of events.entries()) {
      const active = event.status === 'running';
      const wait = ['needs_input', 'awaiting_approval'].includes(event.status);
      const error = event.status === 'error' || (failed && index === events.length - 1);
      if (!active && !wait && !error) continue;
      const ms = active || wait ? Date.parse(events[index + 1].at) - Date.parse(event.at) : 0;
      const attempt = key(event.step, event.attempt);
      const list = participants.get(attempt) ?? [step(event.step), sample('4', 'unattributed', 'No recorded assignment')];
      if (active || wait) observed.add(attempt);
      if (error) for (const s of whole) s.error = true;
      if (event.attempt > 1) for (const s of whole) s.repeated = true;
      for (const s of list) {
        if (error) s.error = true;
        if (event.attempt > 1) s.repeated = true;
        if (active) s.activeMs += ms;
        if (wait) s.waitMs += ms;
      }
    }
    // A recorded attempt with no clock must not make a participant look faster.
    for (const [attempt, list] of participants) {
      if (!observed.has(attempt)) for (const s of list) s.timed = false;
    }
  }
  return [...groups.values()].map(summary);
}
