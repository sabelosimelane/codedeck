import { execFile } from 'node:child_process';
import { isAbsolute, join } from 'node:path';
import { promisify } from 'node:util';

const execute = promisify(execFile);
const objectId = (value) => typeof value === 'string' && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(value);
const record = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const clean = (value) => typeof value === 'string' && value.trim() && !/[\x00-\x1f\x7f]/.test(value);
function requireField(ok, field) {
  if (!ok) throw new TypeError('Delivery proof: invalid ' + field);
}

// Bind Git to this worktree (never a parent checkout) and keep historical reads
// local. Partial clones must not fetch missing objects during reporting.
function reader(cwd) {
  requireField(clean(cwd) && isAbsolute(cwd), 'cwd');
  const env = {
    PATH: process.env.PATH,
    LC_ALL: 'C',
    GIT_DIR: join(cwd, '.git'),
    GIT_WORK_TREE: cwd,
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_NO_LAZY_FETCH: '1',
    GIT_TERMINAL_PROMPT: '0',
    GIT_OPTIONAL_LOCKS: '0',
  };
  return async (command, ...args) => {
    try {
      const { stdout } = await execute(
        'git',
        [
          '--literal-pathspecs',
          '--no-replace-objects',
          '-c',
          'core.fsmonitor=false',
          '-c',
          'blame.ignoreRevsFile=',
          command,
          ...args,
        ],
        { cwd, env, timeout: 5000, maxBuffer: 4 * 1024 * 1024, encoding: 'utf8' },
      );
      return stdout;
    } catch (error) {
      if (
        error.killed ||
        ['ENOENT', 'ENOTDIR', 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER'].includes(error.code) ||
        /^fatal: (?:not a git repository|bad object |bad tree object |not a tree object|unable to read |cannot read |no such path )/m.test(
          error.stderr,
        )
      )
        return null;
      // Git diagnostics can include private file names or content.
      throw new Error('Delivery proof: git ' + command + ' failed (' + error.code + ')');
    }
  };
}

async function snapshot(git, commit) {
  const text = await git('log', '-1', '--no-patch', '--no-show-signature', '--format=%H %T %P', commit, '--');
  if (text === null) return null;
  const [id, tree, ...parents] = text.trim().split(' ');
  requireField(id === commit && objectId(tree) && parents.every(objectId), 'git commit metadata');
  return { tree, parent: parents[0] };
}

export async function sameDeliveryTree(cwd, priorCommit, baseCommit) {
  const git = reader(cwd);
  requireField(objectId(priorCommit), 'priorCommit');
  requireField(objectId(baseCommit), 'baseCommit');
  const prior = await snapshot(git, priorCommit);
  return prior !== null && prior.tree === (await snapshot(git, baseCommit))?.tree;
}

async function blob(git, commit, path) {
  const entry = await git('ls-tree', '-z', commit, '--', path);
  if (!entry) return null;
  const [metadata, name] = entry.split('\t');
  const [mode, kind, id] = metadata.split(' ');
  requireField(name === path + '\0' && objectId(id), 'git tree entry');
  return kind === 'blob' && (mode === '100644' || mode === '100755') ? id : null;
}

// Only a substantive removal can establish a repair. Keep even comment and
// whitespace lines in the ownership test, and discount unchanged code that
// merely gained a different trailing comment or indentation.
function code(line) {
  return line.replace(/(?:\/\/|\/\*|<!--|\s#|\s--\s).*$/, '').trim();
}

function removals(diff) {
  const changes = new Map();
  let additions;
  for (const line of diff.split('\n')) {
    if (line.startsWith('@@ ')) {
      const match = /^@@ -(\d+)(?:,(\d+))? \+\d+(?:,\d+)? @@/.exec(line);
      requireField(match, 'git diff hunk');
      const start = Number(match[1]),
        count = Number(match[2] ?? 1);
      requireField(
        Number.isSafeInteger(start) && Number.isSafeInteger(count) && count <= diff.length,
        'git diff range',
      );
      additions = new Set();
      for (let i = start; i < start + count; i++) changes.set(i, additions);
    } else if (additions && line.startsWith('+')) additions.add(code(line.slice(1)));
  }
  return changes;
}

function ownerOf(changes, blame, sources) {
  let owner = null,
    current,
    block,
    number = 0,
    substantive = false;
  for (const line of blame.split('\n')) {
    const header = /^([a-f0-9]+) \d+ (\d+)(?: \d+)?$/.exec(line);
    if (header) {
      requireField(objectId(header[1]) && Number(header[2]) === number + 1, 'git blame header');
      current = header[1];
    }
    if (!line.startsWith('\t')) continue;
    requireField(current, 'git blame line');
    const text = line.slice(1).trim();
    const added = changes.get(++number);
    if (!block && text.startsWith('/*')) block = '*/';
    if (!block && text.startsWith('<!--')) block = '-->';
    if (added) {
      if (!sources.has(current) || (owner && owner !== current)) return null;
      owner = current;
      const removed = code(text);
      if (!block && !/^(?:#|--|\*|;)/.test(removed) && /[\p{L}\p{N}]/u.test(removed) && !added.has(removed))
        substantive = true;
      changes.delete(number);
    }
    if (block && text.includes(block)) block = null;
    current = null;
  }
  return substantive && changes.size === 0 ? owner : null;
}

export async function replacedDelivery(request) {
  requireField(record(request), 'request');
  const { cwd, path, fix, candidate, sources } = request;
  const line = Object.hasOwn(request, 'line') ? request.line : null;
  requireField(line === null || (Number.isSafeInteger(line) && line > 0), 'line');
  const git = reader(cwd);
  requireField(
    clean(path) &&
      !/[\\*?:]/.test(path) &&
      path.split('/').every((part) => part && part !== '.' && part !== '..' && part.toLowerCase() !== '.git'),
    'path',
  );
  requireField(record(fix), 'fix');
  requireField(objectId(fix.commit), 'fix.commit');
  requireField(objectId(fix.parentCommit), 'fix.parentCommit');
  requireField(objectId(candidate), 'candidate');
  requireField(Array.isArray(sources) && Array.from(sources).every(objectId), 'sources');
  const eligible = new Set(sources);
  requireField(eligible.size === sources.length, 'sources (must be unique)');
  if (!eligible.size) return null;

  const recorded = await snapshot(git, fix.commit);
  if (!recorded?.parent) return null;
  requireField(recorded.parent === fix.parentCommit, 'fix.parentCommit (expected the first parent)');
  const before = await blob(git, fix.parentCommit, path);
  if (!before || before !== (await blob(git, candidate, path))) return null;
  const diff = await git(
    'diff',
    '--no-ext-diff',
    '--no-textconv',
    '--no-color',
    '--no-renames',
    '--unified=0',
    '--inter-hunk-context=0',
    fix.parentCommit,
    fix.commit,
    '--',
    path,
  );
  if (!diff || diff.includes('\0')) return null;
  const changes = removals(diff);
  if (!changes.size || (line !== null && !changes.has(line))) return null;
  // First-parent blame credits a merge to the delivery integrated by the
  // workflow, rather than a worker's private commit on the other parent.
  const blame = await git('blame', '--no-textconv', '--first-parent', '--porcelain', candidate, '--', path);
  return blame ? ownerOf(changes, blame, eligible) : null;
}
