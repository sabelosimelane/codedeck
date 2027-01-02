/** A member's own worktree (Spec §6.1): detached, under the crew folder, made ready to work in. */
import { copyFileSync, existsSync, lstatSync, mkdirSync, realpathSync, rmSync, statfsSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { runCommands } from './command.js';
import { ProblemsError } from './errors.js';
import { gitOutput } from './git.js';
import { absolute, demand, isObject } from './guard.js';

const MIN_FREE_BYTES_INSTALL = 2 * 1024 ** 3;
const MIN_FREE_BYTES_WORKTREE = 512 * 1024 ** 2;

/** Git refuses two `worktree add` at once in one repository. */
let queue = Promise.resolve();
const oneAtATime = work => {
  const result = queue.then(work);
  queue = result.catch(() => {
    // The caller of `result` gets the failure; the next one in line still runs.
  });
  return result;
};

/** One npm install at a time, with the sharing of its files, so that peak disk use stays that of one. */
let installQueue = Promise.resolve();
const oneInstallAtATime = work => {
  const result = installQueue.then(work);
  installQueue = result.catch(() => {
    // The caller of `result` gets the failure; the next install in line still runs.
  });
  return result;
};

function availableDiskBytes(folder) {
  const stats = statfsSync(realParent(folder));
  return Number(BigInt(stats.bavail) * BigInt(stats.bsize));
}

/** Beside a member worktree while it is being made ready; it stays when that never finished. */
const unfinished = worktree => `${worktree}.unready`;
/** Whether members may work there: it exists and `setup` finished in it (§6.1). */
export const isReady = worktree => existsSync(worktree) && !existsSync(unfinished(worktree));

const outside = (root, target) => {
  const relative = path.relative(root, target);
  return relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative);
};

export async function linkedRoot(runWorktree) {
  const [top, gitDir, common] = (await gitOutput(runWorktree, ['rev-parse', '--path-format=absolute', '--show-toplevel', '--git-dir', '--git-common-dir'])).split('\n');
  if (realpathSync(gitDir) === realpathSync(common)) {
    throw new Error(`${top} is the main checkout of its repository. A crew works only in a linked worktree (git worktree add)`);
  }
  return realpathSync(top);
}

/** Why an entry of `copy` cannot be copied, or null. */
async function refusal(root, entry) {
  const file = path.join(root, entry);
  if (!existsSync(file)) return 'is not there';
  if (outside(root, realpathSync(file))) return 'is a link leading outside the run worktree';
  if (!statSync(file).isFile()) return 'is not a file';
  try {
    await gitOutput(root, ['check-ignore', '-q', '--', entry]);
  } catch (error) {
    if (error.code === 1) return 'is a file Git does not ignore';
    // Git will not look past a folder that is a link.
    if (/beyond a symbolic link/.test(error.message)) return 'leads through a link';
    throw error;
  }
  return null;
}

/** The deepest part of `file` that exists, with every link followed. */
function realParent(file) {
  let folder = path.dirname(file);
  while (!existsSync(folder)) folder = path.dirname(folder);
  return realpathSync(folder);
}

export async function createMemberWorktree({ runWorktree, commit, home, runId, memberId, config, services, active = 1, signal, processes, freeBytes = availableDiskBytes }) {
  absolute(runWorktree, 'createMemberWorktree: runWorktree');
  absolute(home, 'createMemberWorktree: home');
  demand(/^[0-9a-f]{40,64}$/.test(commit), 'createMemberWorktree: commit must be a commit id');
  demand(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(runId), 'createMemberWorktree: runId must be a UUID');
  demand(/^(m[1-9]\d*|reporter)$/.test(memberId), 'createMemberWorktree: memberId must be m1, m2… or reporter');
  demand(isObject(config) && Array.isArray(config.copy) && Array.isArray(config.setup), 'createMemberWorktree: config must be a validated crew.json');
  demand(['preflight', 'start', 'init'].every(step => typeof services?.[step] === 'function'), 'createMemberWorktree: services must check, start and initialise');

  const root = await linkedRoot(runWorktree);
  const identity = { run: runId.slice(0, 8), member: memberId };
  // Spec §6.3: refused before any worktree exists.
  await services.preflight(root, { identity, active, config });
  const target = path.join(home, 'worktrees', runId.slice(0, 8), memberId);
  const needsInstall = config.setup.some(cmd => /\bnpm\s+(?:ci|install)\b/.test(cmd));
  const minFree = needsInstall ? MIN_FREE_BYTES_INSTALL : MIN_FREE_BYTES_WORKTREE;
  const demandSpace = () => {
    const free = freeBytes(target);
    demand(Number.isFinite(free), `createMemberWorktree: the free disk space for ${memberId} could not be told`);
    if (free < minFree) {
      throw new Error(`Insufficient free disk space to prepare ${memberId}: ${Math.floor(free / (1024 * 1024))} MiB free, need ${Math.floor(minFree / (1024 * 1024))} MiB`);
    }
  };
  demandSpace();
  const problems = [];
  for (const entry of config.copy) {
    const why = await refusal(root, entry);
    if (why) problems.push(`copy: ${entry} ${why}`);
  }
  if (problems.length > 0) throw new ProblemsError(`the files of copy cannot be copied from ${root}`, problems);

  await oneAtATime(async () => {
    mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
    // Written first, so that a program killed at any later point leaves it unready.
    writeFileSync(unfinished(target), '', { mode: 0o600 });
    await gitOutput(root, ['worktree', 'add', '--detach', target, commit]);
  });

  const made = realpathSync(target);
  for (const entry of config.copy) {
    const destination = path.join(made, entry);
    // A link the commit holds could lead the copy out of the member's worktree.
    if (outside(made, realParent(destination)) || lstatSync(destination, { throwIfNoEntry: false })?.isSymbolicLink()) {
      throw new Error(`copy: ${entry} would be written outside the member worktree, through a link`);
    }
    mkdirSync(path.dirname(destination), { recursive: true });
    copyFileSync(path.join(root, entry), destination);
  }
  const started = await services.start(target, { identity, config });
  const modules = path.join(target, 'node_modules');
  const freshInstall = process.platform === 'darwin' && memberId !== 'm1' && memberId !== 'reporter'
    && config.setup.length === 1 && config.setup[0] === 'npm ci --no-audit --no-fund'
    && !lstatSync(modules, { throwIfNoEntry: false });
  const runSetup = async () => {
    // The installs ahead of this one have used some of it.
    if (needsInstall) demandSpace();
    await runCommands(config.setup, 'setup', { cwd: target, env: { ...process.env, ...started.env }, signal, processes });
    // The first builder is prepared before recruitment. Later builders deduplicate immediately after install.
    if (freshInstall && existsSync(modules) && isReady(path.join(path.dirname(target), 'm1'))) {
      const helper = import.meta.portable ? import.meta.crewClone : fileURLToPath(new URL('./clone-npm.py', import.meta.url));
      const command = import.meta.portable ? '/usr/bin/python3 -I -B -c "$CLONE_NPM_HELPER"' : '/usr/bin/python3 -I -B "$CLONE_NPM_HELPER"';
      await runCommands([command], 'APFS dependency cloning', {
        cwd: target, env: { CLONE_NPM_HELPER: helper }, signal, processes,
      });
    }
  };
  await (needsInstall ? oneInstallAtATime(runSetup) : runSetup());
  await services.init(target, { identity, config, signal, processes });
  rmSync(unfinished(target));
  return { path: target, env: started.env };
}
