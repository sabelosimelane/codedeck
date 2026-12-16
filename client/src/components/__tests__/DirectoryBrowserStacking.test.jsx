import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import React from 'react';
import fs from 'node:fs';
import path from 'node:path';
import DirectoryBrowser from '../DirectoryBrowser.jsx';

afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

// The folder picker is opened from shared ui dialogs (Repositories, Locations), so it must stack above them.
describe('DirectoryBrowser stacking', () => {
  it('opens above the shared dialog overlay it is launched from', () => {
    vi.stubGlobal('fetch', vi.fn(() => new Promise(() => {})));
    const css = fs.readFileSync(path.resolve(process.cwd(), 'src/components/ui/ui.css'), 'utf8');
    const dialogLayer = Number(/\.ui-overlay\s*\{[^}]*z-index:\s*(\d+)/.exec(css)?.[1]);
    expect(dialogLayer).toBeGreaterThan(0);
    render(<DirectoryBrowser initialPath="/tmp" onSelect={() => {}} onCancel={() => {}} />);
    const overlay = screen.getByText('Browse Filesystem').closest('div[style*="position: fixed"]');
    expect(Number(overlay.style.zIndex)).toBeGreaterThan(dialogLayer);
  });
});

const { showToast } = vi.hoisted(() => ({ showToast: vi.fn() }));
vi.mock('../ToastContext', () => ({ useToast: () => ({ showToast }) }));

const hosts = [{ name: 'local', reachability: 'reachable' }];
const listing = { current: '/tmp', parent: '/', entries: [] };

it.each([
  ['hosts', () => Response.json({}, { status: 500 }), 'Failed to load hosts'],
  ['browse', () => Response.json({ error: 'offline' }, { status: 503 }), 'offline'],
  ['browse', () => Response.json({ ...listing, current: '' }), 'current'],
  ['browse', () => Response.json({ ...listing, parent: 3 }), 'parent'],
  ['browse', () => Response.json({ ...listing, entries: null }), 'entries'],
  ['browse', () => Response.json({ ...listing, entries: [{ name: 'dir', path: '/tmp/dir', type: 'other' }] }), 'type'],
])('surfaces invalid %s responses to the user (%#)', async (route, response, reason) => {
  showToast.mockClear();
  vi.stubGlobal('fetch', async url => url === '/api/' + route ? response() : Response.json(url === '/api/hosts' ? hosts : listing));
  render(<DirectoryBrowser />);
  await vi.waitFor(() => expect(showToast).toHaveBeenCalledWith({
    type: 'error', message: expect.stringMatching(new RegExp(reason, 'i')),
  }), { timeout: 350 });
});
