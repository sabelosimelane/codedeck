/**
 * Removing a worktree whose work is merged. Everything is read again when it is asked for, nothing
 * is forced, and the branch stays. A worktree of an open task goes by closing that repository of
 * the task, so that its runs and terminals are let go as well. Any other is removed only while no
 * program is open in it: an agent or a terminal CodeDeck did not start may be working there.
 */

import path from 'node:path';
import { remove as removeWorktree, resolveHomeRepoPath } from '../pipelines/run-worktree.js';
import { TaskError } from './task-service.js';

const PROCESS_TIMEOUT_MS = 30_000;
// The folder every program of this user works in, one a line. Linux has them under /proc; macOS has lsof, which
// prefixes each with "n" and exits with 1 when it could not read some other program.
const OPEN_FOLDERS_SCRIPT = 'if [ -e /proc/self/cwd ]; then for p in /proc/[0-9]*/cwd; do readlink "$p"; done; else lsof -a -d cwd -Fn | sed -n "s/^n//p"; fi 2>/dev/null; exit 0';

function openFolders(execFile) {
  return new Promise((resolve, reject) => {
    execFile('sh', ['-c', OPEN_FOLDERS_SCRIPT], { timeout: PROCESS_TIMEOUT_MS, encoding: 'utf8', maxBuffer: 10 * 1024 * 1024 }, (error, stdout) => {
      const folders = String(stdout ?? '').split('\n').filter(line => line.startsWith('/'));
      // The command itself works somewhere, so an empty answer means nothing could be read.
      if (error || folders.length === 0) reject(new TaskError('CodeDeck could not tell whether a program is open in this worktree, so it was not removed.', 503, undefined, { cause: error ?? new Error('no working folder was listed') }));
      else resolve(folders);
    });
  });
}

const refusal = reasons => Object.assign(new TaskError(reasons[0].message, 409), { extra: { reasons } });
const plural = (count, one, many) => `${count} ${count === 1 ? one : many}`;

function notMerged({ base, mainBranch, commitsAhead }) {
  if (mainBranch === null) return 'Main is on no branch, so CodeDeck cannot tell whether this worktree is merged.';
  if (base === null) return 'Git could not say whether this worktree is merged.';
  if (commitsAhead === 0) return 'This worktree has no commits of its own yet, so there is nothing merged.';
  return `This worktree has ${plural(commitsAhead, 'commit that is', 'commits that are')} not in ${base}.`;
}

export function createWorktreeRemoval({ service, landing, isRunWorking } = {}) {
  if (typeof service?.inspectProjectWorktree !== 'function') throw new TypeError('worktree removal: service.inspectProjectWorktree is required');
  for (const method of ['exclusive', 'ignoredAtRisk', 'closeWorktree']) {
    if (typeof landing?.[method] !== 'function') throw new TypeError(`worktree removal: landing.${method} is required`);
  }
  if (typeof isRunWorking !== 'function') throw new TypeError('worktree removal: isRunWorking is required');

  /** The worktree, when nothing that holds for every worktree speaks against removing it. */
  async function inspect(request) {
    const inspected = await service.inspectProjectWorktree(request);
    const { worktree, inside } = inspected;
    if (worktree.missing) throw new TaskError('The worktree directory is missing.', 409);
    const reasons = [];
    const add = (code, message) => reasons.push({ code, message });
    if (worktree.main) add('main_checkout', 'The project uses this worktree as its Main.');
    if (worktree.locked) add('locked', 'This worktree is locked in Git. Unlock it first.');
    if (inside.length) add('holds_worktrees', `Other worktrees are inside this one: ${inside.slice(0, 5).join(', ')}${inside.length > 5 ? ', …' : ''}. Remove them first.`);
    if (!reasons.length && worktree.merged !== true) add('not_merged', notMerged(worktree));
    if (worktree.uncommitted > 0) add('uncommitted', `This worktree has ${plural(worktree.uncommitted, 'uncommitted change', 'uncommitted changes')}. Commit or discard them first.`);
    if (isRunWorking(worktree.path)) add('run_active', 'A workflow run is still working in this worktree. Stop it or let it finish first.');
    if (reasons.length) throw refusal(reasons);
    return inspected;
  }

  const removeFree = request => landing.exclusive(async () => {
    const { worktree, tools, host } = await inspect(request);
    // It became a task's while this waited; its next removal closes that task.
    if (worktree.task !== null) throw new TaskError(`This worktree now belongs to the task ${worktree.task.title}. Try again.`, 409);
    const open = (await openFolders(tools.execFile)).some(folder => folder === worktree.path || folder.startsWith(`${worktree.path}${path.sep}`));
    if (open) throw refusal([{ code: 'in_use', message: 'A terminal, agent or other program is open in this worktree. Close it first.' }]);
    const lost = request.deleteIgnored ? [] : await landing.ignoredAtRisk(worktree.path, worktree.checkout, host);
    if (lost.length) {
      throw refusal([{ code: 'ignored_files', message: `This worktree has files Git ignores that exist nowhere else: ${lost.slice(0, 5).join(', ')}${lost.length > 5 ? `, and ${lost.length - 5} more` : ''}.` }]);
    }
    const homePath = await resolveHomeRepoPath({ projectPath: worktree.checkout, execFile: tools.execFile });
    const removed = await removeWorktree({ homePath, worktreePath: worktree.path, execFile: tools.execFile });
    if (!removed.ok) throw new TaskError(`Git could not remove this worktree: ${removed.detail.split('\n')[0]}`, 409);
    return { path: worktree.path, removed: true, branchKept: worktree.branch, closedTask: null };
  });

  return {
    /** Removes one listed, merged worktree. `deleteIgnored` lets ignored files that exist nowhere else go with it. */
    async remove({ project, host, worktreePath, deleteIgnored = false } = {}) {
      if (typeof deleteIgnored !== 'boolean') throw new TaskError('One or more fields failed validation.', 400, [{ field: 'deleteIgnored', message: 'Use true or false' }]);
      const request = { project, host, worktreePath, deleteIgnored };
      const { worktree } = await inspect(request);
      if (worktree.task === null) return removeFree(request);
      const closed = await landing.closeWorktree(worktree.task.id, worktree.task.worktreeId, { deleteIgnored });
      return { path: worktree.path, removed: closed.retainedWorktreePath === undefined, branchKept: closed.branchKept,
        closedTask: { id: worktree.task.id, title: worktree.task.title, finished: closed.taskFinished } };
    },
  };
}
