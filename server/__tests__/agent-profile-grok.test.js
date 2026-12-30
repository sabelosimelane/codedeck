import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import * as grok from '../agent-profiles/grok.js';
import { findAgentProfile, findAgentProfilesByCommand } from '../agent-profiles/index.js';
import { classifyTerminalExecution } from '../terminal-execution-classifier.js';
import { classify as classifyReadiness } from '../pipelines/agent-readiness.js';

// turn-complete, idle-draft, working and idle-background-tasks were captured from live Grok 2.0.31
// screens and then rewritten with invented paths and names. The needs-input screens were not
// captured live: they use the trust, permission and plan-review strings Grok 2.0.31 itself prints.
const screen = name => readFileSync(new URL(`./fixtures/agent-screens/grok/${name}`, import.meta.url), 'utf8').split('\n');
const classify = (paneCurrentCommand, name, extra = {}) => classifyTerminalExecution({
  paneCurrentCommand, paneDead: '0', snapshotText: screen(name).join('\n'), subagentPanes: [], quietSeconds: 0, ...extra,
});
const reported = (state, fields = {}) => ({ state, kind: null, progress: null, app: 'grok', title: null, msg: null, at: 1, ...fields });

describe('Grok live profile', () => {
  it('names itself and invokes skills with /', () => {
    expect(grok.id).toBe('grok');
    expect(grok.skillPrefix).toBe('/');
  });

  it.each(['grok', 'agent-host', 'agent-host-2.0.', 'agent-host-2.0.31'])('matches the foreground command %s alone', foregroundCommand => {
    expect(grok.matches({ foregroundCommand, lines: [] })).toBe(true);
    expect(findAgentProfilesByCommand(foregroundCommand).map(profile => profile.id)).toEqual(['grok']);
  });

  it.each(['agent', 'cursor-agent', 'node'])('does not claim the command %s', foregroundCommand => {
    expect(grok.matches({ foregroundCommand, lines: [] })).toBe(false);
  });

  it.each(['turn-complete.txt', 'working.txt', 'idle-draft.txt', 'idle-background-tasks.txt'])('is found from the screen %s when the command is unknown', name => {
    expect(findAgentProfile({ foregroundCommand: 'node', lines: screen(name) })?.id).toBe('grok');
  });

  it('does not claim another CLI screen or a bare boxed prompt', () => {
    expect(grok.matches({ foregroundCommand: 'node', lines: ['│ ❯', 'plain text'] })).toBe(false);
    expect(findAgentProfile({ foregroundCommand: 'codex', lines: screen('turn-complete.txt') })?.id).toBe('codex');
  });

  it('is found from a live footer that names the effort between the model and the mode', () => {
    const lines = [
      'Worked for 17m33s',
      '│ ❯',
      'Grok 4.7 (medium) · always-approve',
      'Shift+Tab:mode  │  Ctrl+x:shortcuts',
    ];
    expect(findAgentProfile({ foregroundCommand: 'node', lines })?.id).toBe('grok');
    expect(findAgentProfile({
      foregroundCommand: 'node',
      lines: ['│ ❯', 'Grok 4.7 · plan · always-approve', 'Shift+Tab:mode  │  Ctrl+x:shortcuts'],
    })?.id).toBe('grok');
  });

  it.each(['turn-complete.txt', 'idle-draft.txt'])('reads %s as idle at a visible prompt, which is ready', name => {
    const lines = screen(name);
    expect(grok.promptVisible(lines)).toBe(true);
    expect(grok.read(lines)).toEqual({ turn: 'idle', backgroundShells: 0 });
    const state = classify('agent-host-2.0.', name);
    expect(state).toMatchObject({ agentCli: 'grok', executionStatus: 'idle', executionReason: 'agent_prompt_idle' });
    expect(classifyReadiness({ ...state, lines, profile: findAgentProfile({ foregroundCommand: 'agent-host-2.0.', lines }), isAlive: true, entryExists: true })).toBe('ready');
  });

  it('reads an idle prompt beside the open sidebar as ready', () => {
    const lines = screen('idle-sidebar.txt');
    expect(findAgentProfile({ foregroundCommand: 'agent-host-2.0.', lines })?.id).toBe('grok');
    expect(grok.promptVisible(lines)).toBe(true);
    expect(grok.read(lines)).toEqual({ turn: 'idle', backgroundShells: 0 });
    const state = classify('agent-host-2.0.', 'idle-sidebar.txt');
    expect(state).toMatchObject({ agentCli: 'grok', executionStatus: 'idle', executionReason: 'agent_prompt_idle' });
    expect(classifyReadiness({ ...state, lines, profile: findAgentProfile({ foregroundCommand: 'agent-host-2.0.', lines }), isAlive: true, entryExists: true })).toBe('ready');
  });

  it('reads a turn in progress as working', () => {
    expect(grok.read(screen('working.txt'))).toEqual({ turn: 'working', backgroundShells: 0 });
    expect(classify('agent-host-2.0.', 'working.txt')).toMatchObject({ agentCli: 'grok', executionStatus: 'running', executionReason: 'agent_working' });
  });

  it('reads a working turn beside the open sidebar as working', () => {
    const lines = screen('working-sidebar.txt');
    expect(grok.promptVisible(lines)).toBe(true);
    expect(grok.read(lines)).toEqual({ turn: 'working', backgroundShells: 0 });
    expect(classify('agent-host-2.0.', 'working-sidebar.txt')).toMatchObject({ agentCli: 'grok', executionStatus: 'running', executionReason: 'agent_working' });
  });

  it('ignores a cancel hint and a task list quoted above a finished turn', () => {
    expect(grok.read(screen('turn-complete.txt'))).toEqual({ turn: 'idle', backgroundShells: 0 });
  });

  it('keeps a background task running after the shortcut bar looks idle', () => {
    expect(grok.read(screen('idle-background-tasks.txt'))).toEqual({ turn: 'idle', backgroundShells: 1 });
    expect(classify('agent-host-2.0.', 'idle-background-tasks.txt')).toMatchObject({
      agentCli: 'grok', executionStatus: 'running', executionReason: 'agent_background_shells', backgroundShells: 1,
    });
  });

  it.each([
    ['needs-input-permission.txt'],
    ['needs-input-trust.txt'],
    ['needs-input-plan.txt'],
  ])('reads %s as needing input', name => {
    expect(grok.read(screen(name))).toEqual({ turn: 'needs_input', backgroundShells: 0 });
    expect(classify('agent-host-2.0.', name)).toMatchObject({ executionReason: 'agent_needs_input', needsInput: true });
  });

  it('does not read a permission card already answered above the prompt as pending', () => {
    const lines = [...screen('needs-input-permission.txt'), 'Allow once', 'Tests passed.', ...screen('turn-complete.txt')];
    expect(grok.read(lines)).toEqual({ turn: 'idle', backgroundShells: 0 });
  });

  it('lets a working OSC 7501 report from Grok decide, and leaves an idle report to the screen', () => {
    expect(classify('agent-host-2.0.', 'turn-complete.txt', { reportedStatus: reported('working') }))
      .toMatchObject({ agentCli: 'grok', executionReason: 'agent_working', statusSource: 'program' });
    expect(classify('agent-host-2.0.', 'turn-complete.txt', { reportedStatus: reported('blocked', { kind: 'permission' }) }))
      .toMatchObject({ executionReason: 'agent_needs_input', needsInput: true, statusSource: 'program' });
    expect(classify('agent-host-2.0.', 'working.txt', { reportedStatus: reported('idle') }))
      .toMatchObject({ executionReason: 'agent_working', statusSource: 'screen' });
  });
});
