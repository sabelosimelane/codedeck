/**
 * The commit a run's changes are counted from: the newest commit of the task's base branch that its
 * worktree holds. A task that took in that branch after it started (a merge, a fast-forward, a rebase)
 * would otherwise have the branch's commits reviewed and tested as its own work.
 *
 * It never passes a commit made in the task. When the owner landed the task by hand, the base branch
 * holds the task's commits too, and counting from there would leave nothing to review. Where Git cannot
 * tell, the recorded commit stands: it can count too much, never too little.
 */
import path from 'node:path';
import { runGit } from './run-worktree.js';

const COMMIT_ID = /^[0-9a-f]{40}$/;
// How the worktree's reflog names a commit that was made there, as opposed to one it moved to.
const MADE_HERE = /^(?:(?:commit|cherry-pick|revert|am)\b|(?:rebase|pull)\b[^(:]*\((?:pick|reword|edit|squash|fixup|continue)\))/;
const text = value => typeof value === 'string' && value.trim() !== '';

export async function findRunBase({ worktreePath, branch, baseBranch, baseCommit, execFile } = {}) {
  if (!text(worktreePath) || !path.isAbsolute(worktreePath)) throw new TypeError('run base: worktreePath must be an absolute path');
  if (!text(branch)) throw new TypeError('run base: branch must be a branch name');
  if (baseBranch !== null && !text(baseBranch)) throw new TypeError('run base: baseBranch must be a branch name or null');
  if (typeof baseCommit !== 'string' || !COMMIT_ID.test(baseCommit)) throw new TypeError('run base: baseCommit must be a commit id');
  if (typeof execFile !== 'function') throw new TypeError('run base: execFile must be a function');
  if (baseBranch === null || baseBranch === branch) return baseCommit;

  const lines = async (...args) => (await runGit(execFile, ['--no-optional-locks', '-C', worktreePath, ...args])).stdout.split('\n').filter(Boolean);
  try {
    const [shared] = await lines('merge-base', 'HEAD', `refs/heads/${baseBranch}`);
    if (!COMMIT_ID.test(shared ?? '')) throw new Error(`run base: Git returned no commit id for ${worktreePath}`);
    if (shared === baseCommit) return baseCommit;
    // The base branch was rewritten, or the task went back behind its start.
    if ((await lines('rev-list', '--max-count=1', `${shared}..${baseCommit}`)).length > 0) return baseCommit;
    // Without its own reflog Git answers from the branch's, which does not name the commits a rebase made.
    await lines('reflog', 'exists', 'HEAD');
    const history = (await lines('log', '-g', '--format=%H%x09%gs', 'HEAD')).map(line => line.split('\t'));
    // Only a reflog that reaches back to the start names every commit made since.
    if (!history.some(([commit]) => commit === baseCommit)) return baseCommit;
    const madeHere = new Set(history.filter(([, action]) => MADE_HERE.test(action)).map(([commit]) => commit));
    const taken = await lines('rev-list', `${baseCommit}..${shared}`);
    return taken.some(commit => madeHere.has(commit)) ? baseCommit : shared;
  } catch (error) {
    // Git's own refusal: the folder, the branch or a commit is gone. Whoever reads the worktree next reports that.
    if (error?.code === 1 || error?.code === 128) return baseCommit;
    throw error;
  }
}
