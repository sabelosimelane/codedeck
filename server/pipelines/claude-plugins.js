/**
 * The Claude Code plugins installed on this machine, for the list in Settings → Workflows →
 * Defaults from which the owner switches plugins off for run agents.
 *
 * Read from two files of Claude Code's own, each time it is asked:
 * - `plugins/installed_plugins.json` (format version 2): which plugins are installed;
 * - `settings.json`, its `enabledPlugins` alone: whether the owner has each one on.
 *
 * Nothing else of either file leaves this module. The settings file can hold tokens, so a
 * failure names the file and the expectation it broke and never quotes what was read: the
 * JSON parser's own message can carry a piece of the source and is dropped.
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { isPluginId } from '../../shared/pipeline-definitions.mjs';

const INSTALLED_FORMAT = 2;

export class ClaudePluginsError extends Error {
  constructor(message) {
    super(message);
    this.name = 'ClaudePluginsError';
  }
}

const isObject = value => typeof value === 'object' && value !== null && !Array.isArray(value);
// A name out of a file, shortened and on one line, so that it can be shown in a message.
const named = id => JSON.stringify(id.length > 200 ? `${id.slice(0, 200)}…` : id).slice(1, -1);

/** The object a JSON file holds, or null when the file does not exist. */
function readObject(file, label) {
  let text;
  try {
    text = readFileSync(file, 'utf8');
  } catch (error) {
    // No such file is an answer: Claude Code has written none. Anything else is a failure.
    if (error?.code === 'ENOENT') return null;
    throw new ClaudePluginsError(`claude plugins: ${label} could not be read (${error?.code ?? 'unknown error'})`);
  }
  let value;
  try {
    value = JSON.parse(text);
  } catch {
    // The parser's message can quote the file, which may hold tokens: only the fact is reported.
    throw new ClaudePluginsError(`claude plugins: ${label} is not valid JSON`);
  }
  if (!isObject(value)) throw new ClaudePluginsError(`claude plugins: ${label} must hold an object`);
  return value;
}

function installedIds(file) {
  const label = path.basename(file);
  const installed = readObject(file, label);
  if (installed === null) return [];
  if (installed.version !== INSTALLED_FORMAT) {
    throw new ClaudePluginsError(`claude plugins: ${label} version must be ${INSTALLED_FORMAT}, got ${named(String(installed.version))}`);
  }
  if (!isObject(installed.plugins)) throw new ClaudePluginsError(`claude plugins: ${label} plugins must be an object`);
  return Object.entries(installed.plugins).map(([id, installations]) => {
    if (!Array.isArray(installations) || installations.length === 0 || !installations.every(isObject)) {
      throw new ClaudePluginsError(`claude plugins: ${label} plugin ${named(id)} must list at least one installation`);
    }
    return id;
  });
}

/** `enabledPlugins` of the settings file, or null when the file or the key is not there. */
function enabledPlugins(file) {
  const label = path.basename(file);
  const settings = readObject(file, label);
  if (settings === null || !Object.hasOwn(settings, 'enabledPlugins')) return null;
  if (!isObject(settings.enabledPlugins)) throw new ClaudePluginsError(`claude plugins: ${label} enabledPlugins must be an object`);
  return { label, entries: settings.enabledPlugins };
}

function requirePath(value, field) {
  if (typeof value !== 'string' || !path.isAbsolute(value)) throw new TypeError(`claude plugins: ${field} must be an absolute path`);
  return value;
}

/**
 * @param {{ installedPath: string, settingsPath: string }} files — Claude Code's
 *   `plugins/installed_plugins.json` and `settings.json`
 */
export function createClaudePlugins({ installedPath, settingsPath } = {}) {
  requirePath(installedPath, 'installedPath');
  requirePath(settingsPath, 'settingsPath');

  return {
    /**
     * Every installed plugin, in the order Claude Code lists them.
     * `enabled`: whether the owner's settings have it on; null when they do not say.
     * `switchable`: whether its name can be put in the list of plugins off for run agents.
     * @returns {{ id: string, enabled: boolean | null, switchable: boolean }[]}
     */
    list() {
      const ids = installedIds(installedPath);
      const enabled = ids.length === 0 ? null : enabledPlugins(settingsPath);
      return ids.map((id) => {
        if (enabled === null || !Object.hasOwn(enabled.entries, id)) return { id, enabled: null, switchable: isPluginId(id) };
        const value = enabled.entries[id];
        if (typeof value !== 'boolean') {
          throw new ClaudePluginsError(`claude plugins: ${enabled.label} enabledPlugins ${named(id)} must be true or false`);
        }
        return { id, enabled: value, switchable: isPluginId(id) };
      });
    },
  };
}
