/**
 * Committing in Main: the project's own checkout of one of its repositories. The assistant
 * proposes it when Main holds uncommitted work that must be committed before anything else can
 * happen (a new task pulls Main first and refuses a dirty one), and no task exists to commit in.
 *
 * Only the paths the owner approved are committed, on the branch the card names: a Main that has
 * moved to another branch, or a path with nothing to commit, is refused and nothing is committed.
 * Paths are read literally, so no pathspec can widen what the owner saw.
 */

import { validateProposalPayloadShape } from './proposal-payloads.js';

const GIT_TIMEOUT_MS = 30_000;
const PUSH_TIMEOUT_MS = 120_000;

class MainCommitError extends Error {
  constructor(message, status, errors) {
    super(message);
    this.status = status;
    if (errors) this.errors = errors;
  }
}

const firstLine = text => String(text ?? '').trim().split('\n')[0].slice(0, 300);

export function createMainCommit({ repositories, execFile } = {}) {
  if (typeof repositories?.list !== 'function') throw new TypeError('createMainCommit: repositories.list is required');
  if (typeof execFile !== 'function') throw new TypeError('createMainCommit: execFile is required');

  // A push must never wait on a password prompt nobody can see: Git fails instead.
  const git = (cwd, args, timeout = GIT_TIMEOUT_MS) => new Promise((resolve, reject) => {
    execFile('git', ['--literal-pathspecs', '-C', cwd, ...args], { timeout, encoding: 'utf8', maxBuffer: 10 * 1024 * 1024, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } }, (error, stdout, stderr) => {
      if (error) {
        error.stderr = String(stderr ?? '');
        reject(error);
        return;
      }
      resolve(String(stdout ?? ''));
    });
  });

  /** Paths with uncommitted changes (tracked or untracked), as `git status -z` prints them. */
  async function changedPaths(cwd) {
    const entries = (await git(cwd, ['status', '--porcelain=v1', '-z', '--untracked-files=all'])).split('\0');
    const changed = new Set();
    for (let i = 0; i < entries.length; i += 1) {
      const entry = entries[i];
      if (entry.length < 4) continue;
      changed.add(entry.slice(3));
      // A rename or copy is followed by the path it came from, which is changed too.
      if (entry[0] === 'R' || entry[0] === 'C') {
        i += 1;
        if (entries[i]) changed.add(entries[i]);
      }
    }
    return changed;
  }

  // Git refuses two commits at once in one repository; they run one at a time.
  let queue = Promise.resolve();
  const serial = action => {
    const result = queue.then(action);
    queue = result.then(() => undefined, () => undefined);
    return result;
  };

  /** The repository's Main checkout, refused unless it is a working tree on the expected branch. */
  async function mainOn(projectName, repository, branch, nothingDone) {
    const entry = (await repositories.list(projectName)).find(candidate => candidate.name === repository);
    if (!entry) throw new MainCommitError(`${projectName} has no repository called ${repository}.`, 404);
    if (!entry.usable) throw new MainCommitError(`${repository} is not a Git working tree at ${entry.path}.`, 409);
    let onBranch = null;
    try {
      onBranch = (await git(entry.path, ['symbolic-ref', '--quiet', '--short', 'HEAD'])).trim() || null;
    } catch {
      // symbolic-ref fails on a detached HEAD, which is no branch: refused below.
      onBranch = null;
    }
    if (onBranch !== branch) {
      throw new MainCommitError(`${repository} is on ${onBranch ?? 'no branch (detached HEAD)'}, not ${branch}. ${nothingDone}`, 409);
    }
    return entry;
  }

  return {
    commit(projectName, payload) {
      if (typeof projectName !== 'string' || !projectName) return Promise.reject(new MainCommitError('A project name is required.', 400));
      const errors = validateProposalPayloadShape('commit_main', payload);
      if (errors.length) return Promise.reject(new MainCommitError('One or more fields failed validation.', 400, errors));
      const { repository, branch, paths, message } = payload;
      return serial(async () => {
        const entry = await mainOn(projectName, repository, branch, 'Nothing was committed.');

        const changed = await changedPaths(entry.path);
        const unchanged = paths.filter(item => !changed.has(item));
        if (unchanged.length) {
          throw new MainCommitError(`Nothing to commit at ${unchanged.join(', ')} in ${repository}. Nothing was committed.`, 409);
        }

        try {
          await git(entry.path, ['add', '--all', '--', ...paths]);
          // --only commits these paths alone, whatever else is staged.
          await git(entry.path, ['commit', '--only', '--message', message.trim(), '--', ...paths]);
        } catch (error) {
          throw new MainCommitError(`Git could not commit in ${repository}: ${firstLine(error.stderr || error.message)}`, 409);
        }
        const commit = (await git(entry.path, ['rev-parse', 'HEAD'])).trim();
        const remaining = await changedPaths(entry.path);
        return { repository, branch, commit, paths, uncommittedCount: remaining.size };
      });
    },

    /** Pushes the branch Main is on to one remote, never forced; a remote that moved on refuses it. */
    push(projectName, payload) {
      if (typeof projectName !== 'string' || !projectName) return Promise.reject(new MainCommitError('A project name is required.', 400));
      const errors = validateProposalPayloadShape('push_main', payload);
      if (errors.length) return Promise.reject(new MainCommitError('One or more fields failed validation.', 400, errors));
      const { repository, branch, remote, setUpstream } = payload;
      return serial(async () => {
        const entry = await mainOn(projectName, repository, branch, 'Nothing was pushed.');
        const remotes = (await git(entry.path, ['remote'])).split('\n').map(line => line.trim()).filter(Boolean);
        if (!remotes.includes(remote)) {
          throw new MainCommitError(`${repository} has no remote called ${remote} (remotes: ${remotes.join(', ') || 'none'}). Nothing was pushed.`, 409);
        }
        const commit = (await git(entry.path, ['rev-parse', 'HEAD'])).trim();
        try {
          await git(entry.path, ['push', ...(setUpstream ? ['--set-upstream'] : []), remote, `refs/heads/${branch}:refs/heads/${branch}`], PUSH_TIMEOUT_MS);
        } catch (error) {
          const lines = String(error.stderr || error.message).split('\n').map(line => line.trim()).filter(Boolean);
          const reason = lines.find(line => /rejected|error:|fatal:/i.test(line)) ?? lines[0] ?? 'unknown error';
          throw new MainCommitError(`Git could not push ${branch} of ${repository} to ${remote}: ${reason.slice(0, 300)}`, 409);
        }
        return { repository, branch, remote, commit, upstream: setUpstream ? `${remote}/${branch}` : null };
      });
    },
  };
}
