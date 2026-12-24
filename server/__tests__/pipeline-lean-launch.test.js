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
    expect(leanLaunchCommand(command, [])).toBe(`${LEAN} ${command}`);
  });

  it.each([
    'command codex --model gpt-6-sol --dangerously-bypass-approvals-and-sandbox',
    'command opencode mini --model example/model',
    'command agy --model gemini-4-neon-high --dangerously-skip-permissions',
    'command claudette --model sonnet',
    'claude-wrapper --model sonnet',
    'command python3 /srv/app/claude.py',
  ])('leaves another program as it is saved (%s)', (command) => {
    expect(leanLaunchCommand(command, [])).toBe(command);
    expect(leanLaunchCommand(command, ['notes@example-market'])).toBe(command);
  });

  // The owner chose that environment: a second value for the same name would not be theirs.
  it.each([
    'SLASH_COMMAND_TOOL_CHAR_BUDGET=20000 command claude --model sonnet',
    'EXAMPLE_ONE=1 EXAMPLE_TWO=two claude',
  ])('adds no environment to a command that sets its own (%s)', (command) => {
    expect(leanLaunchCommand(command, [])).toBe(command);
  });

  it.each([undefined, null, 7, '', '   '])('refuses a launch command that is not text (%s)', (command) => {
    expect(() => leanLaunchCommand(command, [])).toThrow(/launchCommand must be a non-empty string/);
  });

  describe('plugins the owner switched off for run agents', () => {
    const command = 'command claude --model sonnet --dangerously-skip-permissions';

    it('starts Claude Code with each of them disabled for that session', () => {
      expect(leanLaunchCommand(command, ['notes@example-market', 'browser.tools@example_market-2'])).toBe(
        `${LEAN} ${command} --settings '{"enabledPlugins":{"notes@example-market":false,"browser.tools@example_market-2":false}}'`,
      );
    });

    it('passes no settings when the list is empty', () => {
      expect(leanLaunchCommand(command, [])).not.toContain('--settings');
    });

    // The list is the owner's setting for every Claude Code agent of a run, whatever else the command sets.
    it('applies to a Claude Code command that sets its own environment', () => {
      const own = 'SLASH_COMMAND_TOOL_CHAR_BUDGET=20000 command claude --model sonnet';
      expect(leanLaunchCommand(own, ['notes@example-market'])).toBe(`${own} --settings '{"enabledPlugins":{"notes@example-market":false}}'`);
    });

    // Two --settings on one command: which one Claude Code keeps is not ours to decide, so the
    // run stops and says so instead of starting an agent the list was not applied to.
    it.each([
      'command claude --model sonnet --settings /srv/app/settings.json',
      "claude --settings='{}' --model sonnet",
      'claude --settings',
      'EXAMPLE_ONE=1 claude --settings /srv/app/settings.json',
    ])('refuses a command that passes its own settings while plugins are switched off (%s)', (own) => {
      expect(() => leanLaunchCommand(own, ['notes@example-market'])).toThrow(/lean launch: the launch command passes its own --settings/);
      expect(leanLaunchCommand(own, [])).not.toContain('enabledPlugins');
    });

    it.each([
      [undefined], [null], ['notes@example-market'], [{}], [['notes']], [[7]], [["notes@example'market"]],
      [['notes@example-market', 'notes@example-market']],
      [Array.from({ length: 21 }, (_, index) => `plugin-${index}@example-market`)],
    ])('refuses a list of %j', (pluginsOff) => {
      expect(() => leanLaunchCommand(command, pluginsOff)).toThrow(/lean launch: agentPluginsOff/);
    });
  });
});
