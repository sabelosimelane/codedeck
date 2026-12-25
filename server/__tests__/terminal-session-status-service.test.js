import { describe, expect, it, vi } from 'vitest';
import { computeSessionHealth, computeStallReason, sanitizePreviewLine } from '../ws-handler.js';
import { listTerminalSessions } from '../terminal-session-status-service.js';
import { createTerminalStatusCache } from '../terminal-session-status-cache.js';

describe('listTerminalSessions', () => {
  it.each([null, '', 12, 'bad\nname'])('rejects invalid terminal names in the Worker inventory (%j)', name => {
    const runtime = { type: 'tmux', listSessionIds: () => [name] };
    expect(() => listTerminalSessions({ runtime, sessions: new Map() })).toThrow(/terminal session name/i);
  });

  it.each([true, false])('shows only current Worker turns with a live unambiguous coordinator (cache %s)', async cached => {
    const parent = 'My_App-3';
    const first = parent + '-worker-m1-abcdef12';
    const second = parent + '-worker-m2-01234567';
    const firstId = 'My App-3-worker-m1-abcdef12';
    let names = [parent, first, second, 'My_App-4-worker-m1-abcdef12', parent + '-worker-m0-abcdef12',
      parent + '-worker-m2-abc123', 'Demo_A-4', 'Demo_A-4-worker-m1-f002ac88', 'Other-3', 'Other-3-worker-m1-aaaa0000'];
    const runtime = { type: 'tmux', listSessionIds: () => names, listSessionIdsAsync: async () => names };
    let clock = 1;
    const statusCache = cached ? createTerminalStatusCache({ runtime, now: () => clock }) : null;
    const sessions = new Map();
    const deletedSessionIds = new Set();
    const options = { sessions, runtime, statusCache, deletedSessionIds,
      projects: [{ name: 'My App' }, { name: 'Demo A' }, { name: 'Demo.A' }],
      computeHealth: () => 'ok', computeStallReason: () => null, sanitizePreviewLine };
    const ids = async () => {
      clock += 3000;
      await statusCache?.refreshSessionList();
      const rows = listTerminalSessions(options);
      await statusCache?.waitForIdle();
      return rows.filter(row => row.alive && row.sessionId.includes('-worker-')).map(row => row.sessionId).sort();
    };
    expect(await ids()).toEqual([firstId, 'My App-3-worker-m2-01234567']);
    sessions.set(firstId, { alive: false, clientDetached: true, runtimeType: 'tmux' });
    expect(await ids()).toEqual([firstId, 'My App-3-worker-m2-01234567']);
    names = [parent, second];
    expect(await ids()).toEqual(['My App-3-worker-m2-01234567']);
    deletedSessionIds.add('My App-3');
    expect(await ids()).toEqual([]);
  });

  it('reports an intentionally detached tmux attachment as resumable, not dead', () => {
    const sessions = new Map([
      ['Mace-118', {
        cwd: '/srv/mace',
        startedAt: '2026-07-13T09:00:00.000Z',
        lastOutputAt: '2026-07-13T09:01:00.000Z',
        lastOutputLine: 'working',
        alive: false,
        clientDetached: true,
        runtimeType: 'tmux',
        wsAttached: false,
      }],
    ]);
    const runtime = {
      type: 'tmux',
      listSessionIds: vi.fn(() => ['Mace-118']),
      getSessionExecutionState: vi.fn(() => ({
        executionStatus: 'running',
        foregroundCommand: 'npm',
        executionReason: 'foreground_command',
        executionConfidence: 'medium',
      })),
    };

    const [result] = listTerminalSessions({
      sessions,
      runtime,
      projects: [{ name: 'Mace', path: '/srv/mace' }],
      deletedSessionIds: new Set(),
      computeHealth: computeSessionHealth,
      computeStallReason,
      sanitizePreviewLine,
    });

    // The durable tmux session outlives the released attachment PTY: it stays
    // alive and its execution state keeps polling by session name, so the
    // cockpit shows real running/idle status for backgrounded projects.
    expect(result).toMatchObject({
      sessionId: 'Mace-118',
      worktreePath: null,
      alive: true,
      wsAttached: false,
      health: 'detached',
      executionStatus: 'running',
      executionReason: 'foreground_command',
      agentCli: null,
      backgroundAgents: 0,
      backgroundShells: 0,
      needsInput: false,
    });
    expect(runtime.getSessionExecutionState).toHaveBeenCalledWith('Mace-118');
  });

  it('adds the recorded spawn worktree without changing the remaining session fields', () => {
    const options = {
      sessions: new Map([['Demo-1', { cwd: '/repo/demo', startedAt: null, lastOutputAt: null, lastOutputLine: '', alive: false }]]),
      runtime: { type: 'tmux', listSessionIds: () => [] }, projects: [{ name: 'Demo', path: '/repo/demo' }],
      computeHealth: () => 'dead', computeStallReason: () => null, sanitizePreviewLine: value => value,
    };
    const [main] = listTerminalSessions(options);
    const [worktree] = listTerminalSessions({ ...options, worktreeStore: { get: () => ({ worktreePath: '/repo/demo-feature' }) } });
    expect(worktree.worktreePath).toBe('/repo/demo-feature');
    expect({ ...worktree, worktreePath: null }).toEqual(main);
  });

  it('includes detached durable tmux sessions for configured projects', () => {
    const sessions = new Map([
      ['Cadence-1', {
        cwd: '/tmp/cadence',
        startedAt: '2026-04-20T10:00:00.000Z',
        lastOutputAt: '2026-04-20T10:01:00.000Z',
        lastOutputLine: 'ready',
        alive: true,
        runtimeType: 'tmux',
        historyGuaranteed: false,
        historyWarningReason: 'snapshot_unavailable',
        historyWarningMessage: 'Recent scrollback could not be restored accurately. Live terminal output is attached, but preserved history is unavailable.',
        wsAttached: true,
        lastAttachAt: '2026-04-20T10:00:05.000Z',
        lastClientAckAt: '2026-04-20T10:01:00.000Z',
        lastSeq: 3,
      }],
    ]);

    const runtime = {
      type: 'tmux',
      getSessionCwd: vi.fn((entry, sessionId) => entry?.cwd || `/cwd/${sessionId}`),
      getSessionExecutionState: vi.fn((sessionId) => (
        sessionId === 'Cadence-1'
          ? { executionStatus: 'running', foregroundCommand: 'npm', executionReason: 'foreground_command', executionConfidence: 'medium' }
          : { executionStatus: 'idle', foregroundCommand: 'zsh', executionReason: 'shell_prompt', executionConfidence: 'high' }
      )),
      listSessionIds: vi.fn(() => ['Cadence-1', 'marketing-4', 'orphan-1']),
    };

    const result = listTerminalSessions({
      sessions,
      runtime,
      projects: [
        { name: 'Cadence', path: '/tmp/cadence' },
        { name: 'marketing', path: '/tmp/marketing' },
      ],
      deletedSessionIds: new Set(),
      computeHealth: computeSessionHealth,
      computeStallReason,
      sanitizePreviewLine,
    });

    expect(result).toEqual(expect.arrayContaining([
      expect.objectContaining({
        sessionId: 'Cadence-1',
        wsAttached: true,
        health: 'healthy',
        terminalRuntime: 'tmux',
        terminalRuntimeContract: 'tmux_required',
        tmuxAvailable: true,
        terminalCreationAllowed: true,
        executionStatus: 'running',
        foregroundCommand: 'npm',
        executionReason: 'foreground_command',
        executionConfidence: 'medium',
        snapshotWindowLines: 10000,
        historyGuaranteed: false,
        historyWarningReason: 'snapshot_unavailable',
        historyWarningMessage: 'Recent scrollback could not be restored accurately. Live terminal output is attached, but preserved history is unavailable.',
      }),
      expect.objectContaining({
        sessionId: 'marketing-4',
        cwd: '/cwd/marketing-4',
        alive: true,
        wsAttached: false,
        runtimeType: 'tmux',
        health: 'detached',
        terminalRuntime: 'tmux',
        tmuxAvailable: true,
        terminalCreationAllowed: true,
        executionStatus: 'idle',
        foregroundCommand: 'zsh',
        executionReason: 'shell_prompt',
        executionConfidence: 'high',
        snapshotWindowLines: 10000,
        historyGuaranteed: true,
        historyWarningReason: null,
        historyWarningMessage: null,
      }),
    ]));
    expect(result.find(session => session.sessionId === 'orphan-1')).toBeUndefined();
  });

  it('does not surface deleted durable session ids', () => {
    const runtime = {
      type: 'tmux',
      getSessionCwd: vi.fn(() => '/tmp/gamma'),
      listSessionIds: vi.fn(() => ['Gamma-9']),
    };

    const result = listTerminalSessions({
      sessions: new Map(),
      runtime,
      projects: [{ name: 'Gamma', path: '/tmp/gamma' }],
      deletedSessionIds: new Set(['Gamma-9']),
      computeHealth: computeSessionHealth,
      computeStallReason,
      sanitizePreviewLine,
    });

    expect(result).toEqual([]);
  });

  describe('a project whose name tmux cannot hold', () => {
    // tmux takes only letters, digits, `_` and `-`, so "Harbor Local-9" is listed as "Harbor_Local-9".
    const list = ({ names, sessions = new Map(), deleted = [], projects = [{ name: 'Harbor Local', path: '/srv/harbor' }] }) => {
      const runtime = {
        type: 'tmux',
        listSessionIds: () => names,
        getSessionCwd: vi.fn(() => '/srv/harbor'),
        getSessionExecutionState: vi.fn(() => ({
          executionStatus: 'idle', foregroundCommand: 'zsh', executionReason: 'shell_prompt', executionConfidence: 'high',
        })),
      };
      const rows = listTerminalSessions({
        sessions, runtime, projects, deletedSessionIds: new Set(deleted),
        computeHealth: computeSessionHealth, computeStallReason, sanitizePreviewLine,
      });
      return { rows, runtime };
    };

    it('lists its unattached terminal under the project\'s own session id', () => {
      const { rows, runtime } = list({ names: ['Harbor_Local-9'] });

      expect(rows).toEqual([expect.objectContaining({ sessionId: 'Harbor Local-9', alive: true, wsAttached: false, executionStatus: 'idle' })]);
      expect(runtime.getSessionExecutionState).toHaveBeenCalledWith('Harbor Local-9');
    });

    it('lists a terminal that is also open in the browser once', () => {
      const sessions = new Map([['Harbor Local-9', {
        cwd: '/srv/harbor', startedAt: null, lastOutputAt: null, lastOutputLine: '', alive: true, runtimeType: 'tmux', wsAttached: true,
      }]]);

      const { rows } = list({ names: ['Harbor_Local-9'], sessions });

      expect(rows.map(row => [row.sessionId, row.wsAttached])).toEqual([['Harbor Local-9', true]]);
    });

    it('does not bring back a terminal that was deleted', () => {
      expect(list({ names: ['Harbor_Local-9'], deleted: ['Harbor Local-9'] }).rows).toEqual([]);
    });

    it('leaves out a name two projects could own', () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      try {
        const projects = [{ name: 'Harbor Local', path: '/srv/harbor' }, { name: 'Harbor.Local', path: '/srv/other' }];
        expect(list({ names: ['Harbor_Local-9'], projects }).rows).toEqual([]);
      } finally { warn.mockRestore(); }
    });
  });

  it('uses cached status values without synchronous tmux lookups on the request path', () => {
    const sessions = new Map([
      ['Beta-39', {
        cwd: '/fallback/beta',
        startedAt: '2026-04-30T08:00:00.000Z',
        lastOutputAt: '2026-04-30T08:01:00.000Z',
        lastOutputLine: 'running',
        alive: true,
        runtimeType: 'tmux',
        wsAttached: true,
        lastAttachAt: '2026-04-30T08:00:05.000Z',
        lastClientAckAt: '2026-04-30T08:01:00.000Z',
        lastSeq: 12,
      }],
    ]);

    const runtime = {
      type: 'tmux',
      getSessionCwd: vi.fn(() => {
        throw new Error('sync cwd lookup should not run');
      }),
      getSessionExecutionState: vi.fn(() => {
        throw new Error('sync execution lookup should not run');
      }),
      listSessionIds: vi.fn(() => {
        throw new Error('sync session list should not run');
      }),
    };
    const statusCache = {
      getSessionCwd: vi.fn((_entry, sessionId) => (
        sessionId === 'Beta-39' ? '/cached/beta' : null
      )),
      getSessionExecutionState: vi.fn((_entry, sessionId) => (
        sessionId === 'Beta-39'
          ? {
              executionStatus: 'running',
              foregroundCommand: 'node',
              executionReason: 'agent_working',
              executionConfidence: 'high',
            }
          : {
              executionStatus: 'unknown',
              foregroundCommand: null,
              executionReason: 'status_refresh_pending',
              executionConfidence: 'low',
            }
      )),
      getDetachedSessionIds: vi.fn(() => ['Gamma-1']),
    };

    const result = listTerminalSessions({
      sessions,
      runtime,
      projects: [
        { name: 'Beta', path: '/repo/beta' },
        { name: 'Gamma', path: '/repo/gamma' },
      ],
      deletedSessionIds: new Set(),
      computeHealth: computeSessionHealth,
      computeStallReason,
      sanitizePreviewLine,
      statusCache,
    });

    expect(runtime.getSessionCwd).not.toHaveBeenCalled();
    expect(runtime.getSessionExecutionState).not.toHaveBeenCalled();
    expect(runtime.listSessionIds).not.toHaveBeenCalled();
    expect(statusCache.getSessionCwd).toHaveBeenCalledWith(
      sessions.get('Beta-39'),
      'Beta-39'
    );
    expect(statusCache.getSessionExecutionState).toHaveBeenCalledWith(
      sessions.get('Beta-39'),
      'Beta-39'
    );
    expect(statusCache.getDetachedSessionIds).toHaveBeenCalledWith({
      projects: [
        { name: 'Beta', path: '/repo/beta' },
        { name: 'Gamma', path: '/repo/gamma' },
      ],
      deletedSessionIds: new Set(),
      seenSessionIds: new Set(['Beta-39']),
    });
    expect(result).toEqual(expect.arrayContaining([
      expect.objectContaining({
        sessionId: 'Beta-39',
        cwd: '/cached/beta',
        executionStatus: 'running',
        executionReason: 'agent_working',
      }),
      expect.objectContaining({
        sessionId: 'Gamma-1',
        cwd: null,
        executionStatus: 'unknown',
        executionReason: 'status_refresh_pending',
      }),
    ]));
  });

  it('includes per-session host reachability fields for sidebar truthful host states', () => {
    const sessions = new Map([
      ['Remote-1', {
        host: 'devbox',
        alive: true,
        wsAttached: true,
        cwd: '/srv/app',
        runtimeType: 'tmux',
        startedAt: '2026-07-08T10:00:00.000Z',
        lastOutputAt: '2026-07-08T10:00:01.000Z',
        lastSeq: 0,
      }],
    ]);
    const runtime = {
      type: 'tmux',
      getSessionCwd: vi.fn(),
      getSessionExecutionState: vi.fn(),
      listSessionIds: vi.fn(() => []),
    };

    const result = listTerminalSessions({
      sessions,
      runtime,
      projects: [{ name: 'Remote', path: '/srv/app', host: 'devbox' }],
      computeHealth: computeSessionHealth,
      computeStallReason,
      sanitizePreviewLine,
      getReachability: () => ({ reachability: 'unreachable', lastError: 'connect timeout', unreachableSince: 1720287000000 }),
    });

    expect(result[0]).toMatchObject({
      host: 'devbox',
      reachability: 'unreachable',
      lastError: 'connect timeout',
      unreachableSince: 1720287000000,
    });
  });

});
