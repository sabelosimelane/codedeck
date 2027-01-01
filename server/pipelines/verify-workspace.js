import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { runGit } from './run-worktree.js';

const workspaceName = /^workspace-(\d+)-(\d+)$/;
const LINK_MODE = '120000';
// What a build or test run writes beside the packages it uses. Not copied, and no change when it appears.
const TOOL_CACHES = new Set(['.vite', '.vite-temp', '.vitest', '.cache']);
const PARALLEL_FILES = 32;
const COMPARE_BYTES = 1 << 20;
// One dependency change refuses the whole correction, so a removed folder need not be held in memory.
const MAX_DEPENDENCY_CHANGES = 20;
const digest = bytes => bytes === null ? null : createHash('sha256').update(bytes).digest('hex');

function requireValue(condition, identity, expectation) {
  if (!condition) throw new Error(`Verify workspace ${identity} must be ${expectation}`);
}

function absolutePath(value, field) {
  requireValue(typeof value === 'string' && isAbsolute(value) && !value.includes('\0') && resolve(value) === value,
    field, 'a normalized absolute path');
  return value;
}

function relativePath(value, field) {
  requireValue(typeof value === 'string' && !isAbsolute(value) && !value.includes('\0')
    && value.split('/').every(part => part && part !== '.' && part !== '..' && part.toLowerCase() !== '.git'),
  field, 'a repository-relative path without Git metadata');
  return value;
}

function repositoryName(value) {
  requireValue(typeof value === 'string' && value.trim() === value && value !== '' && !/[\x00-\x1f\x7f]/.test(value)
    && !['.', '..', '.git'].includes(value.toLowerCase()), 'repository', 'a nonempty repository identity');
  return value;
}

function isInside(root, path) {
  const name = relative(root, path);
  return !isAbsolute(name) && name !== '..' && !name.startsWith('..' + sep);
}

function splitGitNames(stdout) {
  return stdout.split('\0').filter(Boolean);
}

function invokeGit(execFile, root) {
  requireValue(typeof execFile === 'function', 'execFile', 'a function');
  return async args => (await runGit(execFile, ['--no-optional-locks', '-C', root, ...args])).stdout;
}

async function lstat(path) {
  try {
    return await fs.lstat(path);
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return null;
    throw error;
  }
}

// Do not traverse symlink parents when reading or writing candidate files.
async function parentDirectory(root, name, { create, allowMissing = false } = {}) {
  let parent = root;
  for (const part of name.split('/').slice(0, -1)) {
    parent = join(parent, part);
    let stat = await lstat(parent);
    if (!stat && create) {
      await create(parent);
      stat = await lstat(parent);
    }
    if (!stat && allowMissing) return true;
    if (!stat?.isDirectory()) return false;
  }
  return true;
}

async function linkTarget(root, name, path) {
  const link = await fs.readlink(path);
  requireValue(!isAbsolute(link) && isInside(root, resolve(dirname(path), link)), name, 'a relative link inside its repository');
  const physical = await fs.realpath(path).catch(error => {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return null;
    throw error;
  });
  requireValue(physical === null || isInside(root, physical), name, 'a link resolving inside its repository');
  return Buffer.from(link);
}

async function readEntry(root, name) {
  if (!await parentDirectory(root, name)) return null;
  const path = join(root, name);
  const stat = await lstat(path);
  if (!stat || stat.isDirectory()) return null;
  if (stat.isSymbolicLink()) return { type: 'link', mode: stat.mode & 0o7777, bytes: await linkTarget(root, name, path), stat };
  requireValue(stat.isFile(), name, 'a regular file or repository link');
  // O_NOFOLLOW keeps an intervening symlink at the leaf from redirecting the read.
  const handle = await fs.open(path, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  try {
    const opened = await handle.stat();
    requireValue(opened.isFile() && opened.dev === stat.dev && opened.ino === stat.ino, name, 'the same regular file during the read');
    return { type: 'file', mode: opened.mode & 0o7777, bytes: await handle.readFile(), stat: opened };
  } finally {
    await handle.close();
  }
}

async function repositoryRoots(repositories, needsWorkspace) {
  requireValue(Array.isArray(repositories) && repositories.length > 0, needsWorkspace ? 'places' : 'repositories',
    'a nonempty array');
  const names = new Set();
  const sources = new Set();
  const workspaces = new Set();
  const places = [];
  for (const entry of repositories) {
    const repository = repositoryName(entry?.repository);
    const worktreePath = absolutePath(entry.worktreePath, `${repository} worktreePath`);
    const source = await fs.realpath(worktreePath);
    const path = needsWorkspace ? absolutePath(entry.path, `${repository} path`) : null;
    const workspace = needsWorkspace ? await fs.realpath(path) : null;
    requireValue((await lstat(source))?.isDirectory() && !names.has(repository) && !sources.has(source),
      repository, 'a unique repository directory');
    if (needsWorkspace) {
      requireValue((await lstat(path))?.isDirectory() && workspace !== source && !workspaces.has(workspace)
        && (await lstat(workspace))?.isDirectory() && workspaceName.test(basename(dirname(workspace)))
        && basename(workspace) === encodeURIComponent(repository), repository, 'a separate Verify workspace directory');
      workspaces.add(workspace);
    }
    names.add(repository);
    sources.add(source);
    places.push({ repository, worktreePath, path, source, workspace });
  }
  requireValue([...workspaces].every(root => !sources.has(root)), 'places', 'separate from all checkout roots');
  return places;
}

async function ignoredPaths(git, paths) {
  const ignored = new Set();
  for (const path of paths) {
    try {
      await git(['check-ignore', '--no-index', '-q', '--', './' + path]);
      ignored.add(path);
    } catch (error) {
      if (Number(error.code) !== 1) throw error;
    }
  }
  return ignored;
}

async function gitEntries(git) {
  // Each entry reads "<mode> <object> <stage>\t<path>".
  const tracked = splitGitNames(await git(['ls-files', '--cached', '--stage', '-z']))
    .map(entry => ({ mode: entry.slice(0, entry.indexOf(' ')), name: entry.slice(entry.indexOf('\t') + 1) }));
  const untracked = splitGitNames(await git(['ls-files', '--others', '--exclude-standard', '-z']));
  return {
    links: new Set(tracked.filter(({ mode }) => mode === LINK_MODE).map(({ name }) => name)),
    names: new Set([...tracked.map(({ name }) => name), ...untracked]),
  };
}

/** Whether a repository path belongs to an installed dependency, which no correction may change. */
export const isDependencyPath = path => path.split('/').includes('node_modules');

/** Runs `work` for every item, a bounded number at a time. Nothing is still running when it throws. */
async function forEachFile(items, work) {
  const queue = items[Symbol.iterator]();
  let failure = null;
  await Promise.all(Array.from({ length: PARALLEL_FILES }, async () => {
    for (const item of queue) {
      if (failure) return;
      try {
        await work(item);
      } catch (error) {
        failure ??= { error };
      }
    }
  }));
  if (failure) throw failure.error;
}

async function leadsOutside(root, path) {
  const link = await fs.readlink(path);
  if (isAbsolute(link) || !isInside(root, resolve(dirname(path), link))) return true;
  const physical = await physicalPath(path);
  return physical !== null && !isInside(root, physical);
}

/**
 * The links Git tracks that lead out of the checkout, such as a script shared between projects. The
 * workspace does without them: a copied one would let a write in the workspace reach another place.
 * One that is new or differs from what Git holds is left for readEntry to refuse.
 */
async function outsideLinks(git, source, links) {
  const outside = new Set();
  for (const name of links) {
    relativePath(name, 'Git path');
    const path = join(source, name);
    if (!await parentDirectory(source, name, { allowMissing: true }) || !(await lstat(path))?.isSymbolicLink()) continue;
    if (!await leadsOutside(source, path)) continue;
    const changed = await git(['diff', '--no-ext-diff', '--name-only', '-z', '--', ':(top,literal)' + name]);
    if (!changed) outside.add(name);
  }
  return outside;
}

/** The Git files of a checkout, every folder that holds one, and its ignored dependency folders. */
async function checkoutView({ repository, source }, execFile) {
  const git = invokeGit(execFile, source);
  const { names, links } = await gitEntries(git);
  const omitted = await outsideLinks(git, source, links);
  for (const name of omitted) names.delete(name);
  const known = new Set(['']);
  for (const name of names) {
    relativePath(name, 'Git path');
    known.add(name);
    for (let parent = dirname(name); parent !== '.' && !known.has(parent); parent = dirname(parent)) known.add(parent);
  }
  const dependencies = [];
  for (const parent of known) {
    const name = join(parent, 'node_modules');
    if (known.has(name)) continue;
    const stat = await lstat(join(source, name));
    if (!stat?.isDirectory() && !stat?.isSymbolicLink()) continue;
    if ((await ignoredPaths(git, [name + (stat.isDirectory() ? '/' : '')])).size) dependencies.push(name);
  }
  return { repository, source, git, names, omitted, known, dependencies };
}

async function physicalPath(path) {
  return fs.realpath(path).catch(error => {
    if (['ENOENT', 'ENOTDIR', 'ELOOP'].includes(error.code)) return null;
    throw error;
  });
}

function skipsDependencyEntry(folder, name) {
  return name === '.git' || (basename(folder) === 'node_modules' && TOOL_CACHES.has(name));
}

/**
 * What the dependency folder `name` of a checkout is in the workspace: its folders, and per path the file
 * to copy or the link to make. A link is made only to what the workspace holds itself. What a link reaches
 * anywhere else is taken in as files, so that writing through it cannot change another place.
 */
async function dependencyPlan(view, views, name, excluded) {
  const folders = [];
  const entries = new Map();
  const inWorkspace = (repository, path) => join('/', encodeURIComponent(repository), path);

  // Where the workspace holds a physical path, or null.
  function locate(target, taken) {
    const copy = taken.findLast(({ from }) => isInside(from, target));
    if (copy) return inWorkspace(view.repository, join(copy.name, relative(copy.from, target)));
    for (const { repository, source, known, dependencies } of views) {
      if (!isInside(source, target)) continue;
      const path = relative(source, target);
      if (known.has(path) || dependencies.some(folder => isInside(join('/', folder), join('/', path)))) return inWorkspace(repository, path);
    }
    return null;
  }

  async function addLink(from, path, taken) {
    const lexical = resolve(dirname(from), await fs.readlink(from));
    const physical = await physicalPath(from);
    // The path as written may pass through another link; it is kept when it means the same place.
    const same = await physicalPath(lexical) === physical;
    const place = (same && locate(lexical, taken)) || (physical && locate(physical, taken));
    if (place) {
      entries.set(path, { type: 'link', from, link: relative(dirname(inWorkspace(view.repository, path)), place) || '.' });
    } else if (physical) {
      const id = `${view.repository}:${path}`;
      requireValue(!isInside(physical, view.source), id, 'a link that does not lead to a folder around its repository');
      if ((await fs.stat(physical)).isDirectory()) await addFolder(physical, path, [...taken, { from: physical, name: path }]);
      else entries.set(path, { type: 'file', from: physical });
    }
    // A link to nothing cannot be read in the checkout either, so the workspace does without it.
  }

  async function addFolder(from, folder, taken) {
    folders.push(folder);
    await Promise.all((await fs.readdir(from, { withFileTypes: true })).map(async entry => {
      const source = join(from, entry.name);
      if (skipsDependencyEntry(folder, entry.name) || excluded.includes(source)) return;
      const path = join(folder, entry.name);
      if (entry.isDirectory()) await addFolder(source, path, taken);
      else if (entry.isSymbolicLink()) await addLink(source, path, taken);
      else entries.set(path, { type: 'file', from: source });
    }));
  }

  const root = join(view.source, name);
  if ((await lstat(root)).isSymbolicLink()) await addLink(root, name, []);
  else await addFolder(root, name, []);
  return { folders, entries };
}

async function copyDependencies(view, views, destination, excluded) {
  for (const name of view.dependencies) {
    const { folders, entries } = await dependencyPlan(view, views, name, excluded);
    for (const folder of folders) await fs.mkdir(join(destination, folder), { recursive: true });
    await forEachFile(entries, async ([path, { type, from, link }]) => {
      const target = join(destination, path);
      if (type === 'link') return fs.symlink(link, target);
      const stat = await fs.lstat(from);
      requireValue(stat.isFile(), `${view.repository}:${path}`, 'a regular file or link');
      // A clone shares the disk blocks until one side is written, where the file system can do that.
      await fs.copyFile(from, target, fs.constants.COPYFILE_EXCL | fs.constants.COPYFILE_FICLONE);
      if (((await fs.lstat(target)).mode & 0o7777) !== (stat.mode & 0o7777)) await fs.chmod(target, stat.mode & 0o7777);
    });
  }
}

async function copyRepository({ source, names }, destination, excluded) {
  for (const name of names) {
    if (excluded.some(path => isInside(path, join(source, name)))) continue;
    const entry = await readEntry(source, name);
    if (!entry) continue;
    const target = join(destination, name);
    await fs.mkdir(dirname(target), { recursive: true });
    if (entry.type === 'link') await fs.symlink(entry.bytes.toString(), target);
    else {
      await fs.writeFile(target, entry.bytes, { flag: 'wx' });
      await fs.chmod(target, entry.mode);
    }
  }
}

export async function openVerifyWorkspace({ worktreePath, notesDir, stepIndex, attempt, repositories, execFile }) {
  const checkout = await fs.realpath(absolutePath(worktreePath, 'worktreePath'));
  relativePath(notesDir, 'notesDir');
  requireValue(Number.isSafeInteger(stepIndex) && stepIndex >= 0, 'stepIndex', 'a nonnegative integer');
  requireValue(Number.isSafeInteger(attempt) && attempt >= 0, 'attempt', 'a nonnegative integer');
  requireValue(typeof execFile === 'function', 'execFile', 'a function');
  const sources = await repositoryRoots(repositories, false);
  const notes = join(checkout, notesDir);
  const root = join(notes, `workspace-${stepIndex}-${attempt}`);
  const create = async path => {
    try {
      await fs.mkdir(path, { mode: 0o700 });
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
    }
  };
  requireValue(await parentDirectory(checkout, join(notesDir, 'entry'), { create }), 'notesDir', 'a directory inside the worktree');
  const places = sources.map(({ repository, worktreePath }) => ({ repository, worktreePath, path: join(root, encodeURIComponent(repository)) }));
  const current = await lstat(root);
  if (current) {
    requireValue(current.isDirectory(), 'root', 'a Verify workspace directory');
    await repositoryRoots(places, true);
  } else {
    const staging = await fs.mkdtemp(join(notes, '.verify-build-'));
    try {
      const views = [];
      for (const place of sources) views.push(await checkoutView(place, execFile));
      for (const [index, place] of places.entries()) {
        const destination = join(staging, basename(place.path));
        await fs.mkdir(destination);
        await copyRepository(views[index], destination, [staging, root]);
        await copyDependencies(views[index], views, destination, [staging, root]);
      }
      try {
        await fs.rename(staging, root);
      } catch (error) {
        if (!['EEXIST', 'ENOTEMPTY'].includes(error.code)) throw error;
        await repositoryRoots(places, true);
      }
    } finally {
      await fs.rm(staging, { recursive: true, force: true });
    }
  }
  for (const entry of await fs.readdir(notes)) {
    const parts = workspaceName.exec(entry);
    if (parts && Number(parts[1]) === stepIndex && Number(parts[2]) < attempt) {
      await discardVerifyWorkspace({ root: join(notes, entry) });
    }
  }
  return { root, places };
}

async function workspaceFiles(root, isDependency, directory = '') {
  const paths = [];
  for (const entry of await fs.readdir(join(root, directory), { withFileTypes: true })) {
    const name = relativePath(join(directory, entry.name), 'workspace path');
    if (await isDependency(name, entry)) continue;
    if (entry.isDirectory()) paths.push(...await workspaceFiles(root, isDependency, name));
    else paths.push(name);
  }
  return paths;
}

function sameEntry(before, after) {
  return before === after || (before && after && before.type === after.type && before.mode === after.mode
    && before.bytes.equals(after.bytes));
}

function changeKind(before, after) {
  if (!before) return 'added';
  if (!after) return 'deleted';
  if (before.type !== 'file' || after.type !== 'file' || before.mode !== after.mode) return 'retyped';
  return 'modified';
}

function describeChange(repository, path, before, after) {
  return {
    repository, path,
    kind: changeKind(before, after),
    before: before?.bytes ?? null, after: after?.bytes ?? null,
    beforeDigest: digest(before?.bytes ?? null), afterDigest: digest(after?.bytes ?? null),
    beforeType: before?.type ?? null, afterType: after?.type ?? null,
    beforeMode: before?.mode ?? null, afterMode: after?.mode ?? null,
  };
}

async function openFile(path) {
  return fs.open(path, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
}

async function sameBytes(left, right, size) {
  const files = [];
  try {
    for (const path of [left, right]) files.push(await openFile(path));
    const length = Math.min(size, COMPARE_BYTES);
    const buffers = files.map(() => Buffer.allocUnsafe(length));
    for (let position = 0; position < size;) {
      const [one, other] = await Promise.all(files.map((file, index) => file.read(buffers[index], 0, length, position)));
      if (one.bytesRead !== other.bytesRead || one.bytesRead === 0) return false;
      if (buffers[0].compare(buffers[1], 0, one.bytesRead, 0, one.bytesRead) !== 0) return false;
      position += one.bytesRead;
    }
    return true;
  } finally {
    for (const file of files) await file.close();
  }
}

// The entry of a dependency as a change shows it. `link` is what a link must say in the workspace.
async function dependencyEntry(path, link) {
  const stat = await lstat(path);
  if (!stat) return null;
  if (stat.isSymbolicLink()) return { type: 'link', mode: stat.mode & 0o7777, bytes: Buffer.from(link ?? await fs.readlink(path)) };
  requireValue(stat.isFile(), path, 'a regular file or link');
  return { type: 'file', mode: stat.mode & 0o7777, bytes: await fs.readFile(path) };
}

async function sameDependency(expected, path) {
  const stat = await lstat(path);
  if (!expected || !stat) return false;
  if (expected.type === 'link') return stat.isSymbolicLink() && await fs.readlink(path) === expected.link;
  const source = await lstat(expected.from);
  // Equal sizes and times prove nothing: an edit can put both back. Only the bytes do.
  return stat.isFile() && Boolean(source?.isFile()) && stat.size === source.size && (stat.mode & 0o7777) === (source.mode & 0o7777)
    && sameBytes(expected.from, path, stat.size);
}

async function dependencyFiles(root, folder) {
  const entries = await fs.readdir(join(root, folder), { withFileTypes: true });
  return (await Promise.all(entries.filter(entry => !skipsDependencyEntry(folder, entry.name)).map(entry => {
    const name = join(folder, entry.name);
    return entry.isDirectory() ? dependencyFiles(root, name) : [name];
  }))).flat();
}

/** The dependency files of the workspace that are not those of the checkout, at most MAX_DEPENDENCY_CHANGES of them. */
async function dependencyChanges(view, views, workspace, folders, excluded) {
  const expected = new Map();
  for (const name of view.dependencies) {
    for (const [path, entry] of (await dependencyPlan(view, views, name, excluded)).entries) expected.set(path, entry);
  }
  const paths = new Set(expected.keys());
  for (const folder of folders) {
    const found = (await lstat(join(workspace, folder)))?.isDirectory() ? await dependencyFiles(workspace, folder) : [folder];
    for (const path of found) paths.add(path);
  }
  const changed = [];
  await forEachFile(paths, async path => {
    if (!await sameDependency(expected.get(path), join(workspace, path))) changed.push(path);
  });
  const changes = [];
  for (const path of changed.sort().slice(0, MAX_DEPENDENCY_CHANGES)) {
    const entry = expected.get(path);
    const before = entry ? await dependencyEntry(entry.from, entry.link) : null;
    const after = await dependencyEntry(join(workspace, path));
    if (before || after) changes.push(describeChange(view.repository, path, before, after));
  }
  return changes;
}

export async function readWorkspaceChanges({ places, execFile }) {
  requireValue(typeof execFile === 'function', 'execFile', 'a function');
  const changes = [];
  const roots = await repositoryRoots(places, true);
  const views = [];
  for (const place of roots) views.push(await checkoutView(place, execFile));
  const excluded = [...new Set(roots.map(({ workspace }) => dirname(workspace)))];
  for (const [index, { repository, source, workspace }] of roots.entries()) {
    const view = views[index];
    const { git, omitted, known } = view;
    for (const name of omitted) {
      const made = await parentDirectory(workspace, name, { allowMissing: true }) && await lstat(join(workspace, name));
      requireValue(!made, `${repository}:${name}`, 'absent from the isolated copy');
    }
    const names = new Set(view.names);
    const folders = new Set();
    // Also one the checkout has not: it would hide the packages above it. One inside an ignored folder is as ignored as that.
    const working = await workspaceFiles(workspace, async (name, entry) => {
      if (basename(name) !== 'node_modules' || known.has(name) || !await parentDirectory(source, name, { allowMissing: true })) return false;
      const parent = dirname(name);
      if (!view.dependencies.includes(name)) {
        if (!(await ignoredPaths(git, [name + (entry.isDirectory() ? '/' : '')])).size) return false;
        if (parent !== '.' && (await ignoredPaths(git, [parent + '/'])).size) return true;
      }
      folders.add(name);
      return true;
    });
    const additions = working.filter(name => !names.has(name));
    const ignoreCandidates = [];
    for (const name of additions) {
      // Git rejects queries below a symlink. A directory replacing a tracked
      // link is itself a change, so still include its new descendants.
      if (await parentDirectory(source, name, { allowMissing: true })) {
        ignoreCandidates.push(name);
      }
    }
    const ignored = await ignoredPaths(git, ignoreCandidates);
    for (const name of working) if (!ignored.has(name)) names.add(name);
    const inWorkspace = new Set(working);
    const found = await dependencyChanges(view, views, workspace, folders, excluded);
    for (const path of names) {
      relativePath(path, 'Git path');
      const before = await readEntry(source, path);
      const after = inWorkspace.has(path) ? await readEntry(workspace, path) : null;
      if (!sameEntry(before, after)) found.push(describeChange(repository, path, before, after));
    }
    changes.push(...found.sort((one, other) => one.path < other.path ? -1 : 1));
  }
  return changes;
}

function verifyChange(change, places) {
  const repository = repositoryName(change?.repository);
  const place = places.get(repository);
  requireValue(place, 'repository', 'one of the supplied places');
  const path = relativePath(change.path, `${repository} path`);
  const id = `${repository}:${path}`;
  requireValue(!isDependencyPath(path), id, 'outside node_modules');
  const added = change.kind === 'added';
  requireValue(added || change.kind === 'modified', `${id} kind`, 'an addition or modification');
  requireValue(added ? change.before === null : Buffer.isBuffer(change.before), `${id} before`, 'the pinned bytes or null for an addition');
  requireValue(Buffer.isBuffer(change.after), `${id} after`, 'the validated test bytes');
  requireValue(digest(change.before) === change.beforeDigest, `${id} beforeDigest`, 'the digest of the pinned bytes');
  requireValue(digest(change.after) === change.afterDigest, `${id} afterDigest`, 'the digest of the validated bytes');
  requireValue(change.beforeType === (added ? null : 'file'), `${id} beforeType`, 'a regular file or null for an addition');
  requireValue(change.afterType === 'file', `${id} afterType`, 'a regular file');
  const mode = value => Number.isInteger(value) && value >= 0 && value <= 0o777;
  requireValue(added ? change.beforeMode === null : mode(change.beforeMode), `${id} beforeMode`, 'valid permission bits or null for an addition');
  requireValue(mode(change.afterMode) && (added || change.afterMode === change.beforeMode),
    `${id} afterMode`, 'valid permission bits matching the pinned mode for a modification');
  return { ...change, before: added ? null : Buffer.from(change.before), after: Buffer.from(change.after),
    id, source: place.source, target: join(place.source, path), added };
}

async function assertUnchanged(change) {
  const before = await readEntry(change.source, change.path);
  requireValue(before ? before.type === 'file' && before.mode === change.beforeMode && digest(before.bytes) === change.beforeDigest
    : change.added, change.id, 'unchanged since validation');
}

async function stageFile(target, bytes, mode, temps) {
  const path = join(dirname(target), '.verify-promote-' + randomUUID());
  const handle = await fs.open(path, 'wx', 0o600);
  temps.add(path);
  try {
    await handle.writeFile(bytes);
    await handle.chmod(mode);
    return { path, stat: await handle.stat() };
  } finally {
    await handle.close();
  }
}

async function rollbackFile(change) {
  const current = await readEntry(change.source, change.path);
  if (!current || current.stat.dev !== change.staged.stat.dev || current.stat.ino !== change.staged.stat.ino
    || current.type !== 'file' || current.mode !== change.afterMode || digest(current.bytes) !== change.afterDigest) return;
  if (change.added) await fs.unlink(change.target);
  else await fs.rename(change.backup.path, change.target);
}

export async function promoteWorkspaceChanges({ places, changes }) {
  const repositories = new Map((await repositoryRoots(places, true)).map(place => [place.repository, place]));
  requireValue(Array.isArray(changes), 'changes', 'an array');
  const entries = changes.map(change => verifyChange(change, repositories));
  requireValue(new Set(entries.map(change => change.target)).size === entries.length, 'changes', 'unique target paths');
  for (const change of entries) await assertUnchanged(change);
  const temps = new Set();
  const directories = [];
  const applied = [];
  let id = 'promotion';
  let committed = false;
  try {
    for (const change of entries) {
      id = change.id;
      const safe = await parentDirectory(change.source, change.path, {
        create: async path => {
          await fs.mkdir(path);
          directories.push(path);
        },
      });
      requireValue(safe, id, 'under real checkout directories');
      change.staged = await stageFile(change.target, change.after, change.afterMode, temps);
      if (!change.added) change.backup = await stageFile(change.target, change.before, change.beforeMode, temps);
    }
    for (const change of entries) {
      id = change.id;
      requireValue(await parentDirectory(change.source, change.path), id, 'under real checkout directories');
      await assertUnchanged(change);
      if (change.added) await fs.link(change.staged.path, change.target);
      else await fs.rename(change.staged.path, change.target);
      applied.push(change);
    }
    committed = true;
  } catch (error) {
    const rollbackFailures = [];
    for (const change of applied.reverse()) {
      try {
        await rollbackFile(change);
      } catch (failure) {
        rollbackFailures.push(new Error(`Verify workspace rollback failed for ${change.id}`, { cause: failure }));
      }
    }
    const failure = new Error(`Verify workspace could not promote ${id}`, { cause: error });
    if (rollbackFailures.length) throw new AggregateError([failure, ...rollbackFailures], failure.message);
    throw failure;
  } finally {
    for (const path of temps) await fs.rm(path, { force: true });
    if (!committed) {
      for (const directory of directories.reverse()) {
        await fs.rmdir(directory).catch(error => {
          if (!['ENOTEMPTY', 'ENOENT'].includes(error.code)) throw error;
        });
      }
    }
  }
}

export async function discardVerifyWorkspace({ root }) {
  absolutePath(root, 'root');
  requireValue(workspaceName.test(basename(root)), 'root', 'a Verify attempt path');
  const entry = await lstat(root);
  if (!entry) return;
  requireValue(entry.isDirectory(), 'root', 'a real Verify workspace directory');
  await fs.rm(root, { recursive: true });
}
