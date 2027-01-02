import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import WorktreeCandidatePicker from '../WorktreeCandidatePicker.jsx';

const available = { name: 'demo', path: '/git/worktrees/a123/demo', repository: 'demo', own: true,
  branch: 'feature/repair-inbox', head: 'a'.repeat(40), uncommittedCount: 0, selectable: true, reason: null };
const detached = { ...available, path: '/git/worktrees/b234/demo', branch: null, uncommittedCount: 4,
  selectable: false, reason: { code: 'detached', message: 'No branch is checked out in this worktree.' } };
const busy = { ...available, path: '/git/worktrees/mobile-spec', name: 'mobile-spec', branch: 'feature/mobile',
  selectable: false, reason: { code: 'in_use', message: 'An open workflow run is already using it.' } };
const match = { path: detached.path, progressFile: 'docs/todos/1712-demo.md', input: 'todos/1712-demo.md' };
const props = () => ({ taskLocations: [], candidates: [busy, available, detached], matches: [match], value: '', onChange: vi.fn(),
  onCreateBranch: vi.fn(), branchSuggestion: 'codex/demo', creatingBranch: false, branchError: null, taskTitle: 'Inbox preview' });
const button = name => screen.getByRole('button', { name });
const choose = entry => button('Choose ' + entry.path);
const search = value => fireEvent.change(screen.getByRole('searchbox', { name: 'Search worktrees' }), { target: { value } });

afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

describe('Workflow worktree picker', () => {
  it('groups by file match then availability and distinguishes worktrees with the same basename', () => {
    const options = props();
    render(<WorktreeCandidatePicker {...options} />);
    expect(screen.getAllByRole('heading').map(h => h.textContent)).toEqual(['Matches your todo', 'Available', 'Unavailable']);
    expect(screen.getByText('b234')).toBeTruthy();
    expect(screen.getByText('a123')).toBeTruthy();
    expect(screen.getByText('Inbox preview')).toBeTruthy();
    expect(screen.getByText('Repair inbox')).toBeTruthy();
    expect(choose(available).textContent).toContain('Clean');
    expect(screen.getByText('4 changes')).toBeTruthy();
    expect(screen.getByText(busy.reason.message)).toBeTruthy();
    expect(choose(busy).disabled).toBe(true);
    fireEvent.click(choose(busy));
    expect(options.onChange).not.toHaveBeenCalled();
    fireEvent.click(choose(available));
    expect(options.onChange).toHaveBeenCalledWith(available.path);
  });

  it('searches across names, paths, branches, task titles and matched filenames without losing a choice', () => {
    const options = props();
    render(<WorktreeCandidatePicker {...options} value={available.path} />);
    expect(screen.queryByRole('searchbox')).toBeNull();
    expect(screen.getByText(available.path)).toBeTruthy();
    fireEvent.click(button('Change location'));
    expect(choose(available).getAttribute('aria-pressed')).toBe('true');
    for (const query of ['B234', '/worktrees/b', 'inbox preview', '1712-demo.md']) {
      search(query);
      expect(choose(detached)).toBeTruthy();
      expect(screen.queryByText(available.path)).toBeNull();
    }
    search('repair inbox');
    expect(choose(available)).toBeTruthy();
    search('feature/repair');
    expect(choose(available)).toBeTruthy();
    search('mobile-spec');
    expect(choose(busy)).toBeTruthy();
    search('not here');
    expect(screen.getByText('No matching worktrees.')).toBeTruthy();
    expect(options.onChange).not.toHaveBeenCalled();
  });

  it('identifies detached worktrees even when there is no file match', () => {
    const options = props();
    render(<WorktreeCandidatePicker {...options} matches={[]} />);
    expect(screen.getByRole('heading', { name: 'Needs a branch' })).toBeTruthy();
    fireEvent.click(choose(detached));
    expect(options.onChange).toHaveBeenCalledWith(detached.path);
    expect(options.onCreateBranch).not.toHaveBeenCalled();
  });

  it('copies the exact path and reports clipboard failure without changing the location', async () => {
    const writeText = vi.fn().mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error('denied'));
    vi.stubGlobal('navigator', { clipboard: { writeText } });
    render(<WorktreeCandidatePicker {...props()} value={available.path} />);
    const copy = button('Copy path for ' + available.path);
    fireEvent.click(copy);
    expect(await screen.findByText('Path copied.')).toBeTruthy();
    expect(writeText).toHaveBeenCalledWith(available.path);
    fireEvent.click(copy);
    expect((await screen.findByRole('alert')).textContent).toContain('Could not copy');
  });

  it('only creates an edited valid branch on explicit confirmation and never submits the surrounding form', () => {
    const options = { ...props(), value: detached.path };
    const submit = vi.fn(e => e.preventDefault());
    render(<form onSubmit={submit}><WorktreeCandidatePicker {...options} /></form>);
    expect(screen.getByText('No branch')).toBeTruthy();
    fireEvent.click(button('Create branch'));
    const input = screen.getByLabelText('Branch name');
    expect(input.value).toBe('codex/demo');
    expect(screen.getByText(/uncommitted changes will stay/i)).toBeTruthy();
    fireEvent.change(input, { target: { value: '--bad' } });
    expect(button('Confirm branch creation').disabled).toBe(true);
    fireEvent.change(input, { target: { value: 'feature/unsafe;name' } });
    expect(button('Confirm branch creation').disabled).toBe(true);
    fireEvent.change(input, { target: { value: 'feature/my-branch' } });
    expect(fireEvent.keyDown(input, { key: 'Enter' })).toBe(false);
    expect(options.onCreateBranch).not.toHaveBeenCalled();
    fireEvent.click(button('Confirm branch creation'));
    expect(options.onCreateBranch).toHaveBeenCalledExactlyOnceWith(detached.path, 'feature/my-branch');
    expect(submit).not.toHaveBeenCalled();
  });

  it('keeps branch failures actionable, locks busy actions and clears the editor on a location change', () => {
    const options = { ...props(), value: detached.path };
    const { rerender } = render(<WorktreeCandidatePicker {...options} />);
    fireEvent.click(button('Create branch'));
    rerender(<WorktreeCandidatePicker {...options} creatingBranch />);
    expect(screen.getByLabelText('Branch name').disabled).toBe(true);
    expect(screen.getAllByRole('button').every(el => el.disabled)).toBe(true);
    rerender(<WorktreeCandidatePicker {...options} branchError="Branch already exists." />);
    expect(screen.getByRole('alert').textContent).toContain('Branch already exists.');
    fireEvent.click(button('Cancel'));
    expect(screen.queryByLabelText('Branch name')).toBeNull();
    fireEvent.click(button('Create branch'));
    rerender(<WorktreeCandidatePicker {...options} value={available.path} />);
    expect(screen.queryByLabelText('Branch name')).toBeNull();
    expect(screen.queryByText('Create branch')).toBeNull();
    expect(options.onCreateBranch).not.toHaveBeenCalled();
  });

  it('never offers a branch action for unavailable or unreadable worktrees', () => {
    const unreadable = { ...detached, uncommittedCount: null };
    const { rerender } = render(<WorktreeCandidatePicker {...props()} candidates={[unreadable]} value={unreadable.path} />);
    expect(screen.queryByText('Create branch')).toBeNull();
    rerender(<WorktreeCandidatePicker {...props()} value={busy.path} />);
    expect(screen.getByText(busy.reason.message)).toBeTruthy();
    expect(screen.queryByText('Create branch')).toBeNull();
    rerender(<WorktreeCandidatePicker {...props()} value={detached.path} disabled />);
    expect(button('Create branch').disabled).toBe(true);
  });

  const location = { path: '/git/domain', repository: 'demo', branch: 'task/custom-domain', label: 'Branding', selectable: true, choose: vi.fn() };
  it('matches normalized task branches', () => {
    render(<WorktreeCandidatePicker {...props()} taskLocations={[location]} />);
    search('custom domain');
    expect(button(/Branding/)).toBeTruthy();
  });

  it.each([undefined, null, [null], ...Object.keys(location).map(key => [{ ...location, [key]: null }]),
    [{ ...location, path: 'relative' }], [{ ...location, label: ' ' }], [{ ...location, repository: '' }], [{ ...location, branch: '' }]])
  ('rejects invalid taskLocations %#', value => {
    expect(() => renderToStaticMarkup(<WorktreeCandidatePicker {...props()} taskLocations={value} />)).toThrow('taskLocations');
  });

  it.each([
    ['matches', null], ['value', 'relative'], ['disabled', null], ['taskTitle', null],
    ['creatingBranch', null], ['branchSuggestion', ''], ['branchError', 2], ['onCreateBranch', false],
    ['matches', [{ ...match, path: null }]], ['matches', [{ ...match, progressFile: null }]], ['matches', [{ ...match, input: null }]],
  ])('rejects invalid %s before use', (field, value) => {
    expect(() => renderToStaticMarkup(<WorktreeCandidatePicker {...props()} {...{ [field]: value }} />)).toThrow(field);
  });
});
