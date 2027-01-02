import { afterEach, describe, expect, it, vi } from 'vitest';
import { formatDiskSize, getWorktreeSize, listProjectWorktrees, parseProjectWorktree } from '../tasksApi';

const worktree = (overrides = {}) => ({ path: '/srv/worktrees/app-fix', name: 'app-fix', repository: 'app', own: true, branch: 'feature/fix', head: 'a'.repeat(40),
  missing: false, locked: false, main: false, task: { id: '7a000000-0000-4000-8000-000000000001', title: 'Fix' }, ...overrides });
const reply = (body, { ok = true, status = 200 } = {}) => ({ ok, status, json: async () => body });
const page = (data, currentPage = 0, hasNextPage = false) => ({ data, page: { currentPage, size: 100, totalElements: data.length, totalPages: 1, hasNextPage } });
const stub = (...answers) => { const fetchMock = vi.fn(); answers.forEach(answer => fetchMock.mockResolvedValueOnce(answer)); vi.stubGlobal('fetch', fetchMock); return fetchMock; };
afterEach(() => vi.unstubAllGlobals());

describe('listProjectWorktrees', () => {
  it('reads every page, for the chosen host', async () => {
    const fetchMock = stub(reply(page([worktree()], 0, true)), reply(page([worktree({ path: '/srv/worktrees/b', name: 'b', branch: null, task: null })], 1)));
    expect((await listProjectWorktrees('My App', { host: 'devbox' })).map(entry => entry.name)).toEqual(['app-fix', 'b']);
    expect(fetchMock.mock.calls.map(call => call[0])).toEqual([0, 1].map(n => `/api/tasks/project-worktrees?project=My%20App&host=devbox&page=${n}&size=100&sort=path%2Casc`));
  });

  it('keeps exactly the known fields, and refuses a malformed one', () => {
    expect(parseProjectWorktree({ ...worktree(), extra: 1 })).toEqual(worktree());
    for (const [field, value] of [['path', 'x'], ['name', ''], ['repository', null], ['own', 1], ['branch', ''], ['head', 'x'], ['missing', null], ['locked', 'no'], ['main', undefined], ['task', undefined], ['task', { id: 'x', title: 'y' }], ['task', { id: worktree().task.id, title: '' }]]) {
      expect(() => parseProjectWorktree(worktree({ [field]: value })), field).toThrow(field);
    }
  });

  it('refuses a response without its page, a blank project, and passes on the reason of a refusal', async () => {
    stub(reply([worktree()]));
    await expect(listProjectWorktrees('Demo')).rejects.toThrow('Invalid project worktrees response');
    await expect(listProjectWorktrees(' ')).rejects.toThrow('project');
    stub(reply({ message: 'Git could not list the worktrees of app.' }, { ok: false, status: 409 }));
    await expect(listProjectWorktrees('Demo')).rejects.toThrow('Git could not list the worktrees of app.');
  });
});

describe('getWorktreeSize', () => {
  it('asks for one worktree and checks every field of the answer', async () => {
    const fetchMock = stub(reply({ path: '/srv/a b', sizeBytes: 0, complete: false, extra: 1 }));
    expect(await getWorktreeSize({ project: 'Demo', host: 'devbox', worktreePath: '/srv/a b' })).toEqual({ path: '/srv/a b', sizeBytes: 0, complete: false });
    expect(fetchMock.mock.calls[0][0]).toBe('/api/tasks/project-worktrees/size?project=Demo&host=devbox&worktreePath=%2Fsrv%2Fa%20b');
    for (const bad of [{ path: '/other', sizeBytes: 1, complete: true }, { path: '/a', sizeBytes: -1, complete: true }, { path: '/a', sizeBytes: 1.5, complete: true }, { path: '/a', sizeBytes: 1 }, null]) {
      stub(reply(bad));
      await expect(getWorktreeSize({ project: 'Demo', worktreePath: '/a' })).rejects.toThrow('Invalid worktree size');
    }
    await expect(getWorktreeSize({ project: 'Demo', worktreePath: 'a' })).rejects.toThrow('worktreePath');
    await expect(getWorktreeSize({ project: '', worktreePath: '/a' })).rejects.toThrow('project');
  });
});

describe('formatDiskSize', () => {
  it.each([[0, '0 KB'], [1023, '1 KB'], [4096, '4 KB'], [1024 ** 2 - 1, '1.0 MB'], [1.5 * 1024 ** 2, '1.5 MB'], [1023.99 * 1024 ** 2, '1.0 GB'], [1024 ** 3, '1.0 GB'], [25 * 1024 ** 3, '25 GB'], [1024 ** 4, '1.0 TB'], [5000 * 1024 ** 4, '5000 TB']])('writes %d bytes as %s', (bytes, text) => {
    expect(formatDiskSize(bytes)).toBe(text);
  });
  it('refuses what is no size', () => { for (const bad of [-1, NaN, '1', null]) expect(() => formatDiskSize(bad)).toThrow('bytes'); });
});
