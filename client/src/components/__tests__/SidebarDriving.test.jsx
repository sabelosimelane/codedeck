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
const driver = (sessionId, promptsSent, promptCap = 15) => [sessionId, { id: `driver-${sessionId}`, sessionId, promptsSent, promptCap, activity: 'waiting_for_agent' }];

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

it('turns amber and says so where a driver needs its owner, on the terminal and on its project', () => {
  const [id, on] = driver('Alpha-1', 3);
  const view = mount(new Map([[id, { ...on, activity: 'blocked', message: 'Approve the deploy?' }], driver('Alpha-2', 1), driver('Beta-1', 2)]));
  const mark = view.getByTestId('sidebar-session-driver-Alpha-1');
  expect([mark.textContent, mark.title, mark.getAttribute('aria-label'), mark.style.color]).toEqual(['!', 'Driver needs you: 3 of 15 prompts', 'Driver needs you: 3 of 15 prompts', 'var(--warning)']);
  const other = view.getByTestId('sidebar-session-driver-Alpha-2');
  expect([other.textContent, other.style.color]).toEqual(['1/15', 'var(--accent)']);
  const badge = view.getByTestId('project-driving-Alpha');
  expect([badge.textContent, badge.title, badge.getAttribute('aria-label'), badge.style.color]).toEqual(['2', 'Driver needs you in 1 of 2 terminals', 'Driver needs you in 1 of 2 terminals', 'var(--warning)']);
  expect(view.getByTestId('project-driving-Beta').style.color).toBe('var(--accent)');
});

it.each([
  ['delivery', 'Input could not be confirmed. Inspect the terminal before continuing.', 'Delivery issue', 'var(--danger)'],
  ['paused', 'The terminal changed during three consecutive decisions.', 'Paused', 'var(--text-muted)'],
])('labels a %s interruption separately on the terminal and project', (attention, message, label, color) => {
  const [id, on] = driver('Alpha-1', 3);
  const view = mount(new Map([[id, { ...on, activity: 'blocked', message }]]));
  const mark = view.getByTestId('sidebar-session-driver-Alpha-1');
  expect(mark.title).toBe(`Driver ${label.toLowerCase()}: 3 of 15 prompts`);
  expect(mark.textContent).not.toBe('!');
  const badge = view.getByTestId('project-driving-Alpha');
  expect(badge.title).toBe(`${label} in 1 terminal`);
  for (const item of [mark, badge]) {
    expect(item.getAttribute('aria-label')).toBe(item.title);
    expect(item.style.color).toBe(color);
    expect(item.dataset.attention).toBe(attention);
  }
});

it('counts only owner decisions as needing you in projects with a delivery issue', () => {
  const [one, first] = driver('Alpha-1', 3);
  const [two, second] = driver('Alpha-2', 1);
  const view = mount(new Map([
    [one, { ...first, activity: 'blocked', message: 'Input could not be confirmed. Inspect the terminal before continuing.' }],
    [two, { ...second, activity: 'blocked', message: 'Approve the deploy?' }],
  ]));
  const badge = view.getByTestId('project-driving-Alpha');
  expect(badge.textContent).toBe('2');
  expect(badge.dataset.attention).toBe('decision');
  expect(badge.title).toBe('Driver needs you in 1 of 2 terminals · Delivery issue in 1 of 2 terminals');
  expect(badge.style.color).toBe('var(--warning)');
});

it('shows that also where the terminals are not listed', () => {
  const [id, on] = driver('Alpha-1', 3);
  const driven = new Map([[id, { ...on, activity: 'blocked', message: 'Approve the deploy?' }]]);
  for (const props of [{ isCompact: true }, { activeProjects: [beta], waitingProjects: [alpha], activeProject: beta }, { activeProjects: [beta], shelvedProjects: [alpha], activeProject: beta }]) {
    const view = mount(driven, props);
    if (props.shelvedProjects) fireEvent.click(view.getByText('Shelved (1)'));
    const badge = view.getByTestId('project-driving-Alpha');
    expect([badge.title, badge.style.color]).toEqual(['Driver needs your decision', 'var(--warning)']);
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
