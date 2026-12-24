import { describe, expect, it } from 'vitest';
import { leanLaunchCommand } from '../pipelines/lean-launch.js';

const LEAN = 'CLAUDE_CODE_DISABLE_ADVISOR_TOOL=1 ENABLE_CLAUDEAI_MCP_SERVERS=false SLASH_COMMAND_TOOL_CHAR_BUDGET=4000';

describe('leanLaunchCommand', () => {
  it.each([
    'command claude --model sonnet --dangerously-skip-permissions',
    'command claude --model opus --effort high --dangerously-skip-permissions',
    'claude --model fable',
    'command claude',
    'claude',
  ])('starts Claude Code without the advisor, the account connectors and skill descriptions (%s)', (command) => {
    expect(leanLaunchCommand(command)).toBe(`${LEAN} ${command}`);
  });

  it.each([
    'command codex --model gpt-6-sol --dangerously-bypass-approvals-and-sandbox',
    'command opencode mini --model example/model',
    'command agy --model gemini-4-neon-high --dangerously-skip-permissions',
    'command claudette --model sonnet',
    'claude-wrapper --model sonnet',
    'command python3 /srv/app/claude.py',
  ])('leaves another program as it is saved (%s)', (command) => {
    expect(leanLaunchCommand(command)).toBe(command);
  });

  // The owner chose that environment: a second value for the same name would not be theirs.
  it('leaves a command that sets its own environment as it is saved', () => {
    const command = 'SLASH_COMMAND_TOOL_CHAR_BUDGET=20000 command claude --model sonnet';
    expect(leanLaunchCommand(command)).toBe(command);
  });

  it.each([undefined, null, 7, '', '   '])('refuses a launch command that is not text (%s)', (command) => {
    expect(() => leanLaunchCommand(command)).toThrow(/launchCommand must be a non-empty string/);
  });
});
