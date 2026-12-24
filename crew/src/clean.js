/**
 * Cleaning up (Spec §14.1): services down, work that is not merged kept under a ref, member
 * worktrees removed without force, and the crew's refs deleted. Every step can be repeated.
 */
import { existsSync } from 'node:fs';
import path from 'node:path';
import { createBoard } from './board/board.js';
import { readRows } from './board/rows.js';
import { gitOutput } from './git.js';
import { absolute, demand, text } from './guard.js';
import { identityOf, refName } from './merge.js';
import { createProcessLog } from './processes.js';
import { crewListens, socketPathFor } from './service/server.js';
import { commitSnapshot } from './snapshot.js';

export const processLogOf = (home, runId) => createProcessLog(path.join(home, 'runs', runId, 'processes'));
/** Whether a crew program serves this run now. */
export const runningIn = home => runId => crewListens(socketPathFor(home, runId));

const linesOf = output => output.split('\n').filter(Boolean);
const refsUnder = async (gitDir, prefix) => linesOf(await gitOutput(gitDir, ['for-each-ref', '--format=%(refname)', prefix]));
const isAncestor = (folder, commit, of) => gitOutput(folder, ['merge-base', '--is-ancestor', commit, of]).then(() => true, error => {
  if (error.code !== 1) throw error;
  return false;
});

/** Points a ref under `kept/` at `commit`; one already there for other work is not moved. */
async function keep(gitDir, runId, name, commit) {
  let ref = refName(runId, `kept/${name}`);
  const [there] = linesOf(await gitOutput(gitDir, ['for-each-ref', '--format=%(objectname)', ref]));
  if (there && there !== commit) ref = `${ref}-${commit.slice(0, 8)}`;
  await gitOutput(gitDir, ['update-ref', ref, commit]);
  return ref;
}

/**
 * Removes a member's worktree, keeping first what was never merged. Returns the ref it is kept
 * under, or null. Git removes no worktree with work in it, and it is never forced.
 */
export async function removeMemberWorktree({ gitDir, runId, member, name, integration }) {
  let kept = null;
  if ((await gitOutput(member.worktree, ['status', '--porcelain', '-uall'])) !== '') {
    const { commit } = await commitSnapshot(member.worktree, `crew: left by ${member.id}`);
    kept = await keep(gitDir, runId, name, commit);
    // Kept above; Git removes only a clean worktree.
    await gitOutput(member.worktree, ['reset', '-q', '--hard']);
    await gitOutput(member.worktree, ['clean', '-q', '-fd']);
  } else {
    const head = (await gitOutput(member.worktree, ['rev-parse', 'HEAD'])).trim();
    if (!await isAncestor(member.worktree, head, integration)) kept = await keep(gitDir, runId, name, head);
  }
  await gitOutput(gitDir, ['worktree', 'remove', member.worktree]);
  return kept;
}

export async function cleanRun({ db, home, runId, services, running = runningIn(home) }) {
  absolute(home, 'cleanRun: home');
  text(runId, 'cleanRun: runId');
  demand(typeof services?.has === 'function' && typeof services.down === 'function', 'cleanRun: services must say what is up and take it down');
  const { run, pieces, members } = createBoard({ db, home }).read(runId);
  if (await running(runId)) throw new Error(`a crew is running in ${run.run_worktree}: stop it before cleaning up`);
  await processLogOf(home, runId).endLeftovers();

  const builders = members.filter(member => member.id !== 'reporter');
  for (const member of builders) {
    const identity = identityOf(runId, member.id);
    if (services.has(identity)) await services.down(member.worktree, { identity });
  }

  const done = { removed: [], kept: [], remaining: [] };
  const gitDir = run.git_dir;
  if (!existsSync(gitDir)) {
    for (const member of builders.filter(one => existsSync(one.worktree))) done.remaining.push({ folder: member.worktree, reason: `the repository ${gitDir} is gone` });
  } else {
    for (const member of builders.filter(one => existsSync(one.worktree))) {
      const name = pieces.find(piece => piece.claimed_by === member.id)?.id ?? member.id;
      try {
        const kept = await removeMemberWorktree({ gitDir, runId, member, name, integration: run.integration_commit });
        if (kept) done.kept.push(kept);
        done.removed.push(member.worktree);
      } catch (error) {
        done.remaining.push({ folder: member.worktree, reason: error.message });
      }
    }
    // Merged work the run worktree never got would be lost with the integration ref.
    const tree = (await gitOutput(gitDir, ['rev-parse', `${run.integration_commit}^{tree}`])).trim();
    const prefix = refName(runId, '');
    const all = await refsUnder(gitDir, prefix);
    if (tree !== run.last_applied_tree && all.includes(refName(runId, 'integration'))) {
      done.kept.push(await keep(gitDir, runId, 'integration', run.integration_commit));
    }
    for (const ref of all.filter(one => !one.startsWith(`${prefix}kept/`))) await gitOutput(gitDir, ['update-ref', '-d', ref]);
  }
  createBoard({ db, home }).setRun(runId, { status: 'finished' });
  return done;
}

/** The runs `clean` is asked for: one by its id or the first 8 of it, or all of a run worktree. */
export function runsOf(db, { worktree, runId }) {
  if (runId === undefined) return readRows(db, 'crew_runs', { run_worktree: absolute(worktree, 'runsOf: worktree') }).map(run => run.id);
  const found = readRows(db, 'crew_runs').map(run => run.id).filter(id => id === runId || id.slice(0, 8) === runId);
  if (found.length !== 1) throw new Error(found.length === 0 ? `there is no crew run ${runId}` : `${runId} names ${found.length} runs: give the whole id`);
  return found;
}

/** Cleans the runs whose run worktree is gone and still have something to remove. */
export async function pruneRuns({ db, home, services, running = runningIn(home) }) {
  const done = [];
  for (const run of readRows(db, 'crew_runs')) {
    if (existsSync(path.join(run.run_worktree, '.git')) || await running(run.id)) continue;
    const members = readRows(db, 'members', { run_id: run.id }).filter(member => member.id !== 'reporter');
    const refs = existsSync(run.git_dir) ? (await refsUnder(run.git_dir, refName(run.id, ''))).filter(ref => !ref.includes('/kept/')) : [];
    if (run.status === 'finished' && refs.length === 0 && !members.some(member => existsSync(member.worktree))) continue;
    done.push({ runId: run.id, ...await cleanRun({ db, home, runId: run.id, services, running }) });
  }
  return done;
}

/** `clean --forget-kept`: lists what is kept and deletes it only when `confirm` agrees. */
export async function forgetKept({ db, runIds, confirm }) {
  demand(Array.isArray(runIds), 'forgetKept: runIds must be a list');
  demand(typeof confirm === 'function', 'forgetKept: confirm must be a function');
  const found = [];
  for (const id of runIds) {
    const [run] = readRows(db, 'crew_runs', { id: text(id, 'forgetKept: run id') });
    demand(run, 'no such crew run');
    if (!existsSync(run.git_dir)) continue;
    for (const ref of await refsUnder(run.git_dir, refName(id, 'kept/'))) found.push({ gitDir: run.git_dir, ref });
  }
  if (found.length === 0 || await confirm(found.map(one => one.ref)) !== true) return [];
  for (const { gitDir, ref } of found) await gitOutput(gitDir, ['update-ref', '-d', ref]);
  return found.map(one => one.ref);
}
