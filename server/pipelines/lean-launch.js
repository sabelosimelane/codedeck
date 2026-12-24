/**
 * What a workflow run types to start a Claude Code agent: the saved launch command with the
 * parts of the owner's own setup a run's agent has no use for switched off. Every pass starts
 * in a cleared session and pays for that setup again before it reads its prompt.
 *
 * - No advisor: it sends the whole transcript to a second model once or twice a pass, and a
 *   run already has steps that review its work.
 * - No connectors of the owner's Claude account (mail, calendar, drive): an agent that works
 *   unattended in a worktree does not need them. MCP servers of the project, of the owner's
 *   own configuration and of plugins stay, since a step may drive a browser through one.
 * - Skills listed by name: `--disable-slash-commands` was measured to make the session start
 *   larger, so the listing is capped instead and a skill a prompt names still resolves.
 * - No plugin the owner listed as switched off for run agents: its hooks, skills and MCP
 *   servers are not loaded in that session. The list is the owner's and starts empty.
 *
 * The saved command is not changed: it is still what identifies the agent and its terminal.
 */
import { agentPluginsOffErrors } from '../../shared/pipeline-definitions.mjs';

const CLAUDE_RUN_ENVIRONMENT = Object.freeze([
  'CLAUDE_CODE_DISABLE_ADVISOR_TOOL=1',
  'ENABLE_CLAUDEAI_MCP_SERVERS=false',
  'SLASH_COMMAND_TOOL_CHAR_BUDGET=4000',
]);

// The CLI itself, as a preset writes it (`command claude …`) or bare, after any environment the
// owner put in front of it (NAME=value words).
const CLAUDE_CODE = /^(?<environment>(?:[A-Za-z_][A-Za-z0-9_]*=[^ \t'"`$\\]*[ \t]+)*)(?:command[ \t]+)?claude(?=[ \t]|$)/u;

// A command that passes its own --settings: which of two Claude Code would use is not ours to decide.
const OWN_SETTINGS = /(?:^|[ \t])--settings(?:[ \t=]|$)/u;

/**
 * @param {string} launchCommand — the agent's saved launch command
 * @param {string[]} agentPluginsOff — the plugins the owner switched off for the agents a run
 *   starts (Settings → Workflows → Defaults), as Claude Code names them: name@marketplace
 */
export function leanLaunchCommand(launchCommand, agentPluginsOff) {
  if (typeof launchCommand !== 'string' || !launchCommand.trim()) {
    throw new TypeError('lean launch: launchCommand must be a non-empty string');
  }
  // The list is typed into a shell: a name with any other character never gets there.
  const [issue] = agentPluginsOffErrors(agentPluginsOff);
  if (issue) throw new TypeError(`lean launch: ${issue.field}: ${issue.message}`);
  const claude = CLAUDE_CODE.exec(launchCommand);
  if (claude === null) return launchCommand;
  // A command that begins with its own environment keeps it: a second value for a name would not be the owner's.
  const lean = claude.groups.environment === '' ? `${CLAUDE_RUN_ENVIRONMENT.join(' ')} ${launchCommand}` : launchCommand;
  if (agentPluginsOff.length === 0) return lean;
  if (OWN_SETTINGS.test(launchCommand)) {
    throw new Error('lean launch: the launch command passes its own --settings, so the plugins switched off for run agents '
      + '(Settings → Workflows → Defaults) cannot be applied to it; remove --settings from the agent or empty that list');
  }
  const settings = { enabledPlugins: Object.fromEntries(agentPluginsOff.map(plugin => [plugin, false])) };
  return `${lean} --settings '${JSON.stringify(settings)}'`;
}
