import { describe, expect, it, vi } from 'vitest';
import { committedDocumentFs } from '../pipelines/committed-documents.js';
import { createSafeDocReader } from '../pipelines/safe-doc-reader.js';

const root = '/project';
const head = 'a'.repeat(40);
const id = 'b'.repeat(40);
const git = vi.fn();
const reader = execFile => createSafeDocReader({
  host: 'devbox', roots: [root], fs: committedDocumentFs({ root, head, baseBranch: null, execFile }),
});

describe('documents in a new task', () => {
  it.each([{ root: 'relative' }, { head: '-q' }, { baseBranch: '../other' }, { execFile: null }])(
    'refuses invalid source fields %o before running Git', fields => {
      expect(() => committedDocumentFs({ root, head, baseBranch: null, execFile: git, ...fields })).toThrow(/source/);
      expect(git).not.toHaveBeenCalled();
    },
  );

  it.each(['bad entry\0', '100644 blob bad 1\tx.md\0', '100644 blob ' + id + ' -\tx.md\0',
    '100644 blob ' + id + ' 1\t../x.md\0', '100644 blob ' + id + ' 1\tx.md'])(
    'never treats a broken listing as an absent optional file (%#)', async stdout => {
      const execFile = vi.fn(async () => ({ stdout }));
      await expect(reader(execFile)('x.md', true)).rejects.toMatchObject({ status: 503 });
      expect(execFile).toHaveBeenCalledTimes(1);
    },
  );

  it('refuses oversized blobs without reading their contents', async () => {
    const execFile = vi.fn(async () => ({ stdout: '100644 blob ' + id + ' 1048577\tx.md\0' }));
    await expect(reader(execFile)('x.md')).rejects.toThrow(/1 MiB/);
    expect(execFile).toHaveBeenCalledTimes(1);
  });

  it('keeps all reads on the selected host and caches immutable objects for one review', async () => {
    const execFile = vi.fn(async (cmd, args) => {
      expect(cmd).toBe('git');
      expect(args.slice(0, 3)).toEqual(['--no-optional-locks', '-C', root]);
      if (args[3] === 'ls-tree') {
        expect(args).toContain(head);
        return { stdout: '100644 blob ' + id + ' 5\tx.md\0' };
      }
      expect(args.slice(3)).toEqual(['cat-file', 'blob', id]);
      return { stdout: 'file\n' };
    });
    const read = reader(execFile);
    expect((await read('x.md')).text).toBe('file\n');
    expect((await read('x.md')).text).toBe('file\n');
    expect(await read('absent.md', true)).toBeNull();
    expect(execFile).toHaveBeenCalledTimes(2);
  });

  it('reads the selected base branch instead of the recorded commit', async () => {
    const execFile = vi.fn(async (_cmd, args) => ({
      stdout: args[3] === 'ls-tree' ? '100644 blob ' + id + ' 5\tx.md\0' : 'file\n',
    }));
    const read = createSafeDocReader({
      host: 'devbox', roots: [root], fs: committedDocumentFs({ root, head, baseBranch: 'release/next', execFile }),
    });
    expect((await read('x.md')).text).toBe('file\n');
    expect(execFile.mock.calls[0][1].slice(3)).toEqual(['ls-tree', '-lz', 'refs/heads/release/next', '--']);
    expect(execFile.mock.calls.flatMap(([, args]) => args)).not.toContain(head);
  });
});
