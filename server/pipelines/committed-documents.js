import path from 'node:path';
import { isBranchName } from '../../shared/pipeline-definitions.mjs';
import { runGit } from './run-worktree.js';

const objectId = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const invalid = () => new Error('Invalid Git source for task documents');

/**
 * The read-only subset used by createSafeDocReader before a task exists.
 * List each directory once. Only approved documents are opened, by blob ID,
 * on the selected host. Nothing is checked out and links are never followed.
 */
export function committedDocumentFs({ root, head, baseBranch, execFile }) {
  if (typeof root !== 'string' || !path.isAbsolute(root) || root.includes('\0')
      || typeof head !== 'string' || !objectId.test(head)
      || (baseBranch !== null && !isBranchName(baseBranch)) || typeof execFile !== 'function') throw invalid();
  const base = baseBranch === null ? head : 'refs/heads/' + baseBranch;
  const git = async (...args) => (await runGit(execFile, ['--no-optional-locks', '-C', root, ...args])).stdout;
  const folders = new Map();
  const blobs = new Map();

  async function list(tree) {
    const rows = await git('ls-tree', '-lz', tree, '--');
    const entries = new Map();
    if (!rows) return entries;
    if (!rows.endsWith('\0')) throw invalid();
    for (const row of rows.slice(0, -1).split('\0')) {
      const match = /^(040000 tree|160000 commit|(?:100644|100755|120000) blob) ([a-f0-9]{40}|[a-f0-9]{64}) +(-|\d+)\t([^/]+)$/.exec(row);
      if (!match) throw invalid();
      const [, kind, id, length, name] = match;
      const size = length === '-' ? undefined : Number(length);
      if (name === '.' || name === '..' || entries.has(name)
          || (kind.endsWith(' blob') ? !Number.isSafeInteger(size) : length !== '-')) throw invalid();
      entries.set(name, {
        id, size, nlink: 1,
        isDirectory: () => kind === '040000 tree',
        isSymbolicLink: () => kind === '120000 blob',
        isFile: () => kind === '100644 blob' || kind === '100755 blob',
      });
    }
    return entries;
  }

  const top = path.resolve(root);
  async function lstat(file) {
    const relative = path.relative(top, file);
    if (!relative || path.join(top, relative) !== file || relative.split(path.sep).includes('..')) throw invalid();
    let tree = base;
    let entry;
    for (const name of relative.split(path.sep)) {
      if (entry && !entry.isDirectory()) throw invalid();
      if (!folders.has(tree)) folders.set(tree, list(tree));
      entry = (await folders.get(tree)).get(name);
      if (!entry) throw Object.assign(new Error('Missing task document'), { code: 'ENOENT' });
      tree = entry.id;
    }
    return entry;
  }
  return {
    lstat,
    async realpath(file) {
      if (file === root) return top;
      if (!(await lstat(file)).isFile()) throw invalid();
      return file;
    },
    async readFile(file) {
      const entry = await lstat(file);
      if (!entry.isFile() || entry.size > 1_048_576) throw invalid();
      if (!blobs.has(entry.id)) blobs.set(entry.id, git('cat-file', 'blob', entry.id).then(text => Buffer.from(text)));
      return blobs.get(entry.id);
    },
  };
}
