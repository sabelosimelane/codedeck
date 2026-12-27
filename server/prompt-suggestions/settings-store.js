import { accessSync, constants, statSync } from 'node:fs';
import { describeAdvisor } from '../../shared/prompt-advisor.mjs';
import {
  backgroundIssues, backgroundKey, firstUseSettings, settingsIssues, settingsKey, SUGGESTION_PROVIDERS,
} from '../../shared/prompt-suggestions.mjs';

export class SuggestionSettingsError extends Error {
  constructor(status, message, errors) {
    super(message);
    this.name = 'SuggestionSettingsError';
    this.status = status;
    if (status === 400) this.errors = errors;
  }
}

export class SuggestionRecordError extends Error {
  constructor(key, fields) {
    super(`Invalid suggestion record ${key} (fields: ${fields.join(', ')})`);
    this.name = 'SuggestionRecordError';
    this.key = key;
    this.fields = fields;
  }
}

function rejectFields(issues) {
  if (issues.length) throw new SuggestionSettingsError(400, 'Invalid suggestion settings', issues);
}

function requireAgent(agent, id) {
  if (!agent) throw new SuggestionSettingsError(404, 'Saved agent not found');
  if (!Number.isSafeInteger(agent.revision) || agent.revision < 1) {
    throw new SuggestionRecordError('pipeline_agents.' + id, ['revision']);
  }
  return agent;
}

function advisorKey(agentId) {
  try {
    return backgroundKey(agentId);
  } catch (error) {
    if (!(error instanceof TypeError)) throw error;
    rejectFields([{ field: 'agentId', message: 'Expected a UUID v4' }]);
  }
}

function defaultBackground(agent) {
  return {
    agentId: agent.id,
    agentRevision: agent.revision,
    revision: 0,
    mode: 'auto',
    executable: null,
    args: [],
  };
}

function readRecord(row, key, issuesFor) {
  if (typeof row.value !== 'string') throw new SuggestionRecordError(key, ['value']);
  let value;
  try {
    value = JSON.parse(row.value);
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    throw new SuggestionRecordError(key, ['value']);
  }
  const fields = issuesFor(value).map(({ field }) => field);
  if (value?.revision === 0) fields.push('revision');
  if (fields.length) throw new SuggestionRecordError(key, fields);
  return value;
}

function nextRevision(key, current, submitted) {
  if (current !== submitted) {
    throw new SuggestionSettingsError(409, 'Suggestion settings revision changed. Reload and try again.');
  }
  if (!Number.isSafeInteger(current + 1)) throw new SuggestionRecordError(key, ['revision']);
  return current + 1;
}

export function checkLocalExecutable(executable) {
  const message = 'Choose an existing regular file with execute permission.';
  try {
    if (!statSync(executable).isFile()) return message;
    accessSync(executable, constants.X_OK);
    return null;
  } catch (error) {
    if (['ENOENT', 'ENOTDIR', 'EACCES', 'EPERM', 'ELOOP', 'ENAMETOOLONG'].includes(error.code)) {
      return message;
    }
    throw error;
  }
}

export function createSuggestionSettingsStore(db, { agentStore, checkExecutable = checkLocalExecutable }) {
  const read = db.prepare('SELECT value FROM configs WHERE key = ?');
  const write = db.prepare(`
    INSERT INTO configs (key, value) VALUES (?, ?)
    ON CONFLICT (key) DO UPDATE SET value = excluded.value
  `);

  function settings() {
    const row = read.get(settingsKey);
    return row === undefined ? firstUseSettings() : readRecord(row, settingsKey, settingsIssues);
  }

  function readBackground(key, agent) {
    const row = read.get(key);
    if (row === undefined) return defaultBackground(agent);
    return readRecord(row, key, record => backgroundIssues(record, { agentId: agent.id }));
  }

  const saveSettings = db.transaction(value => {
    rejectFields(settingsIssues(value));
    const current = settings();
    const advisorChanged = value.agentId !== current.agentId;
    const activating = value.agentId !== null && (
      advisorChanged
        ? SUGGESTION_PROVIDERS.some(provider => value.enabled[provider])
        : SUGGESTION_PROVIDERS.some(provider => value.enabled[provider] && !current.enabled[provider])
    );
    const agent = value.agentId !== null && (advisorChanged || activating)
      ? requireAgent(agentStore.get(value.agentId), value.agentId)
      : null;

    const revision = nextRevision(settingsKey, current.revision, value.revision);
    if (activating) {
      const background = readBackground(backgroundKey(value.agentId), agent);
      const { setup } = describeAdvisor({ agent, background });
      if (setup !== null) throw new SuggestionSettingsError(409, setup.message);
    }

    const saved = { ...value, revision };
    write.run(settingsKey, JSON.stringify(saved));
    return saved;
  }).immediate;

  const saveBackground = db.transaction((agentId, value) => {
    const issues = backgroundIssues(value, { agentId });
    try {
      backgroundKey(agentId);
    } catch (error) {
      if (!(error instanceof TypeError)) throw error;
      if (!issues.some(({ field }) => field === 'agentId')) {
        issues.push({ field: 'agentId', message: 'Expected a UUID v4' });
      }
    }
    rejectFields(issues);
    const key = backgroundKey(agentId);
    const agent = requireAgent(agentStore.get(agentId), agentId);
    const current = readBackground(key, agent);
    const revision = nextRevision(key, current.revision, value.revision);
    if (value.agentRevision !== agent.revision) {
      throw new SuggestionSettingsError(409, 'Saved agent revision changed. Reload and review the command.');
    }
    if (value.mode === 'explicit') {
      const message = checkExecutable(value.executable);
      if (message !== null) rejectFields([{ field: 'executable', message }]);
    }

    const saved = { ...value, revision };
    write.run(key, JSON.stringify(saved));
    return saved;
  }).immediate;

  return {
    settings,
    saveSettings,
    background(agentId) {
      const key = advisorKey(agentId);
      return readBackground(key, requireAgent(agentStore.get(agentId), agentId));
    },
    saveBackground,
  };
}
