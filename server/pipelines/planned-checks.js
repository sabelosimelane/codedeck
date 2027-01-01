import { repairRecords, unfencedLines } from './verifier-repairs.js';
import { finishedPhases } from './developer-turns.js';
import { phaseLabel, phaseNames } from './review-scope.js';

// What a check of the Develop step covers and what it came to (spec 7.2, 7.3, 9.1). Pure: no database, Git or terminal.
// `turns` and `checks` are the run's own in order (run-turn-store.js), `phases` the breakdown of its progress source.
// A check is { kind, covered, finished }; each phase in it names the turn answerable for it, null when it was
// finished before the run.

const identity = ({ position, number, title }) => ({ position, number, title });
const same = (a, b) => a.position === b.position && a.number === b.number && a.title === b.title;
const among = (list, phase) => list.some(item => same(item, phase));
// A correction is typed into the terminal, which takes 4000 characters of it.
const NAMED_MAX = 2000;
const isOpen = phase => phase.tasksDone < phase.tasksTotal;
const byPosition = (a, b) => a.position - b.position;

/** The last turn that left the phase finished: its builder, or the one that repaired it. */
function answerableTurn(phase, turns, checks, finished) {
  const named = checks.flatMap(check => [...check.covered, ...check.reopened]).filter(item => same(item, phase) && item.turn !== null).map(item => item.turn);
  const left = turns.filter((turn, index) => among(turn.builtPhases, phase)
    || (turn.finishedBefore !== null && !among(turn.finishedBefore, phase) && among(turns[index + 1]?.finishedBefore ?? (index === turns.length - 1 ? finished : []), phase)));
  const last = Math.max(0, ...named, ...left.map(turn => turn.turn));
  return last === 0 ? null : last;
}

/** What a check that starts now is: planned while a phase is open, otherwise final over the whole plan. */
export function checkAtStart({ turns, checks, phases }) {
  if (!Array.isArray(turns)) throw new TypeError('checkAtStart: turns must be a list');
  if (!Array.isArray(checks)) throw new TypeError('checkAtStart: checks must be a list');
  if (phases !== null && !Array.isArray(phases)) throw new TypeError('checkAtStart: phases must be a list or null');
  const done = finishedPhases(phases);
  const answered = phase => ({ ...identity(phase), turn: answerableTurn(phase, turns, checks, done) });
  const finished = done.map(answered);
  if (!phases?.some(isOpen)) return { kind: 'final', covered: finished, finished };
  // A passed check settles what it covered. What a failed one covered or reopened stays for the next.
  const settled = [];
  const reopened = [];
  for (const check of checks) {
    if (check.result === 'passed') {
      settled.push(...check.covered);
      reopened.splice(0, reopened.length, ...reopened.filter(phase => !among(check.covered, phase)));
    } else reopened.push(...check.reopened.filter(phase => !among(reopened, phase)));
  }
  const built = turns.flatMap(turn => turn.builtPhases);
  const covered = [...built.filter(phase => !among(settled, phase) && !among(reopened, phase)), ...reopened];
  return { kind: 'planned', covered: covered.map(answered).sort(byPosition), finished };
}

/** The phases that were finished when the check started and have open tasks now, with how many. */
export const reopenedBy = (check, phases) => (phases ?? []).filter(isOpen).flatMap(phase => {
  const before = check.finished.find(item => same(item, phase));
  return before ? [{ ...identity(before), turn: before.turn, tasks: phase.tasksTotal - phase.tasksDone }] : [];
});

/**
 * The result a planned check states in its note, `CHECK <attempt> PASSED|REPAIRS`, held against the plan and
 * the repairs of the same note. `missing` says what to correct. A malformed REPAIR line throws, as it does elsewhere.
 */
export function checkResult({ content, attempt, check, phases }) {
  if (typeof content !== 'string') throw new TypeError('checkResult: content must be text');
  if (!Number.isSafeInteger(attempt) || attempt < 1) throw new TypeError('checkResult: attempt must be a positive integer');
  if (check?.kind !== 'planned') throw new TypeError('checkResult: only a planned check states a result line');
  const refuse = missing => ({ ok: false, missing });
  const forms = `CHECK ${attempt} PASSED or CHECK ${attempt} REPAIRS`;
  const lines = unfencedLines(content).map(line => line.trim()).filter(line => /^CHECK\b/.test(line));
  if (lines.length === 0) return refuse(`The note has no line ${forms}`);
  if (lines.length > 1) return refuse(`The note has ${lines.length} CHECK lines; keep exactly one: ${forms}`);
  const match = /^CHECK ([1-9]\d*) (PASSED|REPAIRS)$/.exec(lines[0]);
  if (!match) return refuse(`The CHECK line must read ${forms}, with nothing after it`);
  if (Number(match[1]) !== attempt) return refuse(`The CHECK line names attempt ${match[1]}, but this is attempt ${attempt}: write ${forms}`);
  if (phases === null) return refuse('The plan cannot be read, so the result cannot be held against its tasks; make it readable again');
  const reopened = reopenedBy(check, phases);
  const repairs = repairRecords(content, attempt).findings.map(finding => finding.split(' | ', 1)[0]);
  if (match[2] === 'PASSED') {
    // A phase this check covered that is not finished or not found again, or any phase it reopened itself.
    const unfinished = [...check.covered.filter(phase => !among(finishedPhases(phases), phase)), ...reopened.filter(phase => !among(check.covered, phase))];
    const named = phaseNames(unfinished);
    if (unfinished.length > 0) return refuse(`The note says PASSED, but these phases are not finished in the plan: ${named.length <= NAMED_MAX ? named : `${unfinished.length} phases, the first of them ${phaseLabel(unfinished[0])}`}`);
    if (repairs.length > 0) return refuse(`The note says PASSED, but it lists open repairs: ${repairs.join(', ')}`);
    return { ok: true, result: 'passed' };
  }
  // Only the phases of this check speak for it (spec 7.3): not one that was finished before the run or that an earlier
  // check settled, and not one that was renamed, removed or renumbered, which is no phase with an unticked task.
  if (repairs.length === 0 && !reopened.some(phase => among(check.covered, phase))) {
    return refuse(`The note says REPAIRS, but it names no repair in a REPAIR ${attempt} line and no phase this check covers has an unticked task now`);
  }
  return { ok: true, result: 'repairs' };
}
