/**
 * Every linked worktree of a project's repositories, how each stands against the branch Main is
 * on, and the disk space each takes. The list comes from Git and is quick. A size reads the whole folder, which can take seconds, so it is
 * asked for one worktree at a time. Nothing is stored and nothing is changed.
 */

import path from 'node:path';
import { listDirtyPaths, listWorktrees } from '../pipelines/run-worktree.js';
import { readStoredRepositories } from '../project-repositories.js';
import { TaskError } from './task-service.js';

const PATH_MAX = 1024;
const SIZE_TIMEOUT_MS = 120_000;
const GIT_TIMEOUT_MS = 30_000;
// Each worktree takes a few Git commands; more at once would only slow the machine down.
const AT_ONCE = 6;
// Changed files whose time is read; a worktree with more is being worked in, and any of them says so.
const MAX_TIMED_FILES = 500;
const UNKNOWN = { updatedAt: null, base: null, commitsAhead: null, merged: null, uncommitted: null };
// Prints when each file was written, in seconds; one that was deleted is skipped. GNU and BSD stat differ.
const FILE_TIMES_SCRIPT = 'cd "$0" || exit 2; if stat --version >/dev/null 2>&1; then stat -c %Y -- "$@"; else stat -f %m -- "$@"; fi 2>/dev/null; exit 0';
const invalid = (field, message) => new TaskError('One or more fields failed validation.', 400, [{ field, message }]);

export const isWorktreePath = value => typeof value === 'string' && value.length <= PATH_MAX && path.isAbsolute(value) && !value.includes('\0');

const isInside = (child, parent) => child.startsWith(`${parent}${path.sep}`);

/** Disk space of a folder in bytes, from `du`, which also works on a remote host. `complete` is false when du could not read all of it. */
function diskUsage(execFile, folder) {
  return new Promise((resolve, reject) => {
    execFile('du', ['-skP', folder], { timeout: SIZE_TIMEOUT_MS, encoding: 'utf8' }, (error, stdout, stderr) => {
      const total = /^(\d+)\s/.exec(String(stdout ?? ''));
      const bytes = total ? Number(total[1]) * 1024 : NaN;
      if (!Number.isSafeInteger(bytes)) { reject(error ?? new Error('du gave no total')); return; }
      // du still gives its total when a file could not be read or disappeared meanwhile, as in a worktree something is building in.
      if (error) console.warn(`[worktree-size] part of ${folder} could not be read: ${String(stderr ?? '').trim().split('\n')[0].slice(0, 300)}`);
      resolve({ bytes, complete: !error });
    });
  });
}

function output(execFile, file, args) {
  return new Promise((resolve, reject) => {
    execFile(file, args, { timeout: GIT_TIMEOUT_MS, encoding: 'utf8', maxBuffer: 10 * 1024 * 1024 }, (error, stdout) => (error ? reject(error) : resolve(String(stdout ?? ''))));
  });
}

/** The branch a checkout is on, or null when it is on none. */
async function branchOf(execFile, checkout) {
  try { return (await output(execFile, 'git', ['-C', checkout, 'symbolic-ref', '--quiet', '--short', 'HEAD'])).trim(); }
  catch (error) { if (error.code === 1) return null; throw error; }
}

const seconds = (text, what) => {
  const value = Number(text.trim());
  if (text.trim() === '' || !Number.isSafeInteger(value) || value < 0) throw new Error(`${what} is not a time`);
  return value;
};

/** When a worktree was last worked in: its HEAD moved (a commit, merge or checkout), or later a changed file was written. */
async function lastUpdate(execFile, worktreePath, changed) {
  const times = [seconds(await output(execFile, 'git', ['-C', worktreePath, 'show', '--no-patch', '--format=%ct', 'HEAD']), 'the commit time')];
  // Git prints the newest entry as HEAD@{<time>}, and nothing when it keeps no log.
  const moved = await output(execFile, 'git', ['-C', worktreePath, 'log', '--walk-reflogs', '-1', '--date=unix', '--format=%gd', 'HEAD', '--']);
  if (moved.trim()) times.push(seconds(/@\{(\d+)\}/.exec(moved)?.[1] ?? '', 'the time HEAD moved'));
  if (changed.length) {
    const written = await output(execFile, 'sh', ['-c', FILE_TIMES_SCRIPT, worktreePath, ...changed.slice(0, MAX_TIMED_FILES)]);
    for (const line of written.split('\n').filter(Boolean)) times.push(seconds(line, 'the time of a changed file'));
  }
  return new Date(times.reduce((a, b) => Math.max(a, b)) * 1000).toISOString();
}

/** Whether a worktree has stood at one commit since its branch, or itself without one, was made: it has no work to merge. */
async function neverMoved(execFile, { path: worktreePath, branch, head }) {
  const log = (await output(execFile, 'git', ['-C', worktreePath, 'log', '--walk-reflogs', '--format=%H %gs', branch === null ? 'HEAD' : `refs/heads/${branch}`, '--'])).split('\n').filter(Boolean);
  if (log.length === 0 || !log.every(line => line.startsWith(head))) return false;
  const oldest = log.at(-1).slice(head.length + 1);
  // Git forgets old entries, so a branch counts as new only when the log still begins with its making. A HEAD log can lack
  // the making of its worktree from the start: the Claude app's do. One that begins with a commit made there has work.
  return branch === null ? !/^(commit|cherry-pick|revert)\b/.test(oldest) : oldest.startsWith('branch: Created');
}

/** How a worktree stands now. What Git cannot say is null, and one unreadable worktree does not hide the others. */
async function standing(execFile, worktree, base) {
  if (worktree.missing) return UNKNOWN;
  try {
    const changed = await listDirtyPaths({ worktreePath: worktree.path, execFile, detailed: true });
    const updatedAt = await lastUpdate(execFile, worktree.path, changed.paths);
    if (base === null) return { ...UNKNOWN, updatedAt, uncommitted: changed.paths.length };
    const commitsAhead = seconds(await output(execFile, 'git', ['-C', worktree.path, 'rev-list', '--count', `refs/heads/${base}..${worktree.head}`]), 'the number of commits');
    return { updatedAt, base, commitsAhead, merged: commitsAhead === 0 && !(await neverMoved(execFile, worktree)), uncommitted: changed.paths.length };
  } catch (error) {
    console.warn(`[worktrees] ${worktree.path} could not be read: ${String(error?.stderr || error?.message).trim().split('\n')[0].slice(0, 300)}`);
    return UNKNOWN;
  }
}

export function createProjectWorktrees({ resolveProject, taskStore } = {}) {
  if (typeof resolveProject !== 'function') throw new TypeError('project worktrees: resolveProject is required');

  async function read(projectName, requestedHost) {
    if (typeof projectName !== 'string' || !projectName) throw invalid('project', 'A project name is required');
    const { project, host, location, tools } = await resolveProject(projectName, requestedHost);
    const repositories = [{ name: path.basename(location.path), checkout: location.path, own: true },
      ...readStoredRepositories({ name: project.name, repositories: location.repositories }).map(entry => ({ name: entry.name, checkout: entry.path, own: false }))];
    const checkouts = new Set(repositories.map(repository => repository.checkout));
    // By path: two listed repositories can be checkouts of the same one.
    const found = new Map();
    for (const repository of repositories) {
      let listed, base;
      try { base = await branchOf(tools.execFile, repository.checkout); listed = await listWorktrees({ projectPath: repository.checkout, execFile: tools.execFile }); }
      catch (error) { throw new TaskError(`Git could not list the worktrees of ${repository.name}.`, 409, undefined, { cause: error }); }
      // Git lists the repository's own checkout first; the rest are its linked worktrees.
      for (const worktree of listed.slice(1)) {
        if (found.has(worktree.path)) continue;
        const task = taskStore.findOpenByWorktreePath(worktree.path);
        found.set(worktree.path, {
          path: worktree.path, name: path.basename(worktree.path), repository: repository.name, own: repository.own, checkout: repository.checkout, mainBranch: base,
          branch: worktree.branch, head: worktree.head, missing: worktree.missing, locked: worktree.locked === true,
          // A project may use a linked worktree as the checkout its tasks merge into.
          main: checkouts.has(worktree.path),
          task: task && (task.host ?? 'local') === host
            ? { id: task.id, title: task.title, worktreeId: task.worktrees.find(entry => entry.worktreePath === worktree.path).id } : null,
        });
      }
    }
    return { worktrees: [...found.values()], tools, host };
  }

  const view = ({ checkout: _checkout, mainBranch: _mainBranch, task, ...worktree }, facts) => ({
    ...worktree, ...facts, task: task === null ? null : { id: task.id, title: task.title },
  });

  /** The one listed worktree at a path, with the others and the tools of its host. */
  async function find({ project, host, worktreePath } = {}) {
    if (!isWorktreePath(worktreePath)) throw invalid('worktreePath', 'Use an absolute worktree path');
    const listing = await read(project, host);
    const worktree = listing.worktrees.find(entry => entry.path === worktreePath);
    if (!worktree) throw new TaskError('Worktree not found', 404);
    return { ...listing, worktree };
  }

  return {
    async listProjectWorktrees(projectName, { host } = {}) {
      const { worktrees, tools } = await read(projectName, host);
      const views = [];
      let next = 0;
      const work = async () => {
        while (next < worktrees.length) {
          const index = next++;
          views[index] = view(worktrees[index], await standing(tools.execFile, worktrees[index], worktrees[index].mainBranch));
        }
      };
      await Promise.all(Array.from({ length: AT_ONCE }, work));
      return views;
    },

    /** One listed worktree with what removing it has to know: how it stands, and the worktrees inside it. */
    async inspectProjectWorktree(request) {
      const { worktree, worktrees, tools, host } = await find(request);
      return { worktree: { ...worktree, ...await standing(tools.execFile, worktree, worktree.mainBranch) }, tools, host,
        inside: worktrees.filter(entry => isInside(entry.path, worktree.path)).map(entry => entry.name) };
    },

    /** The space one listed worktree takes, without the worktrees inside it: those have a size of their own. */
    async measureWorktree({ project, host, worktreePath } = {}) {
      const { worktree, worktrees, tools } = await find({ project, host, worktreePath });
      if (worktree.missing) throw new TaskError('The worktree directory is missing.', 409);
      const inside = worktrees.filter(entry => !entry.missing && isInside(entry.path, worktreePath)).map(entry => entry.path);
      const outermost = inside.filter(entry => !inside.some(other => isInside(entry, other)));
      try {
        const whole = await diskUsage(tools.execFile, worktreePath);
        let { bytes, complete } = whole;
        for (const folder of outermost) {
          const part = await diskUsage(tools.execFile, folder);
          bytes -= part.bytes;
          complete = complete && part.complete;
        }
        if (bytes < 0) throw new Error(`the worktrees inside ${worktreePath} changed while it was measured`);
        return { path: worktreePath, sizeBytes: bytes, complete };
      } catch (error) {
        throw new TaskError(`The size of ${worktree.name} could not be measured.`, 503, undefined, { cause: error });
      }
    },
  };
}
