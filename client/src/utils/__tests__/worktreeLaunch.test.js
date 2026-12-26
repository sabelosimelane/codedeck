import { afterEach, expect, it, vi } from 'vitest';
import { listWorktreeMatches } from '../pipelinesApi.js';
import { createWorktreeBranch } from '../tasksApi.js';

const project = 'Example';
const worktreePath = '/example/trees/a1/example';
const branch = 'codex/topic';
const match = { path: worktreePath, progressFile: 'docs/todos/topic.md', input: 'todos/topic.md' };
const query = { project, workflowId: '11111111-1111-4111-8111-111111111111', input: worktreePath + '/' + match.progressFile, host: 'studio' };
const action = { project, host: 'studio', worktreePath, branch };
const page = { currentPage: 0, size: 100, totalElements: 1, totalPages: 1, hasNextPage: false };
const respond = body => vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, json: async () => body })));
afterEach(() => vi.unstubAllGlobals());

it('looks up the file in the workflow project and host with deterministic paging', async () => {
  respond({ data: [match], page });
  expect(await listWorktreeMatches(query)).toEqual([match]);
  const url = new URL(fetch.mock.calls[0][0], 'https://example.test');
  expect(url.pathname).toBe('/api/pipelines/worktree-matches');
  expect(Object.fromEntries(url.searchParams)).toEqual({ ...query, page: '0', size: '100', sort: 'path,asc' });
});
it.each([['project', ''], ['input', null], ['input', 'x\ny'], ['workflowId', 'x'], ['host', 123]])('guards match query %s', async (field, value) => {
  await expect(listWorktreeMatches({ ...query, [field]: value })).rejects.toThrow(field);
});
it.each([['path', 'relative'], ['progressFile', '../outside.md'], ['input', null], ['input', ''], ['input','/absolute.md']])('rejects invalid match %s', async (field, value) => {
  respond({ data: [{ ...match, [field]: value }], page });
  await expect(listWorktreeMatches(query)).rejects.toThrow(field);
});
it.each(Object.keys(page))('checks match pagination %s', async field => {
  respond({ data: [match], page: { ...page, [field]: null } });
  await expect(listWorktreeMatches(query)).rejects.toThrow(field);
});
it('creates only the requested branch at the named path on the selected host', async () => {
  respond({ worktreePath, branch });
  expect(await createWorktreeBranch(action)).toEqual({ worktreePath, branch });
  expect(fetch).toHaveBeenCalledWith('/api/tasks/worktree-branch', expect.objectContaining({ method: 'POST', body: JSON.stringify(action) }));
});
it.each([['project', ''], ['host', false], ['worktreePath', 'relative'], ['worktreePath', '/' + 'x'.repeat(1024)], ['branch', '-oops'], ['branch', 'HEAD'], ['branch', 'unsafe;name']])('checks branch request %s', async (field, value) => {
  await expect(createWorktreeBranch({ ...action, [field]: value })).rejects.toThrow(field);
});
it.each(['worktreePath', 'branch'])('checks the returned %s before accepting branch creation', async field => {
  respond({ worktreePath, branch, [field]: 'other' });
  await expect(createWorktreeBranch(action)).rejects.toThrow(field);
});
