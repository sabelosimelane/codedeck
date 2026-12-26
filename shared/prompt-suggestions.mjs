export const SUGGESTION_PROVIDERS = Object.freeze([
  'claude', 'codex', 'cursor', 'agy', 'opencode', 'muse', 'kiro', 'aider',
]);
export const SUGGESTION_STATES = Object.freeze([
  'inactive', 'waiting', 'withheld', 'pending', 'visible', 'finished', 'failed',
]);
export const WITHHELD_REASONS = Object.freeze([
  'unbound_session', 'missing_objective', 'incomplete_history', 'missing_reply',
  'instructions_unavailable', 'unsafe_context', 'context_too_large',
]);
export const FAILURE_REASONS = Object.freeze([
  'setup_required', 'agent_unavailable', 'invalid_data', 'timeout', 'execution_failed', 'invalid_reply',
]);
export const CONTEXT_LIMITS = Object.freeze({ contextBytes: 32768, exchanges: 6, suggestionChars: 500 });

const uuidV4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const nonnegative = value => Number.isSafeInteger(value) && value >= 0;
const validText = value => typeof value === 'string' && value.isWellFormed();
const nonblank = value => validText(value) && value.trim().length > 0;
const controlsOrSeparators = /[\p{Cc}\p{Zl}\p{Zp}]/u;
const bidiControls = /\p{Bidi_Control}/u;
const secretOption = /^(?:--?)?(?:[\w.-]*[_.-])?(?:api[-_]?key|access[-_]?key|token|password|passwd|secret|credential|authorization|private[-_]?key)(?:=|$)/i;
const secretValue = /\b(?:sk-[\w-]{16,}|gh[pousr]_[\w]+|github_pat_[\w]+|xox[baprs]-[\w-]+|(?:AKIA|ASIA)[A-Z0-9]{16}|glpat-[\w-]{16,}|(?:sk|rk)_live_\w{16,}|npm_[a-z0-9]{36}|AIza[\w-]{35})\b|-----BEGIN [A-Z ]*PRIVATE KEY-----|^Bearer\s|:\/\/[^/\s]+:[^/\s]+@/i;
const scopeFields = ['hostId', 'sessionId', 'paneId'];
const identityFields = [...scopeFields, 'incarnationId', 'provider', 'conversationId', 'turnId'];

function isUuid(value) {
  return typeof value === 'string' && value.length === 36 && uuidV4.test(value);
}

function issue(issues, field, message, passes) {
  if (!passes) issues.push({ field, message });
}

function record(issues, value, path, fields) {
  if (!value || typeof value !== 'object'
    || ![Object.prototype, null].includes(Object.getPrototypeOf(value))) {
    issues.push({ field: path || 'value', message: 'Expected an object' });
    return false;
  }
  for (const key of Reflect.ownKeys(value)) {
    if (fields.includes(key)) continue;
    const label = typeof key === 'string' && /^[a-z][a-z0-9_]{0,47}$/i.test(key)
      && !secretValue.test(key) ? key : '(unknown)';
    issues.push({ field: path ? path + '.' + label : label, message: 'Unexpected field' });
  }
  return true;
}

function fieldValue(object, field) {
  return Object.hasOwn(object, field) ? object[field] : undefined;
}

function requireValid(value, issues) {
  if (issues.length) {
    throw new TypeError(issues.map(({ field, message }) => field + ': ' + message).join(', '));
  }
  return value;
}

export const settingsKey = 'promptSuggestions.v1';

export function backgroundKey(agentId) {
  const issues = [];
  issue(issues, 'agentId', 'Expected a UUID v4', isUuid(agentId));
  requireValid(agentId, issues);
  return 'promptAdvisor.v1.' + agentId;
}

function claimScopeIssues(scope) {
  const issues = [];
  if (!record(issues, scope, 'scope', scopeFields)) return issues;
  for (const field of scopeFields) {
    issue(issues, field, 'Expected a nonblank identifier', nonblank(fieldValue(scope, field)));
  }
  return issues;
}

export function claimKey(scope) {
  requireValid(scope, claimScopeIssues(scope));
  return 'promptLastTurn.v1.' + JSON.stringify(scopeFields.map(field => scope[field]));
}

export function firstUseSettings() {
  return {
    revision: 0,
    agentId: null,
    enabled: Object.fromEntries(SUGGESTION_PROVIDERS.map(provider => [provider, provider !== 'claude'])),
  };
}

export function settingsIssues(value) {
  const issues = [];
  if (!record(issues, value, '', ['revision', 'agentId', 'enabled'])) return issues;
  const agentId = fieldValue(value, 'agentId');
  issue(issues, 'revision', 'Expected a nonnegative safe integer', nonnegative(fieldValue(value, 'revision')));
  issue(issues, 'agentId', 'Expected a UUID v4 or null', agentId === null || isUuid(agentId));
  const enabled = fieldValue(value, 'enabled');
  if (record(issues, enabled, 'enabled', SUGGESTION_PROVIDERS)) {
    for (const provider of SUGGESTION_PROVIDERS) {
      issue(issues, 'enabled.' + provider, 'Expected a boolean', typeof fieldValue(enabled, provider) === 'boolean');
    }
  }
  return issues;
}

export function backgroundIssues(value, options) {
  const issues = [];
  if (!record(issues, value, '', ['agentId', 'agentRevision', 'revision', 'mode', 'executable', 'args'])) {
    return issues;
  }
  const agentId = fieldValue(value, 'agentId');
  const agentRevision = fieldValue(value, 'agentRevision');
  const mode = fieldValue(value, 'mode');
  const executable = fieldValue(value, 'executable');
  const args = fieldValue(value, 'args');
  issue(issues, 'agentId', 'Expected the UUID v4 from the advisor key', isUuid(agentId) && agentId === options?.agentId);
  issue(issues, 'agentRevision', 'Expected a positive safe integer', nonnegative(agentRevision) && agentRevision > 0);
  issue(issues, 'revision', 'Expected a nonnegative safe integer', nonnegative(fieldValue(value, 'revision')));
  issue(issues, 'mode', 'Expected auto or explicit', mode === 'auto' || mode === 'explicit');

  if (mode === 'auto') {
    issue(issues, 'executable', 'Expected null in auto mode', executable === null);
    issue(issues, 'args', 'Expected an empty array in auto mode', Array.isArray(args) && args.length === 0);
    return issues;
  }

  const validExecutable = validText(executable) && executable.startsWith('/')
    && Array.from(executable).length <= 1024 && !controlsOrSeparators.test(executable);
  issue(issues, 'executable', 'Expected an absolute executable path of 1–1024 characters without controls',
    validExecutable || (mode !== 'explicit' && executable === null));
  if (!Array.isArray(args) || args.length > 32) {
    issues.push({ field: 'args', message: 'Expected an array of at most 32 arguments' });
    return issues;
  }
  for (const [index, arg] of args.entries()) {
    issue(issues, 'args.' + index, 'Expected an argument of 1–512 characters without controls or credentials',
      validText(arg) && arg.length > 0 && Array.from(arg).length <= 512
      && !controlsOrSeparators.test(arg) && !secretOption.test(arg) && !secretValue.test(arg));
  }
  return issues;
}

function checkIdentity(issues, value, path, scope) {
  if (!record(issues, value, path, identityFields)) return;
  const prefix = path ? path + '.' : '';
  for (const field of identityFields) {
    const id = fieldValue(value, field);
    if (field === 'provider') {
      issue(issues, prefix + field, 'Expected a supported terminal provider', SUGGESTION_PROVIDERS.includes(id));
    } else if (scope && scopeFields.includes(field)) {
      issue(issues, prefix + field, 'Expected the identifier from the claim key', nonblank(id) && id === scope[field]);
    } else {
      issue(issues, prefix + field, 'Expected a nonblank identifier', nonblank(id));
    }
  }
}

export function turnIdentityIssues(value) {
  const issues = [];
  checkIdentity(issues, value, '', undefined);
  return issues;
}

export function claimMarkerIssues(value, scope) {
  const scopeIssues = scope === undefined ? [] : claimScopeIssues(scope);
  const issues = scopeIssues.map(entry => ({
    ...entry,
    field: entry.field === 'scope' ? entry.field : 'scope.' + entry.field,
  }));
  if (!record(issues, value, '', ['identity', 'ordinal'])) return issues;
  checkIdentity(issues, fieldValue(value, 'identity'), 'identity', scopeIssues.length === 0 ? scope : undefined);
  issue(issues, 'ordinal', 'Expected a nonnegative safe integer', nonnegative(fieldValue(value, 'ordinal')));
  return issues;
}

export function contextPacketIssues(value) {
  const issues = [];
  const textFields = ['objective', 'currentRequest', 'latestReply'];
  if (!record(issues, value, '', [...textFields, 'exchanges', 'instructions'])) return issues;
  for (const field of textFields) {
    issue(issues, field, 'Expected nonblank Unicode text', nonblank(fieldValue(value, field)));
  }

  const exchanges = fieldValue(value, 'exchanges');
  if (!Array.isArray(exchanges) || exchanges.length > CONTEXT_LIMITS.exchanges) {
    issues.push({ field: 'exchanges', message: 'Expected an array of at most six exchanges' });
  } else {
    for (const [index, exchange] of exchanges.entries()) {
      const path = 'exchanges.' + index;
      if (!record(issues, exchange, path, ['user', 'assistant'])) continue;
      for (const field of ['user', 'assistant']) {
        issue(issues, path + '.' + field, 'Expected nonblank Unicode text', nonblank(fieldValue(exchange, field)));
      }
    }
  }

  const instructions = fieldValue(value, 'instructions');
  if (!Array.isArray(instructions)) {
    issues.push({ field: 'instructions', message: 'Expected an array' });
  } else {
    for (const [index, instruction] of instructions.entries()) {
      const path = 'instructions.' + index;
      if (!record(issues, instruction, path, ['path', 'text'])) continue;
      const relativePath = fieldValue(instruction, 'path');
      issue(issues, path + '.path', 'Expected a relative path within the worktree',
        nonblank(relativePath) && !/^(?:\/|\\|[a-z]:)|\0/i.test(relativePath)
        && !relativePath.split(/[\/\\]/).includes('..'));
      issue(issues, path + '.text', 'Expected Unicode text', validText(fieldValue(instruction, 'text')));
    }
  }

  if (issues.length === 0 && new TextEncoder().encode(JSON.stringify(value)).length > CONTEXT_LIMITS.contextBytes) {
    issues.push({ field: 'packet', message: 'Serialized context exceeds 32 KiB UTF-8' });
  }
  return issues;
}

export function adviceIssues(value) {
  const issues = [];
  const kind = value && fieldValue(value, 'kind');
  const fields = kind === 'none' ? ['kind'] : ['kind', 'text'];
  if (!record(issues, value, '', fields)) return issues;
  issue(issues, 'kind', 'Expected suggestion or none', kind === 'suggestion' || kind === 'none');
  if (kind === 'suggestion' || (kind !== 'none' && Object.hasOwn(value, 'text'))) {
    const text = fieldValue(value, 'text');
    issue(issues, 'text', 'Expected one trimmed line of 1–500 Unicode scalar values without controls',
      nonblank(text) && text === text.trim() && !controlsOrSeparators.test(text) && !bidiControls.test(text)
      && Array.from(text).length <= CONTEXT_LIMITS.suggestionChars);
  }
  return issues;
}

export const requireSettings = value => requireValid(value, settingsIssues(value));
export const requireBackground = (value, options) => requireValid(value, backgroundIssues(value, options));
export const requireTurnIdentity = value => requireValid(value, turnIdentityIssues(value));
export const requireClaimMarker = (value, scope) => requireValid(value, claimMarkerIssues(value, scope));
export const requireContextPacket = value => requireValid(value, contextPacketIssues(value));
export const requireAdvice = value => requireValid(value, adviceIssues(value));
