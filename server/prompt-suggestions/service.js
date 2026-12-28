// Next prompt suggestions as the backend runs them: what a terminal shows, the conversation it runs,
// the claim, the advisor and the schedule, put together in one place.
//
// Only this machine has readers and instructions. A terminal on another host is never answered from
// files here, even where the same path exists.
import Database from 'better-sqlite3';
import nodeFs from 'node:fs';
import path from 'node:path';
import { createHostFs } from '../host-fs.js';
import { LOCAL_HOST } from '../project-config.js';
import { createDriverPanes } from '../terminal-driver/pane.js';
import { createAdvisorService } from './advisor-service.js';
import { createClaimStore } from './claim-store.js';
import { createSuggestionConfiguration } from './configuration.js';
import { createSuggestionContext } from './context.js';
import { createConversationBinder } from './conversation-binder.js';
import { resolveInstructions, resolveInstructionsNow } from './instructions.js';
import { createConversationReaders } from './readers/index.js';
import { createSuggestionScheduler } from './scheduler.js';
import { createSuggestionSessions } from './session-registry.js';
import { createTerminalProcesses } from './terminal-processes.js';

const PROCESS_CLOCK = {
  now: () => performance.now(),
  setTimeout: (call, ms) => setTimeout(call, ms),
  clearTimeout: timer => clearTimeout(timer),
};

function requireField(field, valid, expected) {
  if (!valid) throw new TypeError(`prompt suggestion service: ${field} must be ${expected}`);
}

/**
 * `runtime` is the local tmux runtime, `hostOf(sessionId)` names a terminal's host and
 * `isAutomated(sessionId)` says whether something else than its owner controls it. `transport` is the
 * `suggestions` option of the terminal socket. `activity` and `ended` are told of every terminal by
 * code that has other work to do, so they never throw.
 */
export function createPromptSuggestionService({
  db, settingsStore, agentStore, runtime, hostOf, isAutomated, home, blockedPorts, logger,
  processes = createTerminalProcesses(), environment = process.env, platform = process.platform, clock = PROCESS_CLOCK,
}) {
  requireField('db', typeof db?.prepare === 'function', 'a database');
  requireField('runtime', typeof runtime?.identifyDriverPanes === 'function', 'the local terminal runtime');
  for (const [field, value] of Object.entries({ hostOf, isAutomated })) requireField(field, typeof value === 'function', 'a function');
  requireField('home', typeof home === 'string' && path.isAbsolute(home), 'an absolute path');
  for (const level of ['info', 'warn', 'error']) requireField(`logger.${level}`, typeof logger?.[level] === 'function', 'a function');

  const configuration = createSuggestionConfiguration({ settingsStore, agentStore });
  const panes = createDriverPanes({ runtime, hostOf, monotonic: clock.now });
  const sessions = createSuggestionSessions({ identify: sessionIds => runtime.identifyDriverPanes(sessionIds) });
  const readers = createConversationReaders({ home, fs: nodeFs, Database });
  const localFs = createHostFs();
  const context = createSuggestionContext({
    sessions,
    readersFor: hostId => (hostId === LOCAL_HOST ? readers : null),
    instructionsFor: input => resolveInstructions(input, { hostId: LOCAL_HOST, fs: localFs }),
    instructionsNow: input => resolveInstructionsNow(input, {
      hostId: LOCAL_HOST,
      fs: { lstat: nodeFs.lstatSync, realpath: nodeFs.realpathSync.native, readFile: nodeFs.readFileSync },
    }),
    // The readers' messages name the file and the field, never what stands there.
    report: ({ sessionId, provider, error }) => logger.warn('suggestion.record_unreadable', { sessionId, provider, fault: error.message }),
  });
  const binder = createConversationBinder({ sessions, processes, home, fs: nodeFs, findRoot: processes.findRoot, logger });
  const claims = createClaimStore(db);
  const advisor = createAdvisorService({ agentStore, settingsStore, environment, platform, home, blockedPorts, logger });
  // Focus belongs to the controlling attachment of each terminal. A separate browser
  // focusing its own terminal is not a blur of this one. Claims and the advisor stay shared.
  const schedulers = new Map();
  const ports = {
    configuration, panes, binder, sessions, context, claims, advisor, isAutomated, hostOf, clock, logger,
  };
  let closed = false;

  function schedulerFor(sessionId) {
    if (closed) return;
    if (!schedulers.has(sessionId)) schedulers.set(sessionId, createSuggestionScheduler(ports));
    return schedulers.get(sessionId);
  }

  /** One failing step keeps neither the next one nor the caller from its work. */
  function guarded(step, sessionId, action) {
    try {
      action();
    } catch (error) {
      logger.error('suggestion.hook_failed', { step, sessionId, fault: error.name });
    }
  }

  return {
    transport: {
      focus: (connection, message) => schedulerFor(connection.sessionId)?.focus(connection, message),
      action: (connection, message) => schedulerFor(connection.sessionId)?.action(connection, message),
      released: connection => schedulers.get(connection.sessionId)?.released(connection),
      input: (sessionId, data) => schedulers.get(sessionId)?.input(sessionId, data),
    },
    activity(sessionId, { executionStatus }) {
      if (executionStatus === 'running') {
        guarded('activity', sessionId, () => schedulerFor(sessionId)?.activity(sessionId, { executionStatus }));
      }
    },
    /**
     * The terminal itself is gone, not only a socket to it. Claims exist for local terminals only,
     * and by now the record of the terminal's host may be deleted, so the host is not looked up.
     */
    ended(sessionId) {
      const key = { hostId: LOCAL_HOST, sessionId };
      const scheduler = schedulers.get(sessionId);
      schedulers.delete(sessionId);
      guarded('cancel', sessionId, () => scheduler?.ended(sessionId));
      guarded('release', sessionId, () => sessions.release(key));
      guarded('expire', sessionId, () => claims.expire(key));
    },
    /** Asks nothing more. Resolves when no child process of the advisor is left. */
    async close() {
      closed = true;
      const stops = Array.from(schedulers.values(), scheduler => scheduler.close());
      const results = await Promise.allSettled([...stops, advisor.close()]);
      schedulers.clear();
      const failure = results.find(({ status }) => status === 'rejected');
      if (failure) throw failure.reason;
    },
  };
}
