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
 *
 * The saved command is not changed: it is still what identifies the agent and its terminal.
 */
const CLAUDE_RUN_ENVIRONMENT = Object.freeze([
  'CLAUDE_CODE_DISABLE_ADVISOR_TOOL=1',
  'ENABLE_CLAUDEAI_MCP_SERVERS=false',
  'SLASH_COMMAND_TOOL_CHAR_BUDGET=4000',
]);

// The CLI itself, as a preset writes it (`command claude …`) or bare. A command that begins
// with its own environment is the owner's choice and is left as saved.
const CLAUDE_CODE = /^(?:command[ \t]+)?claude(?=[ \t]|$)/u;

export function leanLaunchCommand(launchCommand) {
  if (typeof launchCommand !== 'string' || !launchCommand.trim()) {
    throw new TypeError('lean launch: launchCommand must be a non-empty string');
  }
  if (!CLAUDE_CODE.test(launchCommand)) return launchCommand;
  return `${CLAUDE_RUN_ENVIRONMENT.join(' ')} ${launchCommand}`;
}
