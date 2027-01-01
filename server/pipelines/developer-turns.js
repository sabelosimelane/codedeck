import { isPhasesPerCheck } from '../../shared/pipeline-definitions.mjs';

// Whose turn it is to develop and when Develop hands over for a check. Pure: no database, Git or terminal.
// `phases` is the breakdown of the progress source (`parsePhaseProgress(...).phases`), or null without one.
// `turns` are the run's turns in order (run-turn-store.js).

const isPhaseId = value => value !== null && typeof value === 'object' && Number.isSafeInteger(value.position) && value.position >= 1
  && Number.isSafeInteger(value.number) && value.number >= 0 && typeof value.title === 'string';
const identity = ({ position, number, title }) => ({ position, number, title });
const same = (a, b) => a.position === b.position && a.number === b.number && a.title === b.title;
const among = (list, phase) => list.some(item => same(item, phase));
const isOpen = phase => phase.tasksDone < phase.tasksTotal;
const isFinished = phase => phase.tasksTotal > 0 && !isOpen(phase);

/** The phases with at least one task and no open one. */
export const finishedPhases = phases => (phases ?? []).filter(isFinished).map(identity);

/** The first turn that started from a readable plan says what was finished before the run: undefined when none did. */
const baseline = turns => turns.find(turn => turn.finishedBefore !== null)?.finishedBefore;
const onceFinished = turns => [...(baseline(turns) ?? []), ...turns.flatMap(turn => turn.builtPhases)];

/** The phases that became finished for the first time in this run and that no turn has been credited with. */
export function newlyBuiltPhases(phases, turns) {
  // Not known yet what was there before: then no phase can be said to be built in this run.
  if (turns.length > 0 && baseline(turns) === undefined) return [];
  return finishedPhases(phases).filter(phase => !among(onceFinished(turns), phase));
}

/** The open phases that count as built once they are finished: not one that a check reopened. */
export const unbuiltPhases = (phases, turns) => (phases ?? []).filter(phase => isOpen(phase) && !among(onceFinished(turns), phase));

/** Of the phases that were finished, those that have an open task now, with how many. */
export const reopenedPhases = (finished, phases) => (phases ?? []).filter(phase => isOpen(phase) && among(finished, phase))
  .map(phase => ({ ...identity(phase), tasks: phase.tasksTotal - phase.tasksDone }));

/** How many phases were built since Develop last handed over, whatever the check said. */
export function builtSinceCheck(turns) {
  const last = turns.findLastIndex(turn => turn.endReason === 'check');
  return turns.slice(last + 1).reduce((sum, turn) => sum + turn.builtPhases.length, 0);
}

function requireThat(ok, field, expected) {
  if (!ok) throw new TypeError(`handoverAfterPass: ${field} must be ${expected}`);
}

/**
 * What follows a pass of the Develop step: `same_turn` (another pass), `next_turn` (the next phase), or
 * `hand_over` to a `planned` or the `final` check. `built` counts the phases built since the last check,
 * this pass included.
 */
export function handoverAfterPass({ shape, everyPhases, kind, phase, phases, built, signal }) {
  requireThat(['paced', 'each_phase'].includes(shape), 'shape', 'paced or each_phase');
  requireThat(isPhasesPerCheck(everyPhases), 'everyPhases', 'a whole number from 1 to 20');
  requireThat(['build', 'repair', 'repair_and_build'].includes(kind), 'kind', 'build, repair or repair_and_build');
  requireThat(['CONTINUE', 'COMPLETE'].includes(signal), 'signal', 'CONTINUE or COMPLETE');
  requireThat(Number.isSafeInteger(built) && built >= 0, 'built', 'a whole number of 0 or more');
  requireThat(phases === null || Array.isArray(phases), 'phases', 'a list or null');
  requireThat(phase === null || isPhaseId(phase), 'phase', 'a phase or null');

  const planned = phases !== null && phases.length > 0;
  const handOver = { action: 'hand_over', check: planned && phases.some(isOpen) ? 'planned' : 'final' };
  if (kind === 'repair' || shape === 'each_phase' || signal === 'COMPLETE') return handOver;
  // Without phases nothing but the agent's own signal says that the work is done.
  if (!planned) return { action: 'same_turn' };
  if (handOver.check === 'final') return handOver;
  if (phase !== null && phases.some(item => same(item, phase) && isOpen(item))) return { action: 'same_turn' };
  return built >= everyPhases ? handOver : { action: 'next_turn' };
}

/** The turn that follows the ones the run had: its kind, why it starts, its phase and what is finished already. */
export function nextTurn(phases, turns) {
  const open = phases?.find(isOpen) ?? null;
  const last = turns.at(-1);
  // A check sent the run back although every task is ticked: what is left is its repairs.
  const repair = last?.endReason === 'check' && open === null && (phases?.length ?? 0) > 0;
  // Another agent takes over what the last one was at.
  const takesOver = last?.endReason === 'reassigned';
  const kind = takesOver ? last.kind : repair ? 'repair' : 'build';
  return { kind, reason: !last ? 'start' : takesOver ? 'reassigned' : repair ? 'repair' : 'next_phase',
    phase: kind === 'repair' ? null : open && identity(open), finishedBefore: finishedPhases(phases) };
}

/** What a finished pass comes to for the open turn: the phases it has built so far, and what follows. */
export function settlePass({ shape, checks, turns, phases, signal }) {
  const open = turns.at(-1);
  if (!open || open.endReason !== null) throw new TypeError('settlePass: the run has no open turn');
  const built = newlyBuiltPhases(phases, turns);
  const counted = builtSinceCheck(turns) + built.length;
  // The plan can be read for the first time: a new turn records what is finished by now.
  if (signal === 'CONTINUE' && baseline(turns) === undefined && phases?.some(isOpen)) return { action: 'next_turn', builtPhases: open.builtPhases, builtSinceCheck: counted };
  return { ...handoverAfterPass({ shape, everyPhases: checks.everyPhases, kind: open.kind, phase: open.phase, phases, built: counted, signal }),
    builtPhases: [...open.builtPhases, ...built], builtSinceCheck: counted };
}
