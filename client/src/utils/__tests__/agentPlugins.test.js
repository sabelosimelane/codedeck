import { afterEach, describe, expect, it, vi } from 'vitest';
import { parseAgentPlugin } from '../agentPlugins';
import { listAgentPlugins } from '../pipelinesApi';

const plugin = (id, enabled = true, switchable = true) => ({ id, enabled, switchable });

describe('parseAgentPlugin', () => {
  it.each([
    plugin('notes@example-market'),
    plugin('browser.tools@example_market-2', false),
    plugin('spell-check@example-market', null),
    plugin('notes plus@example-market', null, false),
  ])('keeps a valid plugin (%j)', (record) => {
    expect(parseAgentPlugin(record, 0)).toEqual(record);
  });

  it.each([
    [null, 'row'], [[], 'row'], ['notes@example-market', 'row'],
    [{ enabled: true, switchable: true }, 'id'], [plugin(''), 'id'], [plugin(7), 'id'], [plugin('a'.repeat(501)), 'id'],
    [{ id: 'notes@example-market', switchable: true }, 'enabled'], [plugin('notes@example-market', 'yes'), 'enabled'], [plugin('notes@example-market', 1), 'enabled'],
    [{ id: 'notes@example-market', enabled: true }, 'switchable'], [plugin('notes@example-market', true, 'yes'), 'switchable'],
    // The backend says a name can be switched only when a launch command can carry it.
    [plugin('notes plus@example-market', true, true), 'switchable'], [plugin('notes@example-market', true, false), 'switchable'],
  ])('refuses %j, naming %s', (record, field) => {
    expect(() => parseAgentPlugin(record, 3)).toThrow(`Invalid agent plugin index 3 field ${field}`);
  });
});

describe('listAgentPlugins', () => {
  afterEach(() => vi.unstubAllGlobals());
  const page = (data, hasNextPage) => ({ ok: true, status: 200, json: async () => ({ data, page: { hasNextPage } }) });

  it('reads every page of the installed plugins and checks each one', async () => {
    const fetch = vi.fn()
      .mockResolvedValueOnce(page([plugin('browser.tools@example_market-2', false)], true))
      .mockResolvedValueOnce(page([plugin('notes@example-market')], false));
    vi.stubGlobal('fetch', fetch);
    await expect(listAgentPlugins()).resolves.toEqual([plugin('browser.tools@example_market-2', false), plugin('notes@example-market')]);
    expect(fetch.mock.calls.map(call => call[0])).toEqual(['/api/pipelines/agent-plugins?page=0&size=100', '/api/pipelines/agent-plugins?page=1&size=100']);
  });

  it('fails as a whole on a plugin that is not valid', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(page([plugin('notes@example-market'), { id: 'spell-check@example-market' }], false)));
    await expect(listAgentPlugins()).rejects.toThrow('Invalid agent plugin index 1 field enabled');
  });

  it('carries the backend’s message when the plugins could not be read', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce({ ok: false, status: 500,
      json: async () => ({ status: 500, message: 'The plugins installed in Claude Code could not be read' }) }));
    await expect(listAgentPlugins()).rejects.toMatchObject({ status: 500, message: 'The plugins installed in Claude Code could not be read' });
  });
});
