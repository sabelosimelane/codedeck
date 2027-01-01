// The task-scoped driver as the backend runs it.
import { createDriverPanes } from '../terminal-driver/pane.js';
import { createDriverSettingsStore } from '../terminal-driver/settings-store.js';
import { createTaskDriverChat } from './chat.js';
import { createTaskDriverChatStore } from './chat-store.js';
import { createTaskDriverEngine } from './engine.js';
import { createTaskDriverStartRules } from './start-rules.js';
import { createTaskDriverStore } from './store.js';

const PROCESS_CLOCK = {
  now: () => performance.now(),
  setTimeout: (call, ms) => setTimeout(call, ms),
  clearTimeout: timer => clearTimeout(timer),
};

export function createTaskDriverService({
  attention,
  db, logger, runtime, client, agentStore, taskStore, runStore, hostOf, startSession, deleteSession, pathExists, isClosing, clock = PROCESS_CLOCK,
}) {
  const store = createTaskDriverStore(db);
  const chats = createTaskDriverChatStore(db);
  const settingsStore = createDriverSettingsStore(db, { agentStore });
  const panes = createDriverPanes({ runtime, hostOf, monotonic: clock.now });
  const chat = createTaskDriverChat({ store, chats, panes, client, agentStore, logger });
  const engine = createTaskDriverEngine({
    store, panes, agentStore, client, startSession, deleteSession, runStore, isClosing,
    typeLine: (sessionId, text) => runtime.typeLineAsync(sessionId, text),
    clock, logger, attention,
  });
  const rules = createTaskDriverStartRules({
    agentStore, taskStore, runStore, pathExists, store,
    promptCap: () => settingsStore.get().promptCap,
  });

  return {
    store,
    chats,
    chat,
    rules,
    engine,
    ownerInput: engine.ownerInput,
    holds: sessionId => engine.holds(sessionId),
    ownsTask: taskId => store.listDriving().some(driver => driver.taskId === taskId),
    start() {
      try {
        chat.start();
        engine.start();
      } catch (error) {
        logger.error('task_driver.not_started', { fault: error.name, time: new Date().toISOString() });
      }
    },
    close() {
      chat.close();
      return engine.close();
    },
    stopTask(taskId) {
      for (const driver of store.listDriving()) {
        if (driver.taskId === taskId) engine.stop(driver.id, { reason: 'task_ended', message: 'The task ended' });
      }
    },
  };
}
