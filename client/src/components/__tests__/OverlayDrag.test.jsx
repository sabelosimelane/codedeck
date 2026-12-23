import React from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import FileBrowserPanel from '../FileBrowserPanel';
import ShortcutsOverlay from '../ShortcutsOverlay';
import TerminalInspector from '../TerminalInspector';

const showToast = vi.fn();
vi.mock('../ToastContext', () => ({ useToast: () => ({ showToast }) }));

beforeEach(() => {
  vi.stubGlobal('fetch', async url => Response.json(url === '/api/debug/terminal-health' ? { sessions: [] } : []));
});
afterEach(() => { cleanup(); showToast.mockClear(); vi.unstubAllGlobals(); });

it.each([
  ['file browser', onClose => <FileBrowserPanel project={{ name: 'Alpha', path: '/tmp/alpha' }} onPreviewFile={() => {}} onClose={onClose} />, 'No files found'],
  ['shortcuts list', onClose => <ShortcutsOverlay onClose={onClose} />, 'Keyboard Shortcuts'],
  ['terminal inspector', onClose => <TerminalInspector sessionId="alpha-1" onClose={onClose} onAction={() => {}} />, 'No session data found for alpha-1'],
])('%s stays open when a text selection drag ends outside, and closes on a click outside', async (_name, element, text) => {
  const onClose = vi.fn();
  const { container } = render(element(onClose));
  const inside = await screen.findByText(text);
  const overlay = container.firstChild;

  fireEvent.mouseDown(inside);
  fireEvent.mouseUp(overlay);
  fireEvent.click(overlay);
  expect(onClose).not.toHaveBeenCalled();

  fireEvent.click(inside);
  expect(onClose).not.toHaveBeenCalled();

  fireEvent.mouseDown(overlay);
  fireEvent.mouseUp(overlay);
  fireEvent.click(overlay);
  expect(onClose).toHaveBeenCalledTimes(1);
});
