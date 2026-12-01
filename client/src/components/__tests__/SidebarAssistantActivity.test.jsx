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

const alpha = { name: 'Alpha', path: '/tmp/alpha' };
function mount(activity, overrides = {}) {
  return render(<Sidebar activeProjects={[alpha]} waitingProjects={[]} shelvedProjects={[]} activeProject={alpha} isCompact={false} onSelect={vi.fn()} onAdd={vi.fn()} onRemove={vi.fn()} onRename={vi.fn()} onMarkWaiting={vi.fn()} onActivateWaiting={vi.fn()} onShelve={vi.fn()} onUnshelve={vi.fn()} onToggleCompact={vi.fn()} onToggleFiles={vi.fn()} showFileTree={false} sessionStatus={[]} onBrowseFiles={vi.fn()} onShowShortcuts={vi.fn()} assistantActivity={activity} {...overrides} />);
}
beforeEach(() => { localStorage.clear(); vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, json: async () => ({}) }))); });
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

it('shows an answering assistant, with and without background work', () => {
  const view = mount(new Map([['Alpha', { state: 'answering', background: [] }]]));
  let badge = view.getByTestId('project-assistant-activity-Alpha');
  expect(badge.dataset.state).toBe('answering');
  expect(badge.title).toBe('Assistant answering');
  expect(badge.querySelector('.terminal-dot-busy')).not.toBeNull();
  view.rerender(<Sidebar activeProjects={[alpha]} waitingProjects={[]} shelvedProjects={[]} activeProject={alpha} isCompact={true} sessionStatus={[]} assistantActivity={new Map([['Alpha', { state: 'answering', background: [{ kind: 'subagent', description: 'Reply pong' }] }]])} />);
  badge = view.getByTestId('project-assistant-activity-Alpha');
  expect(badge.textContent).toContain('+1');
  expect(badge.title).toBe('Assistant answering · 1 subagent: Reply pong');
});
it('shows background work in waiting and shelved rows, including compact', () => {
  const activity = new Map([['Alpha', { state: 'background', background: [{ kind: 'shell', description: 'Deploy app' }, { kind: 'monitor', description: 'Watch logs' }] }]]);
  for (const props of [{ activeProjects: [], waitingProjects: [alpha] }, { activeProjects: [], shelvedProjects: [alpha] }, { isCompact: true }]) {
    const view = mount(activity, props);
    if (props.shelvedProjects) fireEvent.click(view.getByText('Shelved (1)'));
    const badge = view.getByTestId('project-assistant-activity-Alpha');
    expect(badge.dataset.state).toBe('background');
    expect(badge.textContent).toContain('2');
    expect(badge.title).toBe('Assistant idle · 2 background tasks: shell: Deploy app; monitor: Watch logs');
    expect(badge.querySelector('.terminal-dot-busy')).toBeNull();
    view.unmount();
  }
});
it('hides idle and absent activity and rejects malformed entries', () => {
  expect(mount(new Map()).queryByTestId('project-assistant-activity-Alpha')).toBeNull();
  cleanup();
  expect(mount(new Map([['Alpha', { state: 'idle', background: [] }]])).queryByTestId('project-assistant-activity-Alpha')).toBeNull();
  cleanup();
  expect(() => mount(new Map([['Alpha', { state: 'background', background: null }]]))).toThrow('assistant activity for Alpha must be');
});
