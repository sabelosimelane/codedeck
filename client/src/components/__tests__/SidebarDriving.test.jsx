import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render } from '@testing-library/react';
import React from 'react';

vi.mock('../DirectoryBrowser', () => ({ default: () => null }));
vi.mock('../SettingsPanel', () => ({ default: () => null }));
vi.mock('../BrandMark', () => ({ default: () => null }));
vi.mock('../../theme', () => ({ getThemeMode: () => 'dark', cycleThemeMode: vi.fn(), THEME_CHANGE_EVENT: 'codedeck-theme-change', THEME_MODES: ['dark', 'light', 'system'] }));
vi.mock('../ToastContext', () => ({ useToast: () => ({ showToast: vi.fn() }) }));
vi.mock('../../utils/browserNotifications', () => ({ createNotificationAudioContext: () => null, playCompletionDing: vi.fn(), requestNotificationPermissionFromGesture: vi.fn(async () => false), showBrowserNotification: vi.fn(async () => 'none'), shouldQueueNotificationPermissionRequest: vi.fn(() => false), warmNotificationAudioContext: vi.fn(async () => {}) }));
import Sidebar from '../Sidebar';

const alpha = { name: 'Alpha', path: '/srv/alpha' };
const beta = { name: 'Beta', path: '/srv/beta' };
const sessions = [
  { sessionId: 'Alpha-1', alive: true, title: 'Find the cause' },
  { sessionId: 'Alpha-2', alive: true, title: 'Write the notes' },
  { sessionId: 'Beta-1', alive: true, title: 'Check the build' },
];
const driver = (sessionId, promptsSent, promptCap = 15) => [sessionId, { id: `driver-${sessionId}`, sessionId, promptsSent, promptCap }];

function mount(driven, overrides = {}) {
  return render(<Sidebar activeProjects={[alpha, beta]} waitingProjects={[]} shelvedProjects={[]} activeProject={alpha} isCompact={false} onSelect={vi.fn()} onAdd={vi.fn()} onRemove={vi.fn()} onRename={vi.fn()} onMarkWaiting={vi.fn()} onActivateWaiting={vi.fn()} onShelve={vi.fn()} onUnshelve={vi.fn()} onToggleCompact={vi.fn()} onToggleFiles={vi.fn()} showFileTree={false} sessionStatus={sessions} onBrowseFiles={vi.fn()} onShowShortcuts={vi.fn()} drivenSessions={driven} {...overrides} />);
}
beforeEach(() => { localStorage.clear(); vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, json: async () => ({}) }))); });
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

it('marks the terminal a driver is on, with its prompt count, and no other', () => {
  const view = mount(new Map([driver('Alpha-1', 3)]));
  const mark = view.getByTestId('sidebar-session-driver-Alpha-1');
  expect(mark.textContent).toBe('3/15');
  expect(mark.title).toBe('Driver on: 3 of 15 prompts');
  expect(mark.getAttribute('aria-label')).toBe('Driver on: 3 of 15 prompts');
  expect(view.queryByTestId('sidebar-session-driver-Alpha-2')).toBeNull();
  expect(view.queryByTestId('sidebar-session-driver-Beta-1')).toBeNull();
});

it('counts the driven terminals on their project row, and shows nothing on a project without one', () => {
  const view = mount(new Map([driver('Alpha-1', 3), driver('Alpha-2', 0)]));
  const badge = view.getByTestId('project-driving-Alpha');
  expect(badge.textContent).toBe('2');
  expect(badge.title).toBe('Driver on in 2 terminals');
  expect(view.queryByTestId('project-driving-Beta')).toBeNull();
});

it('shows the project mark where the terminals are not listed: compact, waiting and shelved rows', () => {
  const driven = new Map([driver('Alpha-1', 1)]);
  for (const props of [{ isCompact: true }, { activeProjects: [beta], waitingProjects: [alpha], activeProject: beta }, { activeProjects: [beta], shelvedProjects: [alpha], activeProject: beta }]) {
    const view = mount(driven, props);
    if (props.shelvedProjects) fireEvent.click(view.getByText('Shelved (1)'));
    const badge = view.getByTestId('project-driving-Alpha');
    expect(badge.textContent).toBe('1');
    expect(badge.title).toBe('Driver on in 1 terminal');
    view.unmount();
  }
});

it('shows nothing when no driver is on, or when the prop is left out', () => {
  for (const props of [{ drivenSessions: new Map() }, { drivenSessions: undefined }]) {
    const view = mount(new Map(), props);
    expect(view.container.querySelector('[data-testid^="sidebar-session-driver-"]')).toBeNull();
    expect(view.container.querySelector('[data-testid^="project-driving-"]')).toBeNull();
    view.unmount();
  }
});
