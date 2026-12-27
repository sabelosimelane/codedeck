// Whether a terminal may get a suggestion now, from facts that were read before. Pure: it reads nothing
// itself, and it says nothing about the conversation, which is checked after this.
import { integerError, requireValid } from '../../shared/terminal-driver.mjs';
import { SUGGESTION_PROVIDERS } from '../../shared/prompt-suggestions.mjs';
import { findAgentProfilesByCommand } from '../agent-profiles/index.js';
import { agentCliError, incarnationError, paneError } from '../terminal-driver/driver-records.js';
import { isShellCommand } from '../terminal-execution-classifier.js';
import { requireConfiguration } from './configuration.js';

const ENTITY = 'suggestion eligibility';
const STATUSES = ['running', 'idle', 'dead', 'unknown'];
const INPUTS = ['empty', 'draft', 'scrolled', 'unreadable'];
const INACTIVE = Object.freeze({ state: 'inactive' });
const WAITING = Object.freeze({ state: 'waiting' });
const UNBOUND = Object.freeze({ state: 'withheld', reason: 'unbound_session' });

const isRecord = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const orNull = check => value => (value === null ? null : check(value));
const bool = value => (typeof value === 'boolean' ? null : 'Must be true or false');
const nonblank = value => (typeof value === 'string' && value.trim() !== '' ? null : 'Must be nonblank text');
const count = value => integerError(value, 0);
const record = value => (isRecord(value) ? null : 'Must be an object');

const FACTS = { controls: bool, remote: bool, automated: bool, configuration: orNull(record), observation: orNull(record) };
/** The fields of an observation this decision rests on. pane.js checked the others when it read them. */
const OBSERVED = {
  incarnationId: orNull(incarnationError),
  paneId: paneError,
  dead: bool,
  inMode: bool,
  inputDisabled: bool,
  foregroundCommand: orNull(nonblank),
  agentCli: orNull(agentCliError),
  executionStatus: value => (STATUSES.includes(value) ? null : 'Must be a known status'),
  executionReason: nonblank,
  needsInput: bool,
  backgroundAgents: count,
  backgroundShells: count,
  input: value => (isRecord(value) && INPUTS.includes(value.kind) ? null : 'Must be a known kind of input'),
};

function requireFacts(facts) {
  requireValid(ENTITY, 'facts', record(facts));
  for (const [field, check] of Object.entries(FACTS)) requireValid(ENTITY, field, check(facts[field]));
  if (facts.configuration !== null) requireConfiguration(facts.configuration);
  if (facts.observation === null) return;
  for (const [field, check] of Object.entries(OBSERVED)) requireValid(ENTITY, `observation.${field}`, check(facts.observation[field]));
}

/**
 * The provider whose agent runs in the foreground, or null. A screen alone proves nothing: an agent
 * that ended can leave its screen behind, so the command has to name the agent the screen shows.
 */
function runningProvider({ dead, foregroundCommand, agentCli }) {
  if (dead || foregroundCommand === null || !SUGGESTION_PROVIDERS.includes(agentCli)) return null;
  const named = findAgentProfilesByCommand(foregroundCommand);
  if (named.length > 0) return named.some(({ id }) => id === agentCli) ? agentCli : null;
  // Two agents run under another name, and their profiles accept it only with the agent's live input
  // on the screen: Aider under Python, and Kiro under the shell its own integration starts.
  if (agentCli === 'aider') return agentCli;
  return agentCli === 'kiro' && isShellCommand(foregroundCommand) ? agentCli : null;
}

function hasFinished({ executionStatus, executionReason, backgroundAgents, needsInput }) {
  const idlePrompt = executionStatus === 'idle' && executionReason === 'agent_prompt_idle';
  // A background shell such as a development server can run for days.
  return (idlePrompt || executionReason === 'agent_background_shells') && backgroundAgents === 0 && !needsInput;
}

const takesInput = ({ inMode, inputDisabled, input }) => !inMode && !inputDisabled && input.kind === 'empty';

/**
 * `{ state: 'inactive' }`, `{ state: 'waiting' }`, `{ state: 'withheld', reason: 'unbound_session' }`
 * or `{ state: 'eligible', provider }`.
 *
 * `controls` says the asking window controls the terminal, `automated` that a workflow or a driver
 * does. `configuration` is from configuration.js and `observation` from the pane port of the terminal
 * driver (see pane.js); it is null for a terminal that is gone or, being remote, cannot be read.
 */
export function decideEligibility(facts) {
  requireFacts(facts);
  const { controls, remote, automated, configuration, observation } = facts;
  if (!controls || automated || configuration === null) return INACTIVE;
  if (!SUGGESTION_PROVIDERS.some(provider => configuration.enabled[provider])) return INACTIVE;
  // Nothing reads a conversation on another host yet, and a local folder of the same name is no evidence.
  if (remote) return UNBOUND;
  if (observation === null) return INACTIVE;
  const provider = runningProvider(observation);
  if (provider === null || !configuration.enabled[provider]) return INACTIVE;
  if (!hasFinished(observation) || !takesInput(observation)) return WAITING;
  // Without an instance identity this pane cannot be told from the one that replaces it.
  if (observation.incarnationId === null) return UNBOUND;
  return { state: 'eligible', provider };
}
