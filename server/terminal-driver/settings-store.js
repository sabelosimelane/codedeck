// The defaults of future drivers: one row of JSON. Only a missing row means the built-in defaults.
import { DRIVER_SETTINGS_DEFAULTS, settingsErrors } from '../../shared/terminal-driver.mjs';
import { decisionAgentErrors } from './decision-agent.js';
import { ensureDriverSchema, requireDatabase } from './driver-schema.js';
import { DriverRecordError } from './driver-records.js';

/** Submitted defaults were refused; `errors` has every bad field. */
export class DriverSettingsError extends Error {
  constructor(errors) {
    super('One or more fields failed validation.');
    this.name = 'DriverSettingsError';
    this.errors = errors;
  }
}

function hydrate(raw) {
  const refuse = (field, message) => { throw new DriverRecordError('terminal_driver_settings', null, field, message); };
  let value;
  try {
    value = JSON.parse(raw);
  } catch {
    // The parser's message quotes the stored text.
    refuse('value', 'Must be JSON');
  }
  const [error] = settingsErrors(value);
  if (error !== undefined) refuse(error.field, error.message);
  return { agentId: value.agentId, effort: value.effort, promptCap: value.promptCap };
}

export function createDriverSettingsStore(db, { agentStore }) {
  requireDatabase(db);
  if (typeof agentStore?.get !== 'function') throw new Error('terminal driver settings: an agent store is required');
  ensureDriverSchema(db);
  const read = db.prepare('SELECT value FROM terminal_driver_settings WHERE id = 1');
  const write = db.prepare('INSERT INTO terminal_driver_settings (id, value) VALUES (1, ?) ON CONFLICT(id) DO UPDATE SET value = excluded.value');

  /** The saved defaults. Their agent may since have been deleted or changed; that is for the owner to correct. */
  function get() {
    const row = read.get();
    return row === undefined ? { ...DRIVER_SETTINGS_DEFAULTS } : hydrate(row.value);
  }

  /** Every fault of submitted defaults; an empty list means they can be saved. */
  function check(value) {
    const errors = settingsErrors(value);
    const failed = new Set(errors.map(error => error.field));
    if (failed.has('body') || failed.has('agentId') || value.agentId === '') return errors;
    return [...errors, ...decisionAgentErrors(agentStore, { agentId: value.agentId, effort: failed.has('effort') ? null : value.effort })];
  }

  const save = db.transaction(value => {
    const errors = check(value);
    if (errors.length > 0) throw new DriverSettingsError(errors);
    write.run(JSON.stringify({ agentId: value.agentId, effort: value.effort, promptCap: value.promptCap }));
    return get();
  }).immediate;

  return { get, check, save: value => save(value) };
}
