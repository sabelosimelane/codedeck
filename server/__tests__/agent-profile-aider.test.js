import { describe, expect, it } from 'vitest';
import { findAgentProfile, findAgentProfileById } from '../agent-profiles/index.js';
import { classifyTerminalExecution } from '../terminal-execution-classifier.js';
import { classify } from '../pipelines/agent-readiness.js';

const rule = '────────────────────────────────────────────────────────────────────────────────────────────────────';
const startup = [rule, 'Aider v0.86.2', 'Model: ollama/llama3 with whole edit format', 'Git repo: none', 'Repo-map: disabled', rule, '>', '', '', ''];
const cleared = [...startup.slice(0, -4), '> /clear', '', 'All chat history cleared.', rule, '>', '', ''];

function execution(lines, paneCurrentCommand = 'Python', quietSeconds = 0) {
  return classifyTerminalExecution({
    paneCurrentCommand, paneDead: '0', snapshotText: lines.join('\n'), subagentPanes: [], quietSeconds,
  });
}

function readiness(lines, paneCurrentCommand = 'Python', quietSeconds = 0) {
  const state = execution(lines, paneCurrentCommand, quietSeconds);
  return classify({
    ...state, lines, profile: findAgentProfile({ foregroundCommand: state.foregroundCommand, lines }),
    isAlive: true, entryExists: true,
  });
}

describe('Aider terminal readiness', () => {
  it('recognizes its executable and the Python process reported by tmux', () => {
    expect(findAgentProfileById('aider')?.skillPrefix).toBe('/');
    expect(findAgentProfile({ foregroundCommand: 'aider', lines: [] })?.id).toBe('aider');
    expect(findAgentProfile({ foregroundCommand: 'Python', lines: startup })?.id).toBe('aider');
  });

  it.each([
    ['startup', startup],
    ['after reset', cleared],
    ['after the banner scrolls offscreen', ['Reply from agent', rule, '>', '', '']],
    ['without pretty output', ['Aider v0.86.2', 'Model: test with whole edit format', '', '>', '', '']],
    ['in the CodeDeck runtime', ['Aider v0.86.2', 'Model: deepseek/deepseek-flash with whole edit format', 'Git repo: none', 'Repo-map: disabled', '>']],
    ['after reset in the CodeDeck runtime', ['All chat history cleared.', '>']],
    ['after token statistics in the CodeDeck runtime', ['Tokens: 1.2k sent, 10 received.', '>']],
    ['after a non-pretty response', ['Tokens: 1.2k sent, 10 received.', '', '>', '', '']],
    ['after a non-pretty reset', ['All chat history cleared.', '', '>', '', '']],
    ['with editable and read-only files', [rule, 'Readonly: README.md', 'Editable: test.py', '>', '', '']],
    ['with editable files', [rule, 'test.py    README.md', '>', '', '']],
    ['with non-pretty files', ['Aider v0.86.2', '', 'README.md (read only)', 'test.py', '>', '', '']],
  ])('recognizes a fresh live prompt %s', (_, lines) => {
    expect(execution(lines)).toMatchObject({ agentCli: 'aider', executionReason: 'agent_prompt_idle' });
    expect(readiness(lines)).toBe('ready');
  });

  it('recognizes working state after a submitted prompt, including after a quiet interval', () => {
    const working = [...startup.slice(0, -4), '> Do the task', '', 'Some response text'];
    expect(execution(working)).toMatchObject({ agentCli: 'aider', executionReason: 'agent_working' });
    expect(readiness(working, 'Python', 30)).toBe('waiting');
    expect(readiness([...startup.slice(0, -4), '> Do the task'])).toBe('waiting');
  });

  it('recognizes an unanswered release-note question', () => {
    const lines = [...startup.slice(0, -5), "Would you like to see what's new in this version? (Y)es/(N)o [Yes]:"];
    expect(execution(lines)).toMatchObject({ agentCli: 'aider', executionReason: 'agent_needs_input' });
    expect(readiness(lines)).toBe('needs_input');
  });

  it('recognizes a pending grouped confirmation after the banner scrolls offscreen', () => {
    const lines = ["Add files to the chat? (Y)es/(N)o/(A)ll/(S)kip all/(D)on't ask again [Yes]:"];
    expect(execution(lines)).toMatchObject({ agentCli: 'aider', executionReason: 'agent_needs_input' });
    expect(readiness(lines)).toBe('needs_input');
  });

  it('does not treat a transcript quote as an empty live prompt', () => {
    const lines = [...startup.slice(0, -4), '> Do the task', '', 'Quoted content:', '>'];
    expect(readiness(lines)).toBe('waiting');
  });

  it('does not identify generic Python or an exited shell as Aider', () => {
    expect(findAgentProfile({ foregroundCommand: 'Python', lines: ['Python interpreter', '>>>'] })).toBeNull();
    expect(execution([...startup, 'me@host ~/tmp %'], 'zsh').agentCli).toBeNull();
  });

  it('prefers the named CLI when its transcript contains Aider output', () => {
    expect(findAgentProfile({ foregroundCommand: 'codex', lines: startup })?.id).toBe('codex');
  });
});
