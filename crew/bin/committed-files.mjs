/** Read only the Git objects that check discovery asks for. Never check out a file or run a filter. */
import { execFileSync } from 'node:child_process';
import { lstatSync } from 'node:fs';
import path from 'node:path';
import { CheckDiscoveryError } from '../src/discover-checks.js';

export function committedFiles(root, base) {
  const invalid = () => new CheckDiscoveryError('Cannot inspect the selected base branch. Check the branch and repository on the selected host.');
  if (typeof root !== 'string' || !path.isAbsolute(root) || root.includes('\0')
    || !lstatSync(root, { throwIfNoEntry: false })?.isDirectory()) throw invalid();
  const marker = lstatSync(path.join(root, '.git'), { throwIfNoEntry: false });
  if (!marker?.isFile() && !marker?.isDirectory()) throw invalid();

  const git = (...args) => {
    try {
      return execFileSync('git', ['--no-optional-locks', ...args], {
        cwd: root, encoding: 'utf8', timeout: 5000, maxBuffer: 16 * 1024 * 1024,
        env: { ...process.env, GIT_NO_LAZY_FETCH: '1', GIT_TERMINAL_PROMPT: '0' }, stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch {
      throw invalid();
    }
  };
  if (base !== 'HEAD') {
    const prefix = 'refs/heads/';
    if (typeof base !== 'string' || !base.startsWith(prefix) || base.length > prefix.length + 200
      || base.slice(prefix.length).startsWith('-') || base === prefix + '@') throw invalid();
    git('check-ref-format', base);
  }

  // Resolve the root once. Subsequent directories and blobs are pinned by object ID
  // even if the branch moves during a preview. Do not descend into links or submodules.
  const folders = new Map();
  function list(folder) {
    if (folders.has(folder)) return folders.get(folder);
    const parent = folder === root ? null : stat(folder);
    if (folder !== root && !parent?.isDirectory()) throw invalid();
    const entries = new Map();
    const rows = git('ls-tree', '-lz', '--full-tree', folder === root ? base : parent.id, '--');
    if (rows && !rows.endsWith('\0')) throw invalid();
    for (const row of rows ? rows.slice(0, -1).split('\0') : []) {
      const match = /^(040000 tree|160000 commit|(?:100644|100755|120000) blob) ([0-9a-f]{40}|[0-9a-f]{64}) +(-|\d+)\t([^/]+)$/.exec(row);
      if (!match) throw invalid();
      const [, type, id, size, name] = match;
      if (name === '.' || name === '..' || entries.has(name) || (type.endsWith(' blob') ? !Number.isSafeInteger(Number(size)) : size !== '-')) throw invalid();
      entries.set(name, {
        name, id, size: size === '-' ? undefined : Number(size),
        isDirectory: () => type === '040000 tree',
        isFile: () => type === '100644 blob' || type === '100755 blob',
        isSymbolicLink: () => type === '120000 blob',
      });
    }
    folders.set(folder, entries);
    return entries;
  }
  function stat(file) {
    if (!file.startsWith(root + path.sep) || path.normalize(file) !== file) throw invalid();
    return list(path.dirname(file)).get(path.basename(file));
  }
  return {
    stat,
    entries: folder => [...list(folder).values()],
    read(file) {
      const blob = stat(file);
      if (!blob?.isFile()) throw invalid();
      return git('cat-file', 'blob', blob.id);
    },
  };
}
