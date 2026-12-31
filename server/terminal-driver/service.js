// The terminal driver as the backend runs it: its stores, rules, model, engine and routes, put
// together in one place. server/index.js gives it the parts of the backend it works on.
import { createPrivateAccess } from '../mobile-access.js';
import { createDriverHttp, createTerminalDriversRouter } from '../routes/terminal-drivers.js';
import { createDriverChat } from './chat.js';
import { createChatStore } from './chat-store.js';
import { createClosingFence } from './closing.js';
import { createDriverStore } from './driver-store.js';
import { createDriverEngine } from './engine.js';
import { hasInputReader } from './input-readers.js';
import { createDriverMetrics } from './metrics.js';
import { createDriverModel } from './model.js';
import { createDriverPanes } from './pane.js';
import { createDriverProjection } from './projection.js';
import { createDriverSettingsStore } from './settings-store.js';
import { createStartRules } from './start-rules.js';
import { createTerminalTargets } from './targets.js';

const PROCESS_CLOCK = {
  now: () => performance.now(),
  setTimeout: (call, ms) => setTimeout(call, ms),
  clearTimeout: timer => clearTimeout(timer),
};

/**
 * The entrance of the backend: a driver request gets its trace before anybody decides who may come
 * in, so that a refusal has one too. Mount it before anything else; `access` is for createPrivateAccess.
 */
export function mountPrivateAccess(app, { access, logger }) {
  const http = createDriverHttp({ logger });
  const privateAccess = createPrivateAccess({ ...access, denialFor: http.denialFor });
  app.use(http.trace);
  app.use(privateAccess.middleware);
  return { http, privateAccess };
}

/**
 * `runtime` is the local tmux runtime, `client.decide` asks a saved agent, `hostOf(sessionId)` names
 * a terminal's host, and `onReleased(sessionId)` is told when a terminal is not driven any more, or not
 * before its owner has acted.
 * Nothing is driven before `start()`.
 */
export function createTerminalDriverService({ db, http, logger, runtime, client, agentStore, runStore, hostOf, onReleased, ownedByTaskDriver = () => false, clock = PROCESS_CLOCK }) {
  const store = createDriverStore(db);
  const settingsStore = createDriverSettingsStore(db, { agentStore });
  const fence = createClosingFence();
  const { isClosing } = fence;
  const panes = createDriverPanes({ runtime, hostOf, monotonic: clock.now });
  const metrics = createDriverMetrics();
  const model = createDriverModel({ client, agentStore, metrics, logger });
  const engine = createDriverEngine({ store, panes, model, agentStore, runStore, isClosing, onReleased, clock, logger });
  const chats = createChatStore(db);
  const chat = createDriverChat({ store, chats, panes, client, agentStore, metrics, logger });

  return {
    router: createTerminalDriversRouter({
      store, settingsStore, http, logger, engine, chat, chats,
      rules: createStartRules({ agentStore, settingsStore, runStore, isClosing, hasInputReader, ownedByTaskDriver }),
      targets: createTerminalTargets(panes),
    }),
    /** What a terminal is published as, for the desktop list and the phone (projection.js). */
    projectStatus: createDriverProjection({ driving: engine.driving }).reading,
    /** Told of all keys that arrive for a terminal through CodeDeck: `(sessionId, data)`. */
    ownerInput: engine.ownerInput,
    /**
     * Whether a terminal is being closed or has a driver that is on, also one that waits for its owner.
     * While unreadable records keep driving off, nothing is driven.
     */
    holds: sessionId => isClosing(sessionId) || (engine.isRunning() && store.active().some(driver => driver.sessionId === sessionId)),
    /** For the terminal deleter (closing.js). */
    deletion: fence.hooks(engine),
    /** This process's counters. They are not served anywhere. */
    metrics: metrics.snapshot,

    /**
     * Settles what the last process left and takes up the drivers that wait. Records that cannot be
     * read keep driving off until they are repaired; the rest of the backend goes on without it.
     */
    start() {
      try {
        engine.start();
        chat.start();
      } catch (error) {
        logger.error('driver.not_started', { fault: error.name, time: new Date().toISOString() });
      }
    },
    /** Types and asks nothing more. Resolves when the writes tmux already has are over. */
    close() {
      chat.close();
      return engine.close();
    },
  };
}
