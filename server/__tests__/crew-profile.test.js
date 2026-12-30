import { describe, expect, it } from 'vitest';
import * as crew from '../agent-profiles/crew.js';
import * as codex from '../agent-profiles/codex.js';
import { findAgentProfile, findAgentProfileById } from '../agent-profiles/index.js';
import { classify } from '../pipelines/agent-readiness.js';
import { classifyTerminalExecution } from '../terminal-execution-classifier.js';

const status = state => `crew 0.1.0 · ${state} · 3 members · 2/5 pieces · 12m`;
const SCREENS = {
  ready: ['Round started with a new brief.', '[[CDW:1a2b3c4d-1:COMPLETE]]', 'crew>', status('ready'), '', ''],
  working: ['crew>', 'claimed P1', status('working'), '', ''],
  asking: ['1. Which schema?', '   Recommended: the second', '[[CDW:1a2b3c4d-1:NEEDS_INPUT]]', 'crew>', status('asking')],
};
const execution = (lines, quietSeconds = 0) => classifyTerminalExecution({
  paneCurrentCommand: 'node', paneDead: '0', snapshotText: lines.join('\n'), subagentPanes: [], quietSeconds,
});
const readiness = lines => classify({
  executionReason: execution(lines).executionReason, foregroundCommand: 'node', lines,
  profile: findAgentProfile({ foregroundCommand: 'node', lines }), isAlive: true, entryExists: true,
});

describe('the crew screen profile', () => {
  it('exports what the other profiles do', () => {
    expect({ id: crew.id, skillPrefix: crew.skillPrefix }).toEqual({ id: 'crew', skillPrefix: '/' });
    for (const name of ['matches', 'promptVisible', 'read']) expect(crew[name]).toBeTypeOf('function');
    expect(findAgentProfileById('crew')).toBe(crew);
  });

  it.each([
    ['ready', true, 'idle', 'agent_prompt_idle', 'ready'],
    ['working', false, 'working', 'agent_working', 'waiting'],
    ['asking', true, 'idle', 'agent_prompt_idle', 'ready'],
  ])('reads a %s screen', (state, prompt, turn, reason, launch) => {
    const lines = SCREENS[state];
    expect(findAgentProfile({ foregroundCommand: 'node', lines })).toBe(crew);
    expect(crew.promptVisible(lines)).toBe(prompt);
    expect(crew.read(lines)).toEqual({ turn, backgroundShells: 0 });
    expect(execution(lines)).toMatchObject({ agentCli: 'crew', executionReason: reason, needsInput: false });
    expect(readiness(lines)).toBe(launch);
  });

  it.each([
    ['one member', 'crew 1.12.3 · working · 1 member · 0/0 pieces · 0m'],
  ])('reads the status line of %s', (_what, line) => {
    expect(crew.matches({ foregroundCommand: 'node', lines: [line] })).toBe(true);
  });

  it('takes a plain Node program for no agent', () => {
    const lines = ['> npm run dev', 'Server listening on 3000', 'crew>', ''];
    expect(crew.matches({ foregroundCommand: 'node', lines })).toBe(false);
    expect(findAgentProfile({ foregroundCommand: 'node', lines })).toBeNull();
    expect(execution(lines).executionReason).toBe('foreground_command');
  });

  it('leaves another CLI shown by Node to that CLI, also when its transcript holds a crew line', () => {
    const lines = ['>_ OpenAI Codex (v1.0)', status('working'), 'that was the status line', '› '];
    expect(findAgentProfile({ foregroundCommand: 'node', lines })).toBe(codex);
  });

  it('is matched before the profiles that read screen text', () => {
    const lines = ['>_ OpenAI Codex (v1.0)', '› an earlier line', 'crew>', status('ready')];
    expect(codex.matches({ foregroundCommand: 'node', lines })).toBe(true);
    expect(findAgentProfile({ foregroundCommand: 'node', lines })).toBe(crew);
  });

  it('matches only a Node program, and leaves other foreground commands alone', () => {
    expect(crew.matches({ foregroundCommand: '2.1.0', lines: SCREENS.ready })).toBe(false);
    expect(crew.matches({ foregroundCommand: 'codex', lines: SCREENS.ready })).toBe(false);
    expect(findAgentProfile({ foregroundCommand: 'zsh', lines: SCREENS.ready })).toBeNull();
  });
});

describe('workflow attempt header', () => {
  const run = '0c9e4b1a-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  it('identifies the exact workflow attempt on every new brief', () => {
    expect(crew.workflowHeader(run, 2, 3)).toBe('CodeDeck workflow attempt: run-' + run + '-2-3\n');
  });
  it('puts the explicit plugin exclusions immediately after the attempt line, including an empty list', () => {
    const firstLine = 'CodeDeck workflow attempt: run-' + run + '-2-3\n';
    expect(crew.workflowHeader(run, 2, 3, ['remember@local', 'notes@example'])).toBe(
      firstLine + 'CodeDeck workflow plugins off: ["remember@local","notes@example"]\n');
    expect(crew.workflowHeader(run, 2, 3, [])).toBe(firstLine + 'CodeDeck workflow plugins off: []\n');
  });
  it('rejects invalid explicit plugin lists', () => {
    for (const value of [undefined, null, 'notes@example', new Array(1), ['bad'], ['a@b', 'a@b']]) {
      expect(() => crew.workflowHeader(run, 2, 3, value)).toThrow(/agentPluginsOff/);
    }
  });
  it.each([['bad', 0, 1], [run, -1, 1], [run, 33, 1], [run, 0, 0], [run, 0, 1.5]])
    ('rejects invalid attempt coordinates %s %i %i', (id, index, attempt) => {
      expect(() => crew.workflowHeader(id, index, attempt)).toThrow(/workflow/);
    });
});
