import React from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import DirectoryBrowser from '../DirectoryBrowser';
import FileTree from '../FileTree';
import FileBrowserPanel from '../FileBrowserPanel';
import PreviewPage from '../PreviewPage';

vi.mock('mermaid', () => ({ default: { initialize: vi.fn() } }));
const showToast = vi.fn();
vi.mock('../ToastContext', () => ({ useToast: () => ({ showToast }) }));
afterEach(() => { cleanup(); showToast.mockClear(); vi.unstubAllGlobals(); });

const hosts = [{ name: 'local', reachability: 'reachable' }, { name: 'box', reachability: 'failing' }];
const listing = current => Response.json({ current, entries: [], parent: null });

it('shows one local default and reachability for each host', async () => {
  vi.stubGlobal('fetch', async url => url === '/api/hosts' ? Response.json(hosts) : listing('/home'));
  render(<DirectoryBrowser />);
  await screen.findByText(/box/);
  const select = screen.getByRole('combobox');
  expect(select.value).toBe('local');
  expect([...select.options].map(o => o.text)).toEqual(['local (reachable)', 'box (failing)']);
});

it.each([[null, 'hosts'], [[{ name: '', reachability: 'reachable' }], 'name'], [[{ name: 'box', reachability: 'invalid' }], 'reachability']])('rejects invalid host data %j', async (data, field) => {
  vi.stubGlobal('fetch', async url => url === '/api/hosts' ? Response.json(data) : listing('/home'));
  render(<DirectoryBrowser />);
  expect((await screen.findByRole('alert')).textContent).toContain(field);
});

it('uses remote home once and ignores delayed local listings when selecting a folder', async () => {
  let finish;
  const pending = new Promise(resolve => { finish = resolve; });
  const onSelect = vi.fn();
  vi.stubGlobal('fetch', vi.fn(async url => {
    if (url === '/api/hosts') return Response.json(hosts);
    if (url.includes('host=box')) return listing('/remote');
    return pending;
  }));
  render(<DirectoryBrowser initialPath="/local" onSelect={onSelect} />);
  await screen.findByText(/box/);
  fireEvent.change(screen.getByRole('combobox'), { target: { value: 'box' } });
  await screen.findByDisplayValue('/remote');
  await act(async () => finish(listing('/local')));
  fireEvent.click(screen.getByTitle('Select folder'));
  expect(onSelect).toHaveBeenCalledWith('/remote', 'box');
  expect(fetch.mock.calls.map(([url]) => url).filter(url => url.includes('host='))).toEqual(['/api/browse?host=box']);
});

it('keeps the tree directory picker on its project host', async () => {
  vi.stubGlobal('fetch', vi.fn(async url => url === '/api/hosts' ? Response.json(hosts) : url.startsWith('/api/files') ? Response.json([]) : listing('/repo')));
  render(<FileTree root="/repo" host="box" />);
  fireEvent.click(screen.getByTitle('Browse for a directory'));
  await screen.findByDisplayValue('/repo');
  expect(fetch).toHaveBeenCalledWith('/api/browse?path=%2Frepo&host=box');
  expect(screen.getByRole('combobox').disabled).toBe(true);
});

it.each([
  ['tree', host => <FileTree root="/repo" host={host} />],
  ['panel', host => <FileBrowserPanel onClose={() => {}} project={{ path: '/repo', name: 'repo', host }} />],
  ['preview', host => <PreviewPage filePath="/repo/file" host={host} />],
])('refreshes %s for identical paths across hosts', async (name, component) => {
  vi.stubGlobal('fetch', vi.fn(async url => {
    const host = new URL(url, location.href).searchParams.get('host');
    return Response.json(name === 'preview' ? { ...preview, content: host + '.txt', size: host.length + 4 } : [{ type: 'file', name: host + '.txt', path: '/repo/' + host + '.txt' }]);
  }));
  const view = render(component('local'));
  await screen.findByText('local.txt');
  view.rerender(component('box'));
  await screen.findByText('box.txt');
  expect(screen.queryByText('local.txt')).toBeNull();
});

it('never requests the previous project root from the next host', async () => {
  vi.stubGlobal('fetch', vi.fn(async () => Response.json([])));
  const view = render(<FileTree root="/first" host="local" />);
  view.rerender(<FileTree root="/second" host="box" />);
  expect(fetch.mock.calls.map(([url]) => url)).toEqual([
    '/api/files?root=%2Ffirst&host=local',
    '/api/files?root=%2Fsecond&host=box',
  ]);
});

const preview = { kind: 'text', format: 'text', content: 'data', size: 4, truncated: false, path: '/repo/file', name: 'file', extension: '' };
const file = { type: 'file', path: '/repo/file', name: 'file' };
const directory = { type: 'dir', path: '/repo/sub', name: 'sub', children: [] };
const treeView = <FileTree root="/repo" host="box" />;
const panelView = <FileBrowserPanel onClose={() => {}} project={{ name: 'repo', path: '/repo', host: 'box' }} />;
const previewView = <PreviewPage filePath="/repo/file" host="box" />;

async function expectError(view, response, field) {
  vi.stubGlobal('fetch', async () => response);
  await act(async () => { render(view); });
  expect(showToast).toHaveBeenCalledWith({ type: 'error', message: expect.stringContaining(field) });
  expect(screen.getByText(showToast.mock.calls[0][0].message)).toBeTruthy();
}

it.each([
  ['entries', null],
  ['entries[0]', [null]],
  ['name', [{ ...file, name: '../file' }]],
  ['path', [{ ...file, path: null }]],
  ['path', [{ ...file, path: '/repo/other' }]],
  ['type', [{ ...file, type: 'invalid' }]],
  ['children', [{ ...file, children: [] }]],
  ['children', [{ ...directory, children: null }]],
  ['children[0].name', [{ ...directory, children: [{ ...file, name: '' }] }]],
])('rejects malformed tree %s', async (field, data) => {
  await expectError(treeView, Response.json(data), field);
});

it.each([
  ['preview', null],
  ['kind', { ...preview, kind: 'invalid' }],
  ['format', { ...preview, format: 'binary' }],
  ['content', { ...preview, content: null }],
  ['content', { ...preview, kind: 'binary', format: 'binary' }],
  ['size', { ...preview, size: -1 }],
  ['truncated', { ...preview, truncated: 'false' }],
  ['path', { ...preview, path: '/other/file' }],
  ['name', { ...preview, name: 'other' }],
  ['extension', { ...preview, extension: '.txt' }],
])('rejects malformed preview %s', async (field, data) => {
  await expectError(previewView, Response.json(data), field);
});

it('allows binary previews with null content', async () => {
  vi.stubGlobal('fetch', async () => Response.json({ ...preview, kind: 'binary', format: 'binary', content: null }));
  render(previewView);
  await screen.findByText(/limited to text-based files/);
});

it('shows invalid panel tree errors', async () => {
  await expectError(panelView, Response.json([{ ...directory, children: null }]), 'children');
});

it.each([['tree', treeView], ['panel', panelView], ['preview', previewView]])('surfaces %s JSON errors', async (_, view) => {
  await expectError(view, new Response('{'), 'JSON');
});

it.each([['tree', treeView], ['panel', panelView], ['preview', previewView]])('surfaces %s HTTP errors', async (_, view) => {
  await expectError(view, Response.json({ error: 'host unreachable' }, { status: 503 }), 'host unreachable');
});
