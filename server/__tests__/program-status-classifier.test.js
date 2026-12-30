import { describe, expect, it } from 'vitest';
import { WORKING_SILENCE_SECONDS, classifyTerminalExecution } from '../terminal-execution-classifier.js';

// OpenCode mini screens, as in agent-profile-opencode.test.js.
const idle = ['▪ oc mini v2.3.2 · /path/to/project', '┃', 'Build · DeepSeek V4.1 Flash · OpenRouter · ctrl+p menu'].join('\n');
const working = ['Thinking about it.', '┃', '🯦 esc interrupt · Build · DeepSeek V4.1 Flash · OpenRouter · ctrl+p menu'].join('\n');
const shell = 'dev@host project %';
const reported = (state, fields = {}) => ({ state, kind: null, progress: null, app: 'opencode', title: null, msg: null, at: 1, ...fields });
const classify = ({ command = 'opencode', screen = idle, quietSeconds = 0, reportedStatus } = {}) => classifyTerminalExecution({
  paneCurrentCommand: command, paneDead: '0', snapshotText: screen, subagentPanes: [], quietSeconds, reportedStatus,
});

describe('a status the program reported itself (OSC 7501)', () => {
  it('reads a blocked report as needing input although the screen looks idle', () => {
    expect(classify({ reportedStatus: reported('blocked', { kind: 'permission' }) })).toMatchObject({
      executionStatus: 'running', executionReason: 'agent_needs_input', needsInput: true, agentCli: 'opencode', statusSource: 'program',
    });
  });

  it('reads a working report as working although the screen looks idle', () => {
    expect(classify({ reportedStatus: reported('working') })).toMatchObject({
      executionStatus: 'running', executionReason: 'agent_working', statusSource: 'program',
    });
  });

  it('keeps a working report after the screen has been quiet past the stale limit, because the protocol has no heartbeat', () => {
    expect(classify({ screen: working, quietSeconds: WORKING_SILENCE_SECONDS + 30, reportedStatus: reported('working') })).toMatchObject({
      executionReason: 'agent_working', statusSource: 'program',
    });
  });

  it.each(['idle', 'done', 'error'])('leaves a %s report to the screen reading', state => {
    expect(classify({ screen: working, reportedStatus: reported(state) })).toMatchObject({
      executionReason: 'agent_working', statusSource: 'screen',
    });
    expect(classify({ screen: idle, reportedStatus: reported(state) })).toMatchObject({
      executionReason: 'agent_prompt_idle', statusSource: 'screen',
    });
  });

  it('ignores a report from another program than the agent in the foreground', () => {
    expect(classify({ reportedStatus: reported('working', { app: 'cargo' }) })).toMatchObject({
      executionReason: 'agent_prompt_idle', statusSource: 'screen',
    });
  });

  it('takes a report without an app as the foreground agent\'s', () => {
    expect(classify({ reportedStatus: reported('working', { app: null }) })).toMatchObject({ executionReason: 'agent_working', statusSource: 'program' });
  });

  it('matches Claude Code by its app name claude-code', () => {
    // tmux names Claude Code's foreground command by its version.
    const claudeIdle = ['❯ ', '⏵⏵ accept edits on'].join('\n');
    expect(classify({ command: '2.1.334', screen: claudeIdle, reportedStatus: reported('working', { app: 'claude-code' }) }))
      .toMatchObject({ agentCli: 'claude', executionReason: 'agent_working', statusSource: 'program' });
  });

  it('lets a working or blocked Grok report decide, and leaves an idle report to the screen', () => {
    // tmux names Grok by the truncated agent-host binary.
    const grokIdle = [
      'Worked for 17m33s',
      '│ ❯',
      'Grok 4.7 (medium) · always-approve',
      'Shift+Tab:mode  │  Ctrl+x:shortcuts',
    ].join('\n');
    const grokWorking = [
      '⠙ Capture the live Grok screen 0.1s  [stop]',
      '│ ❯',
      'Grok 4.7 (medium) · always-approve',
      'Shift+Tab:mode  │  Ctrl+c:cancel  │  Ctrl+x:shortcuts',
    ].join('\n');
    expect(classify({ command: 'agent-host-2.0.', screen: grokIdle, reportedStatus: reported('working', { app: 'grok' }) }))
      .toMatchObject({ agentCli: 'grok', executionReason: 'agent_working', statusSource: 'program' });
    expect(classify({ command: 'agent-host-2.0.', screen: grokIdle, reportedStatus: reported('blocked', { app: 'grok', kind: 'permission' }) }))
      .toMatchObject({ agentCli: 'grok', executionReason: 'agent_needs_input', needsInput: true, statusSource: 'program' });
    expect(classify({ command: 'agent-host-2.0.', screen: grokWorking, reportedStatus: reported('idle', { app: 'grok' }) }))
      .toMatchObject({ agentCli: 'grok', executionReason: 'agent_working', statusSource: 'screen' });
  });

  it('ignores a report once a shell is back in the foreground', () => {
    expect(classify({ command: 'zsh', screen: shell, reportedStatus: reported('working') })).toMatchObject({
      executionStatus: 'idle', executionReason: 'shell_prompt', statusSource: 'screen',
    });
  });

  it('marks results read from the screen alone', () => {
    expect(classify({ reportedStatus: null })).toMatchObject({ statusSource: 'screen' });
    expect(classify({})).toMatchObject({ statusSource: 'screen' });
  });

  it.each([
    ['a report that is not an object', 'working'],
    ['a report with an unknown state', reported('sleeping')],
    ['a report with a clear state', reported('clear')],
    ['a report whose app is not text or null', reported('working', { app: 3 })],
  ])('refuses %s', (_, reportedStatus) => {
    expect(() => classify({ reportedStatus })).toThrow(/reported status/);
  });
});
