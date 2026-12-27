// @vitest-environment node
import { describe, expect, it } from 'vitest';
import {
  DEFAULT_TERMINAL_COMPLETION_NOTIFICATION_MS,
  TERMINAL_ACTIVITY_WINDOW_MS,
  TERMINAL_COMPLETION_NOTIFICATION_MS,
  findProjectForSession,
  getAggregateTerminalStatus,
  getDisplayAggregateTerminalStatus,
  getVisualAggregateTerminalStatus,
  getVisualTerminalStatus,
  getTerminalCompletionNotification,
  resolveTerminalCompletionNotificationMs,
  getTabTerminalStatus,
  getTerminalStatus,
  getTerminalPaneLabel,
} from '../terminalActivity';

describe('terminalActivity', () => {
  it.each([
    [{ needsInput: true, backgroundAgents: 2 }, 'Needs input'],
    [{ backgroundAgents: 2 }, 'Running · 2 agents'],
    [{ backgroundAgents: 1 }, 'Running · 1 agent'],
    [{ backgroundShells: 3 }, 'Running · 3 shells'],
    [{ backgroundShells: 1 }, 'Running · 1 shell'],
    [{}, 'Running'],
  ])('labels pane detail %j', (session, label) => {
    expect(getTerminalPaneLabel({ executionStatus: 'running', ...session }, 'Running')).toBe(label);
  });
  const now = new Date('2026-04-11T10:00:00.000Z').getTime();

  it('marks recent live output as busy', () => {
    const session = {
      alive: true,
      lastOutputAt: new Date(now - 5000).toISOString(),
    };

    expect(getTerminalStatus(session, now)).toBe('busy');
  });

  it('keeps a foreground-running terminal busy even when output is stale', () => {
    const session = {
      alive: true,
      executionStatus: 'running',
      lastOutputAt: new Date(now - TERMINAL_ACTIVITY_WINDOW_MS - 10_000).toISOString(),
    };

    expect(getTerminalStatus(session, now)).toBe('busy');
  });

  it('keeps a prompt-idle terminal idle even when output was recent', () => {
    const session = {
      alive: true,
      executionStatus: 'idle',
      lastOutputAt: new Date(now - 1000).toISOString(),
    };

    expect(getTerminalStatus(session, now)).toBe('idle');
  });

  it('does not pretend unknown execution state is idle', () => {
    const session = {
      alive: true,
      executionStatus: 'unknown',
      lastOutputAt: new Date(now - 1000).toISOString(),
    };

    expect(getTerminalStatus(session, now)).toBe('unknown');
  });

  it('marks stale live output as idle', () => {
    const session = {
      alive: true,
      lastSubstantialOutputAt: new Date(now - TERMINAL_ACTIVITY_WINDOW_MS - 1).toISOString(),
      lastOutputAt: new Date(now - 1000).toISOString(),
    };

    expect(getTerminalStatus(session, now)).toBe('idle');
  });

  it('marks non-live sessions as dead', () => {
    expect(getTerminalStatus({ alive: false }, now)).toBe('dead');
  });

  it('marks sessions on unreachable hosts as unknown instead of dead', () => {
    expect(getTerminalStatus({
      alive: false,
      host: 'devbox',
      reachability: 'unreachable',
      executionStatus: 'dead',
    }, now)).toBe('unknown');
  });

  it('aggregates busy over idle and dead', () => {
    const sessions = [
      { alive: true, lastOutputAt: new Date(now - 2000).toISOString() },
      { alive: true, lastOutputAt: new Date(now - TERMINAL_ACTIVITY_WINDOW_MS - 1).toISOString() },
      { alive: false },
    ];

    expect(getAggregateTerminalStatus(sessions, now)).toBe('busy');
  });

  it('aggregates all-dead tabs as dead', () => {
    expect(getAggregateTerminalStatus([{ alive: false }, { alive: false }], now)).toBe('dead');
  });

  it('aggregates host-unreachable sessions as unknown instead of all-dead', () => {
    expect(getAggregateTerminalStatus([
      { alive: false, reachability: 'unreachable' },
      { alive: false },
    ], now)).toBe('unknown');
  });

  it('aggregates unknown execution state distinctly from idle', () => {
    expect(getAggregateTerminalStatus([
      { alive: true, executionStatus: 'idle' },
      { alive: true, executionStatus: 'unknown' },
    ], now)).toBe('unknown');
  });

  it('derives tab status from its pane session ids', () => {
    const tab = {
      panes: [
        { sessionId: 'Gamma-1' },
        { sessionId: 'Gamma-2' },
      ],
    };
    const sessionLookup = new Map([
      ['Gamma-1', { alive: true, lastOutputAt: new Date(now - 1000).toISOString() }],
      ['Gamma-2', { alive: false }],
    ]);

    expect(getTabTerminalStatus(tab, sessionLookup, now)).toBe('busy');
  });

  it('neutralizes muted running terminals for visual status only', () => {
    const runningSession = {
      sessionId: 'Gamma-1',
      alive: true,
      executionStatus: 'running',
      lastOutputAt: new Date(now - 1000).toISOString(),
    };
    const idleSession = {
      sessionId: 'Gamma-2',
      alive: true,
      executionStatus: 'idle',
    };

    expect(getVisualTerminalStatus(runningSession, new Set(), new Set(['Gamma-1']), now)).toBe('idle');
    expect(getDisplayAggregateTerminalStatus([runningSession, idleSession], new Set(), now)).toBe('busy');
    expect(getVisualAggregateTerminalStatus(
      [runningSession, idleSession],
      new Set(),
      new Set(['Gamma-1']),
      now
    )).toBe('idle');
  });

  it('neutralizes muted finished terminals for visual status only', () => {
    const finishedSession = {
      sessionId: 'Gamma-1',
      alive: true,
      executionStatus: 'idle',
      lastOutputAt: new Date(now - TERMINAL_ACTIVITY_WINDOW_MS - 1).toISOString(),
    };

    expect(getVisualTerminalStatus(
      finishedSession,
      new Set(['Gamma-1']),
      new Set(['Gamma-1']),
      now
    )).toBe('idle');
    expect(getVisualAggregateTerminalStatus(
      [finishedSession],
      new Set(['Gamma-1']),
      new Set(['Gamma-1']),
      now
    )).toBe('idle');
  });

  it('returns completion notification payload for long-running busy terminals that go idle', () => {
    const session = {
      sessionId: 'Gamma-1',
      cwd: '/tmp/gamma',
      alive: true,
      executionStatus: 'idle',
      lastOutputAt: new Date(now - TERMINAL_ACTIVITY_WINDOW_MS - 1000).toISOString(),
      lastOutputLine: 'Tests passed',
    };

    expect(getTerminalCompletionNotification(session, {
      activeProjects: [{ name: 'Gamma', path: '/tmp/gamma' }],
      mutedProjects: [],
      prevStatus: 'busy',
      busyStartedAt: now - TERMINAL_COMPLETION_NOTIFICATION_MS - 1,
      now,
    })).toEqual({
      title: 'CodeDeck — Gamma-1 finished',
      body: 'Tests passed',
      projectName: 'Gamma',
    });
  });

  it('skips completion notification while a stale-output terminal is still running', () => {
    const session = {
      sessionId: 'Gamma-1',
      cwd: '/tmp/gamma',
      alive: true,
      executionStatus: 'running',
      lastOutputAt: new Date(now - TERMINAL_ACTIVITY_WINDOW_MS - 1000).toISOString(),
      lastOutputLine: 'Running tests',
    };

    expect(getTerminalCompletionNotification(session, {
      activeProjects: [{ name: 'Gamma', path: '/tmp/gamma' }],
      mutedProjects: [],
      prevStatus: 'busy',
      busyStartedAt: now - TERMINAL_COMPLETION_NOTIFICATION_MS - 1,
      now,
    })).toBe(null);
  });

  it('returns completion notification payload when a running terminal dies', () => {
    const session = {
      sessionId: 'Gamma-1',
      cwd: '/tmp/gamma',
      alive: false,
      executionStatus: 'dead',
      lastOutputLine: 'Process exited',
    };

    expect(getTerminalCompletionNotification(session, {
      activeProjects: [{ name: 'Gamma', path: '/tmp/gamma' }],
      mutedProjects: [],
      prevStatus: 'busy',
      busyStartedAt: now - TERMINAL_COMPLETION_NOTIFICATION_MS - 1,
      now,
    })).toEqual({
      title: 'CodeDeck — Gamma-1 finished',
      body: 'Process exited',
      projectName: 'Gamma',
    });
  });

  it('skips completion notification for muted projects', () => {
    const session = {
      sessionId: 'Gamma-1',
      cwd: '/tmp/gamma',
      alive: true,
      executionStatus: 'idle',
      lastOutputAt: new Date(now - TERMINAL_ACTIVITY_WINDOW_MS - 1000).toISOString(),
    };

    expect(getTerminalCompletionNotification(session, {
      activeProjects: [{ name: 'Gamma', path: '/tmp/gamma' }],
      mutedProjects: ['Gamma'],
      prevStatus: 'busy',
      busyStartedAt: now - TERMINAL_COMPLETION_NOTIFICATION_MS - 1,
      now,
    })).toBe(null);
  });

  it('skips completion notification for waiting projects that are outside the active set', () => {
    const session = {
      sessionId: 'Gamma-1',
      cwd: '/tmp/gamma',
      alive: true,
      executionStatus: 'idle',
      lastOutputAt: new Date(now - TERMINAL_ACTIVITY_WINDOW_MS - 1000).toISOString(),
    };

    expect(getTerminalCompletionNotification(session, {
      activeProjects: [],
      mutedProjects: [],
      prevStatus: 'busy',
      busyStartedAt: now - TERMINAL_COMPLETION_NOTIFICATION_MS - 1,
      now,
    })).toBe(null);
  });

  it('skips completion notification for short tasks', () => {
    const session = {
      sessionId: 'Gamma-1',
      cwd: '/tmp/gamma',
      alive: false,
      executionStatus: 'dead',
      lastOutputAt: new Date(now - 1000).toISOString(),
    };

    expect(getTerminalCompletionNotification(session, {
      activeProjects: [{ name: 'Gamma', path: '/tmp/gamma' }],
      mutedProjects: [],
      prevStatus: 'busy',
      busyStartedAt: now - TERMINAL_COMPLETION_NOTIFICATION_MS + 1,
      now,
    })).toBe(null);
  });

  it('supports a configured finish cooldown override', () => {
    const session = {
      sessionId: 'Gamma-1',
      cwd: '/tmp/gamma',
      alive: true,
      executionStatus: 'idle',
      lastOutputAt: new Date(now - TERMINAL_ACTIVITY_WINDOW_MS - 1000).toISOString(),
    };

    expect(getTerminalCompletionNotification(session, {
      activeProjects: [{ name: 'Gamma', path: '/tmp/gamma' }],
      mutedProjects: [],
      prevStatus: 'busy',
      busyStartedAt: now - 10_000,
      cooldownMs: 5_000,
      now,
    })).toEqual(expect.objectContaining({
      title: 'CodeDeck — Gamma-1 finished',
    }));
  });

  it('does not match a sibling project whose name shares a hyphenated prefix', () => {
    const session = {
      sessionId: 'alpha-suite-config-1',
      cwd: '/tmp/alpha-suite/alpha-suite-config',
      alive: true,
    };

    expect(findProjectForSession(session, [
      { name: 'alpha-suite', path: '/tmp/alpha-suite' },
      { name: 'alpha-suite-config', path: '/tmp/alpha-suite/alpha-suite-config' },
    ])).toEqual({
      name: 'alpha-suite-config',
      path: '/tmp/alpha-suite/alpha-suite-config',
    });
  });

  it('normalizes invalid cooldown settings back to the default', () => {
    expect(resolveTerminalCompletionNotificationMs(undefined)).toBe(DEFAULT_TERMINAL_COMPLETION_NOTIFICATION_MS);
    expect(resolveTerminalCompletionNotificationMs('')).toBe(DEFAULT_TERMINAL_COMPLETION_NOTIFICATION_MS);
    expect(resolveTerminalCompletionNotificationMs('abc')).toBe(DEFAULT_TERMINAL_COMPLETION_NOTIFICATION_MS);
    expect(resolveTerminalCompletionNotificationMs(0)).toBe(DEFAULT_TERMINAL_COMPLETION_NOTIFICATION_MS);
  });
});
