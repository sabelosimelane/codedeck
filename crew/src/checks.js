/**
 * Focused checks shared between the members of an adaptive round (Spec §6.3, §8.4). A check that is
 * running is waited for, and a passing receipt is reused, only while the claim of whoever asks and
 * every material input still hold. Everything else runs, and the journal says why.
 */
import { mkdirSync, realpathSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { checkKey, compareIdentity, readIdentity, validateCheck } from './check-identity.js';
import { Refused } from './board/errors.js';
import { checkedRecord, detailOf } from './board/reuse-records.js';
import { insert, readRows, update } from './board/rows.js';
import { lastLines } from './command.js';
import { argvOf, readResult, runFocused } from './focused-test.js';
import { gitOutput } from './git.js';
import { absolute, demand, isObject, text } from './guard.js';

const TAIL = 40;
const NEXT = {
  credited: 'Use this result. Do not run the test again while its inputs stay as they are.',
  fail: 'The test failed. Work on the cause, or cite this check as evidence.',
  skip: 'The test was skipped, which proves nothing. Make it run.',
  error: 'No result: the one named test did not run to a pass or a failed assertion. Look at the output, then check the file, the name and the runner.',
  interrupted: 'The check was interrupted and proves nothing. Ask for it again.',
  unstable: 'The files changed while the check ran, so it counts for nobody. Ask for it again when they are at rest.',
  conflict: 'It passed, but the same test has failed on the same inputs. It counts for nobody until the cause of the difference is found.',
  stale: 'Your inputs changed while you waited, so this result is not yours. Ask for the check again.',
};

/** A path as check-identity.js and the journal take it. Git allows more. */
const recordable = file => file.length <= 1000 && !/[\u0000-\u001f\u007f\\]/.test(file);

/** A test needs no access to the board, and what it prints is given to other members. */
function withoutBoard(env) {
  const { CREW_SOCKET: _socket, CREW_TOKEN: _token, ...rest } = env;
  return rest;
}

export function createChecks({
  db, runId, now, currentLink, board, home, environment, processes, signal = () => undefined, execute = runFocused,
}) {
  demand(isObject(db) && typeof db.prepare === 'function', 'createChecks: db must be an open database');
  text(runId, 'createChecks: runId');
  demand(typeof now === 'function', 'createChecks: now must be a function');
  demand(typeof currentLink === 'function', 'createChecks: currentLink must be a function');
  demand(typeof board?.authoriseCheck === 'function', 'createChecks: board must say who may check');
  absolute(home, 'createChecks: home');
  demand(typeof environment === 'function', 'createChecks: environment must be a function');
  demand(typeof signal === 'function', 'createChecks: signal must be a function');
  demand(typeof execute === 'function', 'createChecks: execute must be a function');

  /** Checks this program runs now, by their id. */
  const running = new Map();

  const event = (actor, kind, subject, fields) => insert(db, 'events', {
    run_id: runId, at: now().toISOString(), actor, kind, subject, detail: detailOf(kind, fields),
  });
  const events = kind => readRows(db, 'events', { run_id: runId, kind });
  const transaction = work => db.transaction(work).immediate();

  function nextId() {
    const where = { run_id: runId, name: 'check' };
    const [counter] = readRows(db, 'counters', where);
    if (counter) update(db, 'counters', where, { next: counter.next + 1 });
    else insert(db, 'counters', { ...where, next: 2 });
    return `C${counter?.next ?? 1}`;
  }

  /** Every run of this check for the workflow run under way, the newest first; `result` is null while it runs. */
  function history(key) {
    const workflow = currentLink()?.workflowRunId ?? null;
    const results = new Map(events('check_result').map(row => [row.subject, checkedRecord(row)]));
    return events('check_run').map(row => ({ id: row.subject, ...checkedRecord(row) }))
      .filter(row => row.key === key && (row.link?.workflowRunId ?? null) === workflow)
      .map(row => ({ ...row, result: results.get(row.id) ?? null })).reverse();
  }

  async function compare(worktree, before, after) {
    const changedFiles = before.tree === after.tree ? []
      : (await gitOutput(worktree, ['diff-tree', '-r', '-z', '--name-only', '--no-renames', before.tree, after.tree])).split('\0').filter(Boolean);
    // A change that cannot be written down proves nothing: without its files the comparison names the dependency map.
    return compareIdentity({ before, after, changedFiles: changedFiles.every(recordable) ? changedFiles : [] });
  }

  const passed = ({ result }) => result?.result === 'pass' && result.stable;
  const failed = ({ result }) => result?.result === 'fail' && result.stable;

  /** Who asks, with the claim it asks for. Refused by the board when it has none. A piece claimed again is another claim. */
  function authorise(who) {
    const asked = board.authoriseCheck(who);
    return { ...asked, generation: events('claim').filter(row => row.subject === asked.piece.id).length };
  }
  function stillHolds(who, asked) {
    const { piece, generation } = authorise(who);
    if (piece.id !== asked.piece.id || generation !== asked.generation) {
      throw new Refused(`your claim of ${asked.piece.id} ended while the check ran: its result is not yours`);
    }
  }

  async function identify({ run, member }, check) {
    const env = await environment(member);
    demand(isObject(env), 'createChecks: environment must give an object');
    return { env, identity: await readIdentity({
      worktree: member.worktree, check, planFile: run.phase_source, integration: board.read(runId).run.integration_commit, env,
    }) };
  }

  /** The folder to run in. A link in the checkout must not lead out of it. */
  function folderOf(worktree, check) {
    const root = realpathSync(worktree);
    for (const entry of [check.cwd, check.file]) {
      let real;
      try {
        real = realpathSync(path.join(root, entry));
      } catch (error) {
        if (!['ENOENT', 'ENOTDIR'].includes(error.code)) throw error;
        throw new Refused(`${entry} is not in your worktree`);
      }
      if (real !== root && !real.startsWith(root + path.sep)) throw new Refused(`${entry} leads out of your worktree`);
    }
    return path.join(root, check.cwd);
  }

  function keepOutput(id, output) {
    const folder = path.join(home, 'runs', runId, 'checks');
    mkdirSync(folder, { recursive: true, mode: 0o700 });
    const file = path.join(folder, `${id}.log`);
    writeFileSync(file, output, { mode: 0o600 });
    return `Whole output: ${file}\nLast lines:\n${lastLines(output, TAIL).join('\n')}`;
  }

  /** Runs it and records what came of it. It always settles with a result, or rejects when that cannot be recorded. */
  async function perform(id, asked, check, { env, identity }, { cwd, argv }) {
    const link = currentLink();
    const started = performance.now();
    let result;
    let exitCode = null;
    let output = '';
    try {
      const ran = await execute({ argv, cwd, env: withoutBoard(env), processes, signal: signal() });
      ({ output } = ran);
      exitCode = ran.code;
      if (ran.ended === 'interrupted') result = 'interrupted';
      else if (ran.ended) {
        result = 'error';
        output += `\nEnded by the crew: ${ran.ended === 'timeout' ? 'it took too long' : 'it printed too much'}`;
      } else result = readResult({ runner: check.runner, file: check.file, name: check.name, code: ran.code, signal: ran.signal, output });
    } catch (error) {
      result = 'error';
      output += `\n${error.message}`;
    }
    const durationMs = Math.ceil(performance.now() - started);
    let stable = false;
    try {
      const after = await identify(asked, check);
      stable = (await compare(asked.member.worktree, identity, after.identity)).same;
    } catch (error) {
      // A worktree that can no longer be read has not kept its inputs: nobody is credited.
      output += `\nIts inputs could not be read again: ${error.message}`;
    }
    const told = result === 'pass' ? null : keepOutput(id, output);
    transaction(() => event('service', 'check_result', id, { link, round: asked.run.round, result, exitCode, durationMs, stable }));
    return { result, stable, output: told };
  }

  function begin(asked, check, key, read, command, { why, previous, changed }) {
    const id = transaction(() => {
      const next = nextId();
      event(asked.member.id, 'check_run', next, {
        link: currentLink(), round: asked.run.round, request: check, key, identity: read.identity, why, previous, changed,
      });
      return next;
    });
    const done = perform(id, asked, check, read, command).finally(() => running.delete(id));
    running.set(id, done);
    done.catch(() => {
      // Whoever waits gets the failure. A run nobody waits for any more must not end the program.
    });
    return { id, done };
  }

  /** The newest receipts that speak about these very inputs, compared once each. Reads nothing after its last wait. */
  async function comparisons(key, worktree, identity, known = new Map()) {
    for (;;) {
      const rows = history(key);
      const unknown = rows.filter(row => !known.has(row.id));
      if (unknown.length === 0) return rows.map(row => ({ ...row, compared: known.get(row.id) }));
      for (const row of unknown) known.set(row.id, await compare(worktree, row.identity, identity));
    }
  }
  const conflicting = rows => rows.some(row => row.compared.same && failed(row));

  function reply(id, how, outcome, { credited, changed = [], previous = null, conflict = false }) {
    const { result, stable, output } = outcome;
    let next = result;
    if (credited) next = 'credited';
    else if (how === 'stale' && changed.length > 0) next = 'stale';
    else if (['pass', 'fail'].includes(result) && !stable) next = 'unstable';
    else if (result === 'pass' && conflict) next = 'conflict';
    demand(Object.hasOwn(NEXT, next), 'a check without credit needs a reason');
    return { check: id, how, result, credited, changed, previous, output, next: NEXT[next] };
  }

  async function attach(who, asked, check, key, id) {
    const outcome = await running.get(id);
    const { worktree } = asked.member;
    const mine = await identify(asked, check);
    const rows = await comparisons(key, worktree, mine.identity);
    // Nothing is waited for from here to the record.
    stillHolds(who, asked);
    const { same, changed, comparison } = rows.find(row => row.id === id).compared;
    const current = same && outcome.stable;
    const how = current ? 'attached' : 'stale';
    const conflict = conflicting(rows);
    transaction(() => event(asked.member.id, 'check_use', id, {
      link: currentLink(), round: asked.run.round, how, changed: same ? [] : changed, comparison: current ? comparison : null,
    }));
    return reply(id, how, outcome, { credited: current && outcome.result === 'pass' && !conflict, changed: same ? [] : changed, conflict });
  }

  async function test(who, given) {
    const check = validateCheck(given);
    const asked = authorise(who);
    const command = { cwd: folderOf(asked.member.worktree, check), argv: argvOf(check) };
    const key = checkKey(check);
    const read = await identify(asked, check);
    const rows = await comparisons(key, asked.member.worktree, read.identity);

    // From here to the record nothing is waited for: two requests cannot both find nothing running.
    stillHolds(who, asked);
    const same = rows.filter(row => row.compared.same);
    let reason;
    if (check.purpose === 'repeat') reason = { why: 'repeat', previous: rows[0]?.id ?? null, changed: [] };
    else {
      const inFlight = same.find(row => running.has(row.id));
      if (inFlight) return attach(who, asked, check, key, inFlight.id);
      const receipt = conflicting(rows) ? undefined : same.find(passed);
      if (receipt) {
        transaction(() => event(asked.member.id, 'check_use', receipt.id, {
          link: currentLink(), round: asked.run.round, how: 'reused', changed: [], comparison: receipt.compared.comparison,
        }));
        return reply(receipt.id, 'reused', { ...receipt.result, output: null }, { credited: true });
      }
      if (rows.length === 0) reason = { why: 'first', previous: null, changed: [] };
      else if (same.length > 0) reason = { why: 'no_credit', previous: same[0].id, changed: [] };
      else reason = { why: 'invalidated', previous: rows[0].id, changed: rows[0].compared.changed };
    }

    const { id, done } = begin(asked, check, key, read, command, reason);
    const outcome = await done;
    const conflict = conflicting(await comparisons(key, asked.member.worktree, read.identity));
    stillHolds(who, asked);
    return reply(id, 'executed', outcome, {
      credited: outcome.result === 'pass' && outcome.stable && !conflict, changed: reason.changed, previous: reason.previous, conflict,
    });
  }

  /** Checks a killed crew never saw end. How long they ran is unknown. */
  function recover() {
    transaction(() => {
      const ended = new Set(events('check_result').map(row => row.subject));
      for (const row of events('check_run').filter(one => !ended.has(one.subject) && !running.has(one.subject))) {
        const { link, round } = checkedRecord(row);
        event('service', 'check_result', row.subject, { link, round, result: 'interrupted', exitCode: null, durationMs: null, stable: false });
      }
    });
  }

  /** Resolves when nothing runs any more. */
  async function idle() {
    while (running.size > 0) await Promise.allSettled(running.values());
  }

  return { test, recover, idle };
}
