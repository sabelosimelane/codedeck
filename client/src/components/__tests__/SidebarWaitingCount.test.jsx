import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { cleanup, fireEvent, render } from '@testing-library/react';
import React from 'react';

const mocks = vi.hoisted(() => ({ showToast: vi.fn() }));

vi.mock('lucide-react', () => {
  const Icon = () => null;
  return {
    Gauge: Icon,
    FolderOpen: Icon,
    Plus: Icon,
    Trash2: Icon,
    FolderTree: Icon,
    GitBranch: Icon,
    History: Icon,
    Pencil: Icon,
    Settings: Icon,
    FolderSearch: Icon,
    Archive: Icon,
    ArchiveRestore: Icon,
    ChevronRight: Icon,
    ChevronDown: Icon,
    Search: Icon,
    X: Icon,
    Bell: Icon,
    BellOff: Icon,
    PanelLeftClose: Icon,
    PanelLeftOpen: Icon,
    Keyboard: Icon,
    Hourglass: Icon,
    Play: Icon,
    Copy: Icon,
    MoreVertical: Icon,
    Sun: Icon,
    Moon: Icon,
    Monitor: Icon,
    Server: Icon,
    Bot: Icon,
  };
});
vi.mock('../DirectoryBrowser', () => ({ default: () => null }));
vi.mock('../SettingsPanel', () => ({ default: () => null }));
vi.mock('../BrandMark', () => ({ default: () => null }));
vi.mock('../../theme', () => ({ getThemeMode: () => 'dark', cycleThemeMode: vi.fn(), THEME_CHANGE_EVENT: 'codedeck-theme-change', THEME_MODES: ['dark', 'light', 'system'] }));
vi.mock('../ToastContext', () => ({ useToast: () => ({ showToast: mocks.showToast }) }));
vi.mock('../../utils/browserNotifications', () => ({
  createNotificationAudioContext: () => null,
  playCompletionDing: vi.fn(),
  requestNotificationPermissionFromGesture: vi.fn(async () => false),
  showBrowserNotification: vi.fn(async () => 'none'),
  shouldQueueNotificationPermissionRequest: vi.fn(() => false),
  warmNotificationAudioContext: vi.fn(async () => {}),
}));

import Sidebar from '../Sidebar';

const alpha = { name: 'Alpha', path: '/tmp/alpha' };
const beta = { name: 'Beta', path: '/tmp/beta' };

function renderSidebar(overrides = {}) {
  return render(
    <Sidebar
      activeProjects={[alpha, beta]}
      waitingProjects={[]}
      shelvedProjects={[]}
      activeProject={alpha}
      isCompact={false}
      onSelect={vi.fn()}
      onAdd={vi.fn()}
      onRemove={vi.fn()}
      onRename={vi.fn()}
      onMarkWaiting={vi.fn()}
      onActivateWaiting={vi.fn()}
      onShelve={vi.fn()}
      onUnshelve={vi.fn()}
      onToggleCompact={vi.fn()}
      onToggleFiles={vi.fn()}
      showFileTree={false}
      sessionStatus={[]}
      onBrowseFiles={vi.fn()}
      onShowShortcuts={vi.fn()}
      {...overrides}
    />
  );
}

describe('Sidebar waiting tab count', () => {
  let originalFetch;

  beforeEach(() => {
    originalFetch = global.fetch;
    global.fetch = vi.fn(async () => ({ ok: true, json: async () => ({}) }));
    mocks.showToast.mockReset();
    localStorage.clear();
  });

  afterEach(() => {
    cleanup();
    global.fetch = originalFetch;
    vi.restoreAllMocks();
  });

  it('shows no badge when a project has no waiting tabs', () => {
    const view = renderSidebar({ waitingSessionIds: new Set() });
    expect(view.queryByTestId('project-waiting-count-Alpha')).toBeNull();
  });

  it('shows selectable worktree headers and keeps main-only rows unchanged', () => {
    const onSelectWorktree = vi.fn();
    const groups = new Map([['Alpha', [
      { key: 'main', path: '/tmp/alpha', label: 'Main checkout', branch: null, isMain: true, sessionIds: ['Alpha-1'], runSessionIds: [], run: null },
      { key: '/tmp/alpha-feature', path: '/tmp/alpha-feature', label: 'alpha-feature', branch: 'feature', isMain: false, sessionIds: ['Alpha-2'], runSessionIds: [], run: { id: '57f488b5-1234', workflowName: 'Build', status: 'needs_input', progress: { phase: { number: 2, position: 2 }, phaseCount: 4 }, steps: [] } },
    ]]]);
    const view = renderSidebar({
      worktreeGroupsByProject: groups, selectedWorktreeByProject: { Alpha: 'main' }, onSelectWorktree,
      sessionStatus: [{ sessionId: 'Alpha-1', alive: true }, { sessionId: 'Alpha-2', alive: true }],
    });
    expect(view.getByText('Main')).toBeTruthy();
    expect(view.getByText('Build · 57f488b5')).toBeTruthy();
    expect(view.getByText('Phase 2 of 4')).toBeTruthy();
    expect(view.getByText('needs your input')).toBeTruthy();
    fireEvent.click(view.getByText('Build · 57f488b5'));
    expect(onSelectWorktree).toHaveBeenCalledWith('Alpha', '/tmp/alpha-feature');
  });

  it('counts only the waiting tabs belonging to each project', () => {
    const view = renderSidebar({ waitingSessionIds: new Set(['Alpha-1', 'Alpha-3', 'Beta-2']) });

    const alphaBadge = view.getByTestId('project-waiting-count-Alpha');
    expect(alphaBadge.textContent).toBe('2');
    expect(alphaBadge.getAttribute('title')).toBe('2 tabs waiting on an agent');

    const betaBadge = view.getByTestId('project-waiting-count-Beta');
    expect(betaBadge.textContent).toBe('1');
    expect(betaBadge.getAttribute('title')).toBe('1 tab waiting on an agent');
  });

  it('hides the badge in compact mode, where there is no room for it', () => {
    const view = renderSidebar({ isCompact: true, waitingSessionIds: new Set(['Alpha-1']) });
    expect(view.queryByTestId('project-waiting-count-Alpha')).toBeNull();
  });

  it('does not require the waiting prop to render', () => {
    const view = renderSidebar();
    expect(view.queryByTestId('project-waiting-count-Alpha')).toBeNull();
  });

  describe('quieting parked sessions', () => {
    const busy = sessionId => ({ sessionId, cwd: '/tmp/x', alive: true, executionStatus: 'running', lastOutputAt: new Date().toISOString() });
    const idle = sessionId => ({ sessionId, cwd: '/tmp/x', alive: true, executionStatus: 'idle', lastOutputAt: new Date().toISOString() });
    const sessionDot = (view, sessionId) => view.getByTitle(new RegExp(`^Terminal ${sessionId}:`));

    it('stops a parked session pulsing in the sidebar while others keep theirs', () => {
      const view = renderSidebar({
        sessionStatus: [busy('Alpha-1'), busy('Alpha-2')],
        waitingSessionIds: new Set(['Alpha-1']),
      });
      expect(sessionDot(view, 'Alpha-1').className).not.toMatch(/terminal-dot-(busy|finished)/);
      expect(sessionDot(view, 'Alpha-2').className).toMatch(/terminal-dot-busy/);
    });

    it('keeps the parked session tooltip truthful and says it is waiting, not muted', () => {
      const view = renderSidebar({
        sessionStatus: [busy('Alpha-1')],
        waitingSessionIds: new Set(['Alpha-1']),
      });
      const title = sessionDot(view, 'Alpha-1').getAttribute('title');
      expect(title).toMatch(/busy/);
      expect(title).toMatch(/waiting/);
      expect(title).not.toMatch(/muted/);
    });

    it('does not blink the project dot for a parked session', () => {
      const view = renderSidebar({
        sessionStatus: [idle('Alpha-1'), idle('Beta-1')],
        finishedSessionIds: new Set(['Alpha-1', 'Beta-1']),
        waitingSessionIds: new Set(['Alpha-1']),
      });
      expect(view.getByTestId('project-status-dot-Alpha').className).not.toMatch(/terminal-dot-finished/);
      expect(view.getByTestId('project-status-dot-Beta').className).toMatch(/terminal-dot-finished/);
    });
  });
});
