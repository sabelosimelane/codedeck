// Ties a live terminal to the conversation its agent runs, from what its own processes show now.
import path from 'node:path';
import { agentProcesses, findConversation } from './conversation-binding.js';
import { SuggestionBindingError } from './session-registry.js';

const PROVIDERS = ['claude', 'codex', 'cursor', 'agy', 'opencode', 'muse', 'kiro', 'aider'];
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const UNBOUND = Object.freeze({ status: 'unbound' });
const UNCHANGED = Object.freeze({ status: 'unchanged' });
const PENDING = Object.freeze({ status: 'pending' });
// Arguments that open an earlier conversation, also when they do not say which.
const REOPENS = /^(?:resume|fork|-c|-r|-s|--(?:continue|resume|resume-id|session|conversation|fork-session|fork|from-pr)(?:=.*)?)$/;
// How conversation-binding.js reports a record that is not what its CLI writes: file, line, field.
const MALFORMED = /^\/.*: (?:invalid [\w ]+|record is too long)$/s;

const isText = value => typeof value === 'string' && value.trim() !== '' && !/[\x00-\x1f\x7f]/.test(value);
const TARGET = {
  hostId: isText,
  sessionId: isText,
  provider: value => PROVIDERS.includes(value),
  paneId: value => typeof value === 'string' && /^%\d+$/.test(value),
  incarnationId: value => typeof value === 'string' && UUID.test(value),
};

/** A record of the agent is malformed. The message names the file and the field only. */
export class SuggestionConversationError extends Error {
  constructor(message) {
    super(message);
    this.name = 'SuggestionConversationError';
  }
}

/** The agent ended while its open files were looked up. */
class AgentEndedError extends Error {}

function requireField(field, valid) {
  if (!valid) throw new Error(`conversation binder: invalid ${field}`);
}

/** The folder, socket, pid and argv are checked by `findConversation`; this checks what only the binder uses. */
function requireLook(found) {
  requireField('processes', Array.isArray(found.processes));
  found.processes.forEach((entry, index) => {
    const at = `processes[${index}]`;
    requireField(`${at}.pid`, Number.isSafeInteger(entry?.pid) && entry.pid > 0);
    requireField(`${at}.argv`, Array.isArray(entry.argv) && entry.argv.length > 0 && entry.argv.every(arg => typeof arg === 'string'));
    requireField(`${at}.startedAt`, Number.isFinite(entry.startedAt) && entry.startedAt >= 0);
    requireField(`${at}.partial`, entry.partial === undefined || typeof entry.partial === 'boolean');
  });
  return found;
}

/**
 * `processes` is `createTerminalProcesses()`, `sessions` the registry, `home` and `fs` those of this
 * machine, and `findRoot(folder)` answers the root of the worktree a folder is in.
 */
export function createConversationBinder({ sessions, processes, home, fs, findRoot, logger } = {}) {
  requireField('sessions', ['bind', 'current', 'reset'].every(name => typeof sessions?.[name] === 'function'));
  requireField('processes', ['look', 'openFiles', 'sharesAiderHistory'].every(name => typeof processes?.[name] === 'function'));
  requireField('home', typeof home === 'string' && path.isAbsolute(home));
  requireField('fs', typeof fs?.readFileSync === 'function');
  requireField('findRoot', typeof findRoot === 'function');
  requireField('logger', typeof logger?.info === 'function');

  // Per rendering log of a shared Codex terminal, the last reply a request was confirmed for.
  const asked = new Map();

  async function openFiles(pid) {
    const files = await processes.openFiles(pid);
    if (files === null) throw new AgentEndedError();
    return files;
  }

  /** `{ conversationId, origin, cwd, agentStartedAt }`, or null when nothing ties a conversation to the pane. */
  async function find({ provider, paneId, screen }) {
    const look = await processes.look(paneId);
    if (look === null) return null;
    const { cwd, tmuxSocketPath, processes: running } = requireLook(look);
    const agents = agentProcesses(provider, running);
    if (agents.length === 0) return null;
    const input = { provider, cwd, paneId, tmuxSocketPath, processes: running };
    if (provider === 'aider') {
      // Its history file may be named among the arguments that are not known.
      if (agents.some(({ partial }) => partial)) return null;
      input.sharedHistory = await processes.sharesAiderHistory({ cwd, pids: running.map(({ pid }) => pid) });
    }
    let found;
    try {
      found = await findConversation(input, { home, fs, openFiles, screen, asked });
    } catch (error) {
      if (error instanceof AgentEndedError) return null;
      if (error.code === undefined && MALFORMED.test(error.message)) throw new SuggestionConversationError(error.message);
      throw error;
    }
    if (found === null || found.unchanged) return found;
    // Taken for reopened in doubt: its last turn then needs a sign of work before anyone is asked about it.
    const reopened = found.origin === 'resume' || agents.some(({ argv, partial }) => partial || argv.some(arg => REOPENS.test(arg)));
    return { ...found, origin: reopened ? 'resume' : 'start', cwd, agentStartedAt: Math.max(...agents.map(({ startedAt }) => startedAt)) };
  }

  return {
    /**
     * `{ status: 'bound', binding, agentStartedAt }`, `{ status: 'unbound' }`, `{ status: 'pending' }`
     * when a shared Codex terminal has not rendered a reply yet, or `{ status: 'unchanged' }`:
     * the terminal shows nothing after the reply it was last asked about, and keeps the binding it had.
     * While the conversation and its folder stay the same, so does the binding object. A malformed record throws SuggestionConversationError;
     * a terminal that could not be looked at throws too, and keeps the binding it had.
     */
    async bind(target) {
      for (const [field, valid] of Object.entries(TARGET)) requireField(field, valid(target?.[field]));
      const { hostId, sessionId, provider, paneId, incarnationId } = target;
      const found = await find(target);
      if (found === null) {
        sessions.reset({ hostId, sessionId });
        return UNBOUND;
      }
      if (found.pending) {
        // #region agent log
        fetch('http://127.0.0.1:7691/ingest/63a32229-7258-4deb-a19f-0fe52458b3c3',{method:'POST',headers:{'Content-Type':'application/json','X-Debug-Session-Id':'5f6e5d'},body:JSON.stringify({sessionId:'5f6e5d',runId:'post-fix',hypothesisId:'H4',location:'conversation-binder.js:bind',message:'binder pending from found',data:{sessionId,hasPending:Boolean(found.pending),keys:Object.keys(found)},timestamp:Date.now()})}).catch(()=>{ /* debug ingest is optional during this session */ });
        // #endregion
        sessions.reset({ hostId, sessionId });
        return PENDING;
      }
      if (found.unchanged) return UNCHANGED;
      const { conversationId, origin, cwd, agentStartedAt } = found;
      const evidence = found.confirm ? { confirm: found.confirm } : {};
      const current = await sessions.current(sessionId, hostId);
      const wanted = { provider, paneId, incarnationId, conversationId, cwd };
      if (current !== null && Object.entries(wanted).every(([field, value]) => current[field] === value)) return { status: 'bound', binding: current, agentStartedAt, ...evidence };
      // What was read for the old folder is not evidence in the new one, also when its root cannot be found.
      if (current !== null && current.cwd !== cwd) sessions.reset({ hostId, sessionId });
      const worktreeRoot = await findRoot(cwd);
      try {
        const binding = await sessions.bind({ hostId, sessionId, paneId, incarnationId, provider, conversationId, cwd, worktreeRoot, origin });
        return { status: 'bound', binding, agentStartedAt, ...evidence };
      } catch (error) {
        if (!(error instanceof SuggestionBindingError)) throw error;
        logger.info('suggestion.unbound', { sessionId, provider, code: error.code });
        // The terminal runs another conversation than the one it is still bound to.
        if (error.code === 'conversation_in_use') sessions.reset({ hostId, sessionId });
        return UNBOUND;
      }
    },
  };
}
