import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import React from 'react';

const toast = vi.hoisted(() => vi.fn());
const api = vi.hoisted(() => ({ listProjectWorktrees: vi.fn(), getWorktreeSize: vi.fn(), removeProjectWorktree: vi.fn() }));
vi.mock('../../ToastContext', () => ({ useToast: () => ({ showToast: toast }) }));
vi.mock('../../../utils/tasksApi.js', async original => ({ ...(await original()), ...api }));
import WorktreesDialog from '../WorktreesDialog.jsx';

const MB = 1024 ** 2;
const tree = (name, overrides = {}) => ({ path: `/srv/worktrees/${name}`, name, repository: 'app', own: true, branch: `feature/${name}`, head: 'a'.repeat(40),
  missing: false, locked: false, main: false, updatedAt: '2026-05-01T10:00:00.000Z', base: 'main', commitsAhead: 2, merged: false, uncommitted: 0, task: null, ...overrides });
const project = { name: 'Demo', path: '/srv/app', host: 'local' };
/** Sizes answer only when the test says so. */
function heldSizes() {
  const held = new Map();
  api.getWorktreeSize.mockImplementation(({ worktreePath }) => new Promise((resolve, reject) => {
    held.set(worktreePath.split('/').at(-1), { ok: (sizeBytes, complete = true) => act(async () => resolve({ path: worktreePath, sizeBytes, complete })), fail: message => act(async () => reject(new Error(message))) });
  }));
  return held;
}
const sizes = bytes => api.getWorktreeSize.mockImplementation(async ({ worktreePath }) => ({ path: worktreePath, sizeBytes: bytes[worktreePath.split('/').at(-1)], complete: true }));
const rows = () => within(screen.getByRole('list', { name: 'Worktrees of Demo' })).getAllByRole('listitem');
const names = () => rows().map(row => within(row).getByRole('heading').textContent);
const open = (props = {}) => { const onClose = vi.fn(); return { onClose, ...render(<WorktreesDialog project={project} onClose={onClose} {...props} />) }; };

beforeEach(() => { toast.mockReset(); api.listProjectWorktrees.mockReset(); api.getWorktreeSize.mockReset(); api.removeProjectWorktree.mockReset(); });
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

describe('WorktreesDialog', () => {
  it('shows the worktrees at once, fills in each size as it comes, then the largest first with the total', async () => {
    const held = heldSizes();
    api.listProjectWorktrees.mockResolvedValue([tree('a'), tree('b')]);
    open();
    await waitFor(() => expect(names()).toEqual(['a', 'b']));
    expect(screen.getAllByText('Measuring…')).toHaveLength(2);
    await held.get('a').ok(5 * MB);
    expect(within(rows()[0]).getByText('5.0 MB')).toBeTruthy();
    expect(names()).toEqual(['a', 'b']);
    expect(screen.getByText('2 worktrees, 5.0 MB so far')).toBeTruthy();
    await held.get('b').ok(20 * MB);
    expect(names()).toEqual(['b', 'a']);
    expect(screen.getByText('2 worktrees, 25 MB in total')).toBeTruthy();
  });

  it('measures at most three at a time', async () => {
    const held = heldSizes();
    api.listProjectWorktrees.mockResolvedValue(['a', 'b', 'c', 'd', 'e'].map(name => tree(name)));
    open();
    await waitFor(() => expect(held.size).toBe(3));
    await held.get('b').ok(MB);
    await waitFor(() => expect([...held.keys()]).toEqual(['a', 'b', 'c', 'd']));
  });

  it('says what each worktree is for: its task, branch, repository and state', async () => {
    sizes({ a: 3 * MB, b: 2 * MB, c: MB });
    api.listProjectWorktrees.mockResolvedValue([
      tree('a', { task: { id: 't', title: 'Faster start' }, locked: true }), tree('b', { branch: null, repository: 'mobile-app', own: false }), tree('c', { main: true })]);
    open();
    await waitFor(() => expect(screen.getByText(/in total/)).toBeTruthy());
    const [a, b, c] = rows().map(row => within(row));
    for (const text of ['Task: Faster start', 'feature/a', 'Locked', '/srv/worktrees/a', 'app']) expect(a.getByText(text)).toBeTruthy();
    expect(b.getByText('No branch, at aaaaaaa')).toBeTruthy();
    expect(b.getByText('mobile-app')).toBeTruthy();
    expect(c.getByText('Main')).toBeTruthy();
  });

  it('does not measure a folder that is gone, and keeps it out of the total', async () => {
    sizes({ b: MB });
    api.listProjectWorktrees.mockResolvedValue([tree('a', { missing: true }), tree('b')]);
    open();
    await waitFor(() => expect(screen.getByText('2 worktrees, 1.0 MB in total')).toBeTruthy());
    expect(names()).toEqual(['b', 'a']);
    expect(within(rows()[1]).getByText('Folder is missing')).toBeTruthy();
    expect(api.getWorktreeSize).toHaveBeenCalledTimes(1);
  });

  it('marks a size that could not be read in full, and the total with it', async () => {
    const held = heldSizes();
    api.listProjectWorktrees.mockResolvedValue([tree('a')]);
    open();
    await waitFor(() => expect(held.size).toBe(1));
    await held.get('a').ok(MB, false);
    expect(screen.getByText('about 1.0 MB')).toBeTruthy();
    expect(screen.getByText('1 worktree, about 1.0 MB in total')).toBeTruthy();
  });

  it('shows why a size failed, says the total leaves it out, and measures it again when asked', async () => {
    const held = heldSizes();
    api.listProjectWorktrees.mockResolvedValue([tree('a'), tree('b')]);
    open();
    await waitFor(() => expect(held.size).toBe(2));
    await held.get('a').fail('The size of a could not be measured.');
    await held.get('b').ok(MB);
    expect(screen.getByText('The size of a could not be measured.')).toBeTruthy();
    expect(screen.getByText('2 worktrees, 1.0 MB in total without 1 that could not be measured')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Measure a again' }));
    expect(screen.getByText('Measuring…')).toBeTruthy();
    await held.get('a').ok(2 * MB);
    expect(screen.getByText('2 worktrees, 3.0 MB in total')).toBeTruthy();
  });

  it('says so when there are none, and when they cannot be listed, with Try again', async () => {
    api.listProjectWorktrees.mockResolvedValueOnce([]);
    open();
    await waitFor(() => expect(screen.getByText('Demo has no worktrees besides its own checkout.')).toBeTruthy());
    cleanup();
    api.listProjectWorktrees.mockRejectedValueOnce(new Error('Server unreachable')).mockResolvedValueOnce([tree('a')]);
    sizes({ a: MB });
    open();
    await waitFor(() => expect(screen.getByRole('alert').textContent).toContain('Server unreachable'));
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    await waitFor(() => expect(names()).toEqual(['a']));
  });

  it('copies a path and says whether that worked', async () => {
    sizes({ a: MB });
    api.listProjectWorktrees.mockResolvedValue([tree('a')]);
    const writeText = vi.fn().mockResolvedValueOnce().mockRejectedValueOnce(new Error('denied'));
    vi.stubGlobal('navigator', { clipboard: { writeText } });
    open();
    fireEvent.click(await screen.findByRole('button', { name: 'Copy path of a' }));
    await waitFor(() => expect(toast).toHaveBeenCalledWith({ type: 'success', message: 'Path copied' }));
    expect(writeText).toHaveBeenCalledWith('/srv/worktrees/a');
    fireEvent.click(screen.getByRole('button', { name: 'Copy path of a' }));
    await waitFor(() => expect(toast).toHaveBeenCalledWith({ type: 'error', message: 'The path could not be copied' }));
  });

  it('lets a project on several hosts choose one, and ignores answers for the host before', async () => {
    const held = heldSizes();
    api.listProjectWorktrees.mockResolvedValueOnce([tree('a')]).mockResolvedValueOnce([tree('a')]);
    open({ project: { ...project, defaultHost: 'local', locations: [{ host: 'local', path: '/srv/app' }, { host: 'devbox', path: '/home/ops/app' }] } });
    await waitFor(() => expect(held.size).toBe(1));
    expect(api.listProjectWorktrees.mock.calls[0]).toEqual(['Demo', { host: 'local', signal: expect.any(AbortSignal) }]);
    const before = held.get('a');
    fireEvent.change(screen.getByLabelText('Host'), { target: { value: 'devbox' } });
    await waitFor(() => expect(held.get('a')).not.toBe(before));
    await before.ok(9 * MB);
    expect(screen.queryByText('9.0 MB')).toBeNull();
    expect(api.getWorktreeSize.mock.calls[0][0].signal.aborted).toBe(true);
    await held.get('a').ok(MB);
    expect(screen.getByText('1 worktree, 1.0 MB in total')).toBeTruthy();
    expect(api.getWorktreeSize).toHaveBeenLastCalledWith({ project: 'Demo', host: 'devbox', worktreePath: '/srv/worktrees/a', signal: expect.any(AbortSignal) });
  });

  const MERGED = { commitsAhead: 0, merged: true };
  const openWith = async (...listed) => { sizes(Object.fromEntries(listed.map(entry => [entry.name, MB]))); api.listProjectWorktrees.mockResolvedValue(listed); open(); await waitFor(() => expect(screen.getByText(/in total/)).toBeTruthy()); };
  const row = name => within(rows().find(item => within(item).getByRole('heading').textContent === name));

  it('says when each was last updated and whether it is merged', async () => {
    await openWith(tree('a', MERGED), tree('b', { commitsAhead: 1 }), tree('c'), tree('d', { commitsAhead: 0 }), tree('e', { base: null, commitsAhead: null, merged: null }),
      tree('f', { ...MERGED, uncommitted: 3 }), tree('g', { updatedAt: null, base: null, commitsAhead: null, merged: null, uncommitted: null }));
    const date = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' }).format(new Date('2026-05-01T10:00:00.000Z'));
    for (const [name, text] of [['a', 'Merged into main'], ['b', '1 commit not in main'], ['c', '2 commits not in main'], ['d', 'No commits of its own'], ['e', 'Cannot tell if it is merged'], ['f', '3 uncommitted changes'], ['g', 'Last update unknown']]) expect(row(name).getByText(text)).toBeTruthy();
    expect(row('a').getByText(`Updated ${date}`)).toBeTruthy();
  });

  it('offers Remove only for a merged worktree that nothing visible holds back', async () => {
    await openWith(tree('ok', MERGED), tree('ahead'), tree('new', { commitsAhead: 0 }), tree('dirty', { ...MERGED, uncommitted: 1 }), tree('locked', { ...MERGED, locked: true }), tree('main', { ...MERGED, main: true }));
    expect(screen.getAllByRole('button', { name: /^Remove / }).map(button => button.getAttribute('aria-label'))).toEqual(['Remove ok']);
  });

  it('removes after a confirmation, and takes the row and its size away', async () => {
    await openWith(tree('a', MERGED), tree('b'));
    fireEvent.click(screen.getByRole('button', { name: 'Remove a' }));
    expect(screen.getByRole('dialog').textContent).toContain('/srv/worktrees/a');
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(api.removeProjectWorktree).not.toHaveBeenCalled();
    api.removeProjectWorktree.mockResolvedValue({ path: '/srv/worktrees/a', removed: true, branchKept: 'feature/a', closedTask: null });
    fireEvent.click(screen.getByRole('button', { name: 'Remove a' }));
    fireEvent.click(screen.getByRole('button', { name: 'Remove worktree' }));
    await waitFor(() => expect(names()).toEqual(['b']));
    expect(api.removeProjectWorktree).toHaveBeenCalledWith({ project: 'Demo', host: undefined, worktreePath: '/srv/worktrees/a', deleteIgnored: false });
    expect(toast).toHaveBeenCalledWith({ type: 'success', message: 'Worktree a removed. Its branch feature/a was kept.' });
    expect(screen.getByText('1 worktree, 1.0 MB in total')).toBeTruthy();
  });

  it('says beforehand that the task is closed too, and afterwards when the folder had to stay', async () => {
    await openWith(tree('a', { ...MERGED, task: { id: 't', title: 'Faster start' } }));
    fireEvent.click(screen.getByRole('button', { name: 'Remove a' }));
    expect(screen.getByRole('dialog').textContent).toContain('closes it in the task “Faster start”');
    api.removeProjectWorktree.mockResolvedValue({ path: '/srv/worktrees/a', removed: false, branchKept: 'feature/a', closedTask: { id: 't', title: 'Faster start', finished: true } });
    fireEvent.click(screen.getByRole('button', { name: 'Remove worktree' }));
    await waitFor(() => expect(toast).toHaveBeenCalledWith({ type: 'success', message: 'Task Faster start closed. The folder of a was kept.' }));
    await waitFor(() => expect(api.listProjectWorktrees).toHaveBeenCalledTimes(2));
  });

  it('asks again, naming the files, before ignored files are deleted', async () => {
    await openWith(tree('a', MERGED));
    const message = 'This worktree has files Git ignores that exist nowhere else: .env.local.';
    api.removeProjectWorktree.mockRejectedValueOnce(Object.assign(new Error(message), { reasons: [{ code: 'ignored_files', message }] }))
      .mockResolvedValueOnce({ path: '/srv/worktrees/a', removed: true, branchKept: null, closedTask: null });
    fireEvent.click(screen.getByRole('button', { name: 'Remove a' }));
    fireEvent.click(screen.getByRole('button', { name: 'Remove worktree' }));
    await waitFor(() => expect(screen.getByRole('dialog').textContent).toContain('.env.local'));
    expect(toast).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Delete files and remove' }));
    await waitFor(() => expect(toast).toHaveBeenCalledWith({ type: 'success', message: 'Worktree a removed.' }));
    expect(api.removeProjectWorktree).toHaveBeenLastCalledWith(expect.objectContaining({ deleteIgnored: true }));
  });

  it('shows why a removal was refused and keeps the worktree', async () => {
    await openWith(tree('a', MERGED));
    api.removeProjectWorktree.mockRejectedValue(Object.assign(new Error('Close zsh (PID 22) first.'), { reasons: [{ code: 'in_use', message: 'x' }] }));
    fireEvent.click(screen.getByRole('button', { name: 'Remove a' }));
    fireEvent.click(screen.getByRole('button', { name: 'Remove worktree' }));
    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain('Cannot remove a');
    expect(alert.textContent).toContain('zsh (PID 22)');
    expect(toast).toHaveBeenCalledWith({ type: 'error', message: 'Worktree a was not removed.' });
    api.removeProjectWorktree.mockResolvedValueOnce({ removed: true, closedTask: null, branchKept: null });
    fireEvent.click(screen.getByRole('button', { name: 'Remove a' }));
    fireEvent.click(screen.getByRole('button', { name: 'Remove worktree' }));
    await screen.findByText(/no worktrees besides/);
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('shows an error toast without a banner for non-in_use refusals such as uncommitted changes', async () => {
    await openWith(tree('a', MERGED));
    const message = 'This worktree has 2 uncommitted changes. Commit or discard them first.';
    api.removeProjectWorktree.mockRejectedValueOnce(Object.assign(new Error(message), { reasons: [{ code: 'uncommitted', message }] }));
    fireEvent.click(screen.getByRole('button', { name: 'Remove a' }));
    fireEvent.click(screen.getByRole('button', { name: 'Remove worktree' }));
    await waitFor(() => expect(toast).toHaveBeenCalledWith({ type: 'error', message }));
    expect(screen.queryByRole('alert')).toBeNull();
    expect(names()).toEqual(['a']);
  });

  it('stops asking when closed', async () => {
    const held = heldSizes();
    api.listProjectWorktrees.mockResolvedValue(['a', 'b', 'c', 'd'].map(name => tree(name)));
    const { onClose, unmount } = open();
    await waitFor(() => expect(held.size).toBe(3));
    fireEvent.click(screen.getByRole('button', { name: 'Done' }));
    expect(onClose).toHaveBeenCalledTimes(1);
    unmount();
    await held.get('a').ok(MB);
    expect(api.getWorktreeSize).toHaveBeenCalledTimes(3);
  });
});
