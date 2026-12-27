// Which advisor and switches hold now, with the revisions that tell whether they still do later.
import { integerError, requireValid, uuidError } from '../../shared/terminal-driver.mjs';
import { SUGGESTION_PROVIDERS } from '../../shared/prompt-suggestions.mjs';
import { SuggestionRecordError } from './settings-store.js';

const ENTITY = 'suggestion configuration';
const REVISIONS = {
  agentId: uuidError,
  agentRevision: value => integerError(value, 1),
  backgroundRevision: value => integerError(value, 0),
  settingsRevision: value => integerError(value, 0),
};
// How the agent store names a stored field it refuses.
const DAMAGED_AGENT = /^pipeline_agents row \S+ field (\w+):/;

function requireObject(value, field) {
  requireValid(ENTITY, field, value !== null && typeof value === 'object' && !Array.isArray(value) ? null : 'Must be an object');
}

function requireRevisions(value) {
  requireObject(value, 'configuration');
  for (const [field, check] of Object.entries(REVISIONS)) requireValid(ENTITY, field, check(value[field]));
}

/** Throws unless this is a configuration as `current()` gives it. */
export function requireConfiguration(value) {
  requireRevisions(value);
  requireObject(value.enabled, 'enabled');
  for (const provider of SUGGESTION_PROVIDERS) {
    requireValid(ENTITY, `enabled.${provider}`, typeof value.enabled[provider] === 'boolean' ? null : 'Must be true or false');
  }
  return value;
}

/**
 * Whether two configurations are the same agent, command and settings. The `revisions` of an advisor's
 * answer can be compared too. No configuration (null) is never the same as another.
 */
export function sameConfiguration(a, b) {
  for (const value of [a, b]) if (value !== null) requireRevisions(value);
  return a !== null && b !== null && Object.keys(REVISIONS).every(field => a[field] === b[field]);
}

export function createSuggestionConfiguration({ settingsStore, agentStore }) {
  for (const method of ['settings', 'background']) {
    requireValid(ENTITY, `settingsStore.${method}`, typeof settingsStore?.[method] === 'function' ? null : 'Must be a function');
  }
  requireValid(ENTITY, 'agentStore.get', typeof agentStore?.get === 'function' ? null : 'Must be a function');

  function savedAgent(agentId) {
    try {
      return agentStore.get(agentId);
    } catch (error) {
      const field = DAMAGED_AGENT.exec(error.message)?.[1];
      if (field === undefined) throw error;
      throw new SuggestionRecordError(`pipeline_agents.${agentId}`, [field]);
    }
  }

  return {
    /**
     * `{ agentId, agentRevision, backgroundRevision, settingsRevision, enabled }`, frozen, or null when
     * no advisor is chosen or the chosen one was removed. A damaged row throws SuggestionRecordError.
     */
    current() {
      const { agentId, revision, enabled } = settingsStore.settings();
      if (agentId === null) return null;
      const agent = savedAgent(agentId);
      if (agent === null) return null;
      return Object.freeze(requireConfiguration({
        agentId,
        agentRevision: agent.revision,
        backgroundRevision: settingsStore.background(agentId).revision,
        settingsRevision: revision,
        enabled: Object.freeze({ ...enabled }),
      }));
    },
  };
}
