/**
 * The merge queue (Spec §11): a member's work goes into the integration commit, and the integration
 * into the run worktree, uncommitted. One merge at a time, its checks included.
 */
import { closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync, writeSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { testRepair } from './board/repair-proof.js';
import { Refused } from './board/errors.js';
import { changedRange } from './board/accountability.js';
import { changedFile, touches } from './board/paths.js';
import { tickTasks } from './board/units.js';
import { runCommand } from './command.js';
import { failingTests } from './failures.js';
import { forScheduling } from './investigation.js';
import { gitOutput } from './git.js';
import { absolute, demand, isObject, text } from './guard.js';
import { commitSnapshot, commitTree, snapshotTree, withTemporaryIndex } from './snapshot.js';

const CHECK_LINES = 100;

// Git emits file sections in the same order as --name-only for these two
// immutable trees. Avoid scraping quoted filenames or persisting patch text.
async function changedLines(worktree, base, head, paths) {
  if (!paths.length) return [];
  const diff = await gitOutput(worktree, ['diff', '--no-ext-diff', '--no-textconv', '--no-renames', '--no-color',
    '--unified=0', '--inter-hunk-context=0', base, head]);
  let index = -1;
  const changes = [];
  for (const match of diff.matchAll(/^diff --git |^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/gm)) {
    if (match[1] === undefined) {
      index += 1;
      continue;
    }
    const from = Number(match[1]);
    const count = Number(match[2] ?? '1');
    // Deletions and binary files have paths but no new lines to assign.
    if (count) changes.push(changedRange([index, from, from + count - 1], paths, 'git diff'));
  }
  demand(index + 1 === paths.length, 'git diff sections must agree with the changed files');
  return changes;
}

export const refName = (runId, name) => `refs/codedeck-crew/${runId.slice(0, 8)}/${name}`;
export const identityOf = (runId, member) => ({ run: runId.slice(0, 8), member });

// A developer runs the focused test in their own checkout. This is a report, never
// a command to execute. Independent acceptance belongs to the workflow verifier.
function withTestReport(summary, tested, checks) {
  const separator = typeof tested === 'string' ? tested.lastIndexOf('|') : -1;
  if (separator < 1 || !/^(?:[1-9]\d* )?passed$/i.test(tested.slice(separator + 1).trim())) {
    throw new Refused('Supply --tested "<targeted test command> | <N> passed" after the targeted tests pass.');
  }
  const command = tested.slice(0, separator).trim().replace(/\s+/g, ' ');
  // Catch common unscoped commands without interpreting a developer's shell syntax.
  const invocation = command.replace(/ --(?:workspace|maxWorkers) \S+/g, '');
  const bare = /^(?:(?:npx )?(?:vitest(?: run)?|jest)|node --test|npm (?:run )?(?:test|build)|pytest|(?:\.\/)?(?:mvnw?|gradlew?) test|make test)(?: --\S+)*$/;
  if (!invocation.includes(' ') || bare.test(invocation) || checks.piece.includes(command) || checks.final.includes(command)) {
    throw new Refused('Name the focused test target in --tested. The workflow verifier runs the full suite.');
  }
  const report = summary + '\nDeveloper-reported tests: ' + tested;
  if (report.length > 4000) throw new Refused('Shorten --summary and --tested to fit the 4000 character piece summary.');
  return report;
}

export function createMerge({ board, runId, home, services, inWorkflow, checks = null, onEvent = () => {}, processes, signal = () => undefined }) {
  demand(isObject(board), 'createMerge: board must be a board');
  text(runId, 'createMerge: runId');
  absolute(home, 'createMerge: home');
  demand(typeof services?.env === 'function', 'createMerge: services must give an environment');
  demand(typeof inWorkflow === 'function', 'createMerge: inWorkflow must be a function');
  demand(checks === null || typeof checks?.finishReport === 'function', 'createMerge: checks must provide finishReport');
  function workflow() {
    const value = inWorkflow();
    demand(typeof value === 'boolean', 'createMerge: inWorkflow must return a boolean');
    return value;
  }
  const ref = refName(runId, 'integration');
  const git = async (cwd, ...args) => (await gitOutput(cwd, args)).trim();
  const treeOf = (cwd, commit) => git(cwd, 'rev-parse', `${commit}^{tree}`);
  const files = async (cwd, ...args) => (await gitOutput(cwd, args)).split('\0').filter(Boolean);

  let queue = Promise.resolve();
  const queued = work => {
    const result = queue.then(work);
    queue = result.catch(() => {
      // The caller of `result` gets the failure; the next one in line still runs.
    });
    return result;
  };

  const state = () => board.read(runId);
  const memberOf = id => state().members.find(member => member.id === id);

  /** Moves the ref only from where it is expected to be, so that an unexpected change is not overwritten. */
  async function moveRef(commit, from) {
    await git(state().run.run_worktree, 'update-ref', ref, commit, from);
  }

  const interrupted = () => {
    if (signal()?.aborted) throw new Refused('the crew was interrupted: finish again');
  };

  /** Applies what integration has beyond the run worktree. Safe to repeat after a crash (§11.3). */
  async function applyIntegration() {
    const { run } = state();
    const worktree = run.run_worktree;
    const want = await treeOf(worktree, run.integration_commit);
    if (run.last_applied_tree === want) return;
    if (await snapshotTree(worktree) !== want) {
      const folder = mkdtempSync(path.join(tmpdir(), 'crew-patch-'));
      try {
        const patch = path.join(folder, 'patch');
        await git(worktree, 'diff-tree', '-r', '-p', '--binary', '--full-index', '--no-renames', `--output=${patch}`, run.last_applied_tree, want);
        await git(worktree, 'apply', '--whitespace=nowarn', patch).catch(error => {
          throw new Error(`the merged work does not fit the run worktree ${worktree}, and nothing of it was applied: ${error.message}`);
        });
      } finally {
        rmSync(folder, { recursive: true, force: true });
      }
      const got = await snapshotTree(worktree);
      if (got !== want) {
        const differing = await files(worktree, 'diff-tree', '-r', '-z', '--name-only', want, got);
        throw new Error(`the run worktree ${worktree} differs from the merged work in: ${differing.join(', ')}`);
      }
    }
    board.setRun(runId, { last_applied_tree: want });
  }

  /** Changes made in the run worktree by anyone else become an integration commit of their own. */
  async function takeInOutsideChanges() {
    await applyIntegration();
    const { run } = state();
    const tree = await snapshotTree(run.run_worktree);
    if (tree === run.last_applied_tree) return false;
    const commit = await commitTree(run.run_worktree, tree, [run.integration_commit], 'crew: changes made in the run worktree');
    await moveRef(commit, run.integration_commit);
    board.setRun(runId, { integration_commit: commit, last_applied_tree: tree });
    board.record(runId, 'outside_change', commit);
    onEvent('Changes made in the run worktree were taken in.');
    return true;
  }

  /** A plan Git ignores is in no commit: its done tasks are ticked where it is. */
  function tickIgnoredPlan() {
    const { run, units } = state();
    if (run.phase_source === null) return;
    const file = path.join(run.run_worktree, run.phase_source);
    const source = readFileSync(file, 'utf8');
    const ticked = tickTasks(source, { heading: run.phase_heading, digests: units.filter(unit => unit.done === 1).map(unit => unit.digest) });
    if (ticked !== source) writeFileSync(file, ticked);
  }

  /** The tree to commit: the member's, with the tasks its piece completes ticked in a tracked plan. */
  async function mergedTree(member, head, run, done) {
    const tree = await treeOf(member, head);
    if (run.phase_source === null || done.length === 0) return { tree, tracked: true };
    const [entry] = await files(member, 'ls-tree', '-z', head, '--', `:(literal)${run.phase_source}`);
    if (!entry) return { tree, tracked: false };
    const mode = entry.split(' ')[0];
    const source = await gitOutput(member, ['cat-file', 'blob', `${head}:${run.phase_source}`]);
    const ticked = tickTasks(source, { heading: run.phase_heading, digests: done.map(unit => unit.digest) });
    const blob = (await gitOutput(member, ['hash-object', '-w', '--stdin'], { input: ticked })).trim();
    const changed = await withTemporaryIndex(member, async env => {
      await gitOutput(member, ['read-tree', head], { env });
      await gitOutput(member, ['update-index', '--cacheinfo', `${mode},${blob},${run.phase_source}`], { env });
      return (await gitOutput(member, ['write-tree'], { env })).trim();
    });
    return { tree: changed, tracked: true };
  }

  async function checkEnvironment(member) {
    const variables = await services.env(member.worktree, { identity: identityOf(runId, member.id), config: state().run.project_config });
    return { ...process.env, ...variables };
  }

  /**
   * Runs the commands in a member's worktree. For the first that fails: the tests that failed, its
   * last lines, and the file that keeps its whole output. A long suite prints on after a failure.
   */
  async function runChecks(commands, member, integration) {
    demand(Array.isArray(commands) && commands.length > 0, 'the checks of the project are not listed');
    const env = await checkEnvironment(member);
    if (integration !== undefined) env.CREW_INTEGRATION = integration;
    const folder = path.join(home, 'runs', runId, 'checks');
    mkdirSync(folder, { recursive: true, mode: 0o700 });
    for (const command of commands) {
      const file = path.join(folder, `${new Date().toISOString().replace(/[:.]/g, '-')}-${member.id}.log`);
      const log = openSync(file, 'wx', 0o600);
      let ran;
      try {
        ran = await runCommand(command, {
          cwd: member.worktree, env, lines: CHECK_LINES, processes, signal: signal(), output: chunk => writeSync(log, chunk),
        });
      } finally {
        closeSync(log);
      }
      if (ran.code === 0) {
        rmSync(file);
        continue;
      }
      if (!signal()?.aborted) board.record(runId, 'check_failed', member.id, command);
      const failing = failingTests(readFileSync(file, 'utf8'));
      const output = [
        `Whole output: ${file}`,
        ...(failing.length > 0 ? ['Failing tests:', ...failing] : []),
        'Last lines:', ...ran.tail,
      ].join('\n');
      return { passed: false, command, ended: ran.signal ? `signal ${ran.signal}` : `exit code ${ran.code}`, output };
    }
    return { passed: true };
  }

  const uncommitted = async worktree => files(worktree, 'status', '--porcelain', '-z', '-uall', '--no-renames');

  /** Merges `integration` into a member's worktree. A conflict is left there for the member to resolve. */
  async function bringIn(member, integration) {
    const { worktree } = member;
    const has = await git(worktree, 'merge-base', '--is-ancestor', integration, 'HEAD').then(() => true, error => {
      if (error.code !== 1) throw error;
      return false;
    });
    if (has) return { updated: false, conflicts: [] };
    try {
      await git(worktree, 'merge', '--no-edit', '--no-verify', '--no-gpg-sign', integration);
    } catch (error) {
      const conflicts = await files(worktree, 'diff', '--name-only', '--diff-filter=U', '-z');
      if (conflicts.length === 0) throw new Refused(`the update failed: ${error.message}`);
      board.record(runId, 'update_conflict', member.id, conflicts.join(', '));
      return { updated: true, conflicts };
    }
    return { updated: true, conflicts: [] };
  }

  /** A diagnosis explains; whoever asked for it did not ask for a change. */
  const demandUnchanged = (piece, changed) => {
    if (changed.length === 0) return;
    throw new Refused(`${piece.id} is a diagnosis, which changes no file: undo ${changed.join(', ')}, and put the cause and its evidence in the summary`);
  };

  /** Spec §11.1, in its order. */
  async function merge({ member, piece, paired, plan, generation }, summary, tested, linked) {
    const worktree = member.worktree;
    const left = await uncommitted(worktree);
    const diagnosis = board.adaptive?.intent === 'diagnose';
    // A status entry is two letters, a space and the path.
    if (diagnosis) demandUnchanged(piece, left.map(entry => entry.slice(3)));
    if (left.length > 0) throw new Refused('your worktree has uncommitted changes: commit them, or remove what does not belong, and finish again');
    const { run } = state();
    const integration = run.integration_commit;
    // Others were merged while this one was built or waited: only a conflict needs its member.
    const { conflicts } = await bringIn(member, integration);
    if (conflicts.length > 0) {
      throw new Refused(`the work merged meanwhile conflicts with yours in: ${conflicts.join(', ')}. The conflict is in your worktree: resolve it, commit, and run \`crew finish\` again`);
    }

    const head = await git(worktree, 'rev-parse', 'HEAD');
    const changed = await files(worktree, 'diff', '--name-only', '--no-renames', '-z', integration, head);
    if (!changed.every(changedFile) || new Set(changed).size !== changed.length) {
      throw new Refused('Each changed file must be a distinct repository path without control characters');
    }
    if (diagnosis) demandUnchanged(piece, changed);
    if (paired && piece.kind === 'work' && changed.length === 0) {
      throw new Refused(`${piece.id}: no files changed. Implement and commit your assignment before finishing.`);
    }
    const shared = run.project_config.sharedPaths;
    const allowed = [...piece.paths, ...shared];
    const outside = changed.filter(file => !allowed.some(entry => touches(entry, file)));
    const problems = [];
    if (changed.includes(run.phase_source)) problems.push(`you changed the plan file ${run.phase_source}: put it back, finished tasks are ticked for you`);
    if (outside.length > 0) problems.push(`you changed files outside the piece's paths: ${outside.join(', ')}. Undo them, or widen the paths with \`crew piece amend\``);
    if (problems.length > 0) throw new Refused(problems.join('; '));

    const proof = testRepair(piece,plan,worktree);
    let told = summary;
    if (linked && !(diagnosis && tested === undefined)) {
      const captured = checks && !diagnosis ? await checks.finishReport({ member, piece, generation }) : null;
      if (tested !== undefined || (!captured && !proof)) told = withTestReport(summary, tested, run.project_config.checks);
      if (captured) told += '\n' + captured;
      if (proof) told += '\nCrew-verified repair ' + proof.ruleId + ' | ' + proof.cases.length + ' passed';
      if (told.length > 4000) throw new Refused('Shorten --summary to fit the 4000 character piece summary with test evidence.');
    }
    // The changed-file hook compares HEAD to the integration parent we just brought in.
    let checked;
    if (!linked) checked = await runChecks(run.project_config.checks.piece, member);
    else if (run.project_config.checks.changed && changed.length) {
      checked = await runChecks(['npm run --ignore-scripts --silent crew:changed'], member, integration);
    }
    interrupted();
    if (checked && !checked.passed) throw new Refused(`the check \`${checked.command}\` failed with ${checked.ended}:\n${checked.output}`);
    if (linked && (await uncommitted(worktree)).length) throw new Refused('Your tests left uncommitted changes. Check git status before finishing.');
    if (await git(worktree, 'rev-parse', 'HEAD') !== head) throw new Refused('your HEAD moved while the checks ran: finish again');

    if (await takeInOutsideChanges()) {
      throw new Refused('the run worktree was changed by someone else; it was taken in: run `crew finish` again, which merges it into your worktree and checks both together');
    }

    if (proof && checked) testRepair(piece,plan,worktree);
    const { units, pieces } = state();
    const merged = id => id === piece.id || pieces.find(one => one.id === id)?.status === 'merged';
    const done = units.filter(unit => {
      const covering = forScheduling(pieces).filter(one => one.kind !== 'split' && one.status !== 'dropped' && one.covers.includes(unit.id));
      return covering.length > 0 && covering.every(one => merged(one.id));
    });
    const changes = await changedLines(worktree, integration, head, changed);
    const { tree, tracked } = await mergedTree(worktree, head, run, done);
    const commit = await commitTree(worktree, tree, [integration, head], `${piece.id}: ${piece.title}`);
    const checkClaim = () => {
      if (generation !== undefined && !board.landable(runId, piece.id, generation)) {
        throw new Refused(`${piece.id}: the claim was revoked before the merge could land`);
      }
    };
    checkClaim();
    await moveRef(commit, integration);
    let outdated;
    try {
      checkClaim();
      outdated = board.merged(runId, { piece: piece.id, changedFiles: changed, submitted: head, changes,
        commit, proof, generation, summary: told, done: done.map(unit => unit.id) });
    } catch (error) {
      await moveRef(integration, commit);
      throw error;
    }
    onEvent(`${piece.id} merged: ${piece.title}`);
    await applyIntegration();
    if (!tracked) tickIgnoredPlan();
    return { piece: piece.id, merged: commit, outdated };
  }

  function finish(who, { summary, tested }) {
    const linked = workflow();
    text(summary, 'finish: summary');
    // Taken into the queue at once, in the order the requests arrive.
    const begun = board.beginFinish(who);
    return queued(async () => {
      try {
        return await merge(begun, summary, tested, linked);
      } catch (error) {
        board.refuseFinish(runId, begun.piece.id, error.message);
        throw error;
      }
    });
  }

  /** Merges the integration into the member's worktree; a conflict is left there for the member. */
  function update(who) {
    // The reporter's worktree is the run worktree: a merge there would move the task's branch.
    if (who.memberId === 'reporter') return Promise.reject(new Refused('the reporter does not update: it works in the run worktree as it is'));
    return queued(async () => {
      const member = memberOf(who.memberId);
      if ((await uncommitted(member.worktree)).length > 0) throw new Refused('your worktree has uncommitted changes: commit them first');
      return bringIn(member, state().run.integration_commit);
    });
  }

  /** `crew check`: the piece checks in the member's worktree, in the queue the merges use (§9.7). */
  function check(who) {
    if (workflow()) return Promise.reject(new Refused('Run targeted tests for your piece directly. Leave comprehensive checks to the workflow verifier.'));
    if (who.memberId === 'reporter') return Promise.reject(new Refused('the reporter does not check: the checks that ran are in its first prompt'));
    return queued(async () => {
      const member = memberOf(who.memberId);
      const checked = await runChecks(state().run.project_config.checks.piece, member);
      if (!checked.passed) throw new Refused(`the check \`${checked.command}\` failed with ${checked.ended}:\n${checked.output}`);
      return checked;
    });
  }

  /** Puts a member's worktree at `commit`. What it holds that is not merged is kept under a ref first. */
  async function settle(member, commit) {
    demand(existsSync(member.worktree), `the worktree of ${member.id} is gone: ${member.worktree}`);
    let kept = null;
    if ((await uncommitted(member.worktree)).length > 0) {
      ({ commit: kept } = await commitSnapshot(member.worktree, `crew: left by ${member.id}`));
    } else {
      const head = await git(member.worktree, 'rev-parse', 'HEAD');
      await git(member.worktree, 'merge-base', '--is-ancestor', head, commit).catch(error => {
        if (error.code !== 1) throw error;
        kept = head;
      });
    }
    if (kept) await git(member.worktree, 'update-ref', refName(runId, `kept/${member.id}-${kept.slice(0, 8)}`), kept);
    await git(member.worktree, 'reset', '-q', '--hard');
    await git(member.worktree, 'clean', '-q', '-fd');
    await git(member.worktree, 'checkout', '-q', '--detach', commit);
    return kept ? refName(runId, `kept/${member.id}-${kept.slice(0, 8)}`) : null;
  }

  /** Returns the ref its unmerged work is kept under, or null when there was none. */
  const reset = member => queued(() => settle(member, state().run.integration_commit));

  /** `checks.final` at the integration commit, in a member's worktree (§11.2). */
  function finalCheck(who) {
    const linked = workflow();
    return queued(async () => {
      await applyIntegration();
      if (linked) return { deferred: true };
      const member = memberOf(who.memberId);
      const { run } = state();
      await settle(member, run.integration_commit);
      return runChecks(run.project_config.checks.final, member);
    });
  }

  /**
   * After a crew was killed (§11.3): a ref moved but not recorded goes back, a piece left in the
   * queue goes back to its member, and merged work not yet in the run worktree is put there. Each
   * step can be repeated.
   */
  function recover() {
    return queued(async () => {
      const { run, pieces } = state();
      const at = await git(run.run_worktree, 'rev-parse', '--verify', ref);
      if (at !== run.integration_commit) {
        const [, parent] = (await git(run.run_worktree, 'rev-list', '--parents', '-n1', at)).split(' ');
        if (parent !== run.integration_commit) throw new Error(`${ref} was moved by something other than the crew: put it back at ${run.integration_commit}`);
        await moveRef(run.integration_commit, at);
        board.record(runId, 'recovered', 'integration', `${at} was never recorded and is undone`);
      }
      for (const piece of pieces.filter(one => one.status === 'merging')) board.refuseFinish(runId, piece.id, 'the crew stopped while it was being merged');
      await applyIntegration();
      const { phase_source: plan, run_worktree: worktree } = state().run;
      if (plan !== null && existsSync(path.join(worktree, plan))) tickIgnoredPlan();
    });
  }

  /** Resolves when nothing is left in the queue. */
  const idle = () => queue;

  return { recover, idle, check, finish, update, finalCheck, reset, applyIntegration, takeInOutsideChanges, tickIgnoredPlan };
}
