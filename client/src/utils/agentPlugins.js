/** A Claude Code plugin installed on the backend's machine, as `GET /api/pipelines/agent-plugins` lists it. */

import { isPluginId } from '../../../shared/pipeline-definitions.mjs';

const ID_MAX = 500;

export function parseAgentPlugin(row, index) {
  const guard = (condition, field) => {
    if (!condition) throw new Error(`Invalid agent plugin index ${index} field ${field}`);
  };
  guard(row !== null && typeof row === 'object' && !Array.isArray(row), 'row');
  guard(typeof row.id === 'string' && row.id !== '' && row.id.length <= ID_MAX, 'id');
  // Whether the owner has it on in Claude Code; null when their settings do not say.
  guard(row.enabled === true || row.enabled === false || row.enabled === null, 'enabled');
  // Whether its name can be put in the list of plugins off for run agents: the one rule for a plugin id.
  guard(typeof row.switchable === 'boolean' && row.switchable === isPluginId(row.id), 'switchable');
  return { id: row.id, enabled: row.enabled, switchable: row.switchable };
}
