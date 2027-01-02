/**
 * Every linked worktree of a project's repositories, and the disk space each takes. The list
 * comes from Git and is quick. A size reads the whole folder, which can take seconds, so it is
 * asked for one worktree at a time. Nothing is stored and nothing is changed.
 */

import path from 'node:path';
import { listWorktrees } from '../pipelines/run-worktree.js';
import { readStoredRepositories } from '../project-repositories.js';
import { TaskError } from './task-service.js';

const PATH_MAX = 1024;
const SIZE_TIMEOUT_MS = 120_000;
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
      let listed;
      try { listed = await listWorktrees({ projectPath: repository.checkout, execFile: tools.execFile }); }
      catch (error) { throw new TaskError(`Git could not list the worktrees of ${repository.name}.`, 409, undefined, { cause: error }); }
      // Git lists the repository's own checkout first; the rest are its linked worktrees.
      for (const worktree of listed.slice(1)) {
        if (found.has(worktree.path)) continue;
        const task = taskStore.findOpenByWorktreePath(worktree.path);
        found.set(worktree.path, {
          path: worktree.path, name: path.basename(worktree.path), repository: repository.name, own: repository.own,
          branch: worktree.branch, head: worktree.head, missing: worktree.missing, locked: worktree.locked === true,
          // A project may use a linked worktree as the checkout its tasks merge into.
          main: checkouts.has(worktree.path),
          task: task && (task.host ?? 'local') === host ? { id: task.id, title: task.title } : null,
        });
      }
    }
    return { worktrees: [...found.values()], tools };
  }

  return {
    async listProjectWorktrees(projectName, { host } = {}) {
      return (await read(projectName, host)).worktrees;
    },

    /** The space one listed worktree takes, without the worktrees inside it: those have a size of their own. */
    async measureWorktree({ project, host, worktreePath } = {}) {
      if (!isWorktreePath(worktreePath)) throw invalid('worktreePath', 'Use an absolute worktree path');
      const { worktrees, tools } = await read(project, host);
      const worktree = worktrees.find(entry => entry.path === worktreePath);
      if (!worktree) throw new TaskError('Worktree not found', 404);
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
